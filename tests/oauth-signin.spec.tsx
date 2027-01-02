// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OAuthSignIn, supportsLoopbackOAuth } from '../src/client/OAuthSignIn.tsx'
import type { TraeSettingsKey } from '../src/client/locales.ts'

const t = ((key: TraeSettingsKey, params?: Record<string, unknown>) =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`) as never

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('browser sign-in client guards', () => {
  it('recognises only local browser hosts as loopback-capable', () => {
    expect(supportsLoopbackOAuth('127.0.0.1')).toBe(true)
    expect(supportsLoopbackOAuth('localhost')).toBe(true)
    expect(supportsLoopbackOAuth('::1')).toBe(true)
    expect(supportsLoopbackOAuth('[::1]')).toBe(true)
    expect(supportsLoopbackOAuth('nas.example')).toBe(false)
    expect(supportsLoopbackOAuth('100.64.0.2')).toBe(false)
  })

  it('does not offer the unwired international sign-in route', () => {
    render(<OAuthSignIn t={t} panel="ai" />)
    expect(screen.queryByRole('button', { name: 'row.oauthStart' })).toBeNull()
    expect(screen.getByText('row.oauthRegionUnsupported')).toBeTruthy()
  })

  it('clears window.opener before navigating the authorization tab', async () => {
    const tab = { opener: window, location: { href: '' }, close: vi.fn() }
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ loginId: 'demo-opener', url: 'https://www.trae.cn/authorization?demo=1' }), { status: 200 })))
    render(<OAuthSignIn t={t} panel="cn" />)
    fireEvent.click(screen.getByRole('button', { name: 'row.oauthStart' }))
    await waitFor(() => expect(tab.location.href).toContain('https://www.trae.cn/authorization'))
    expect(tab.opener).toBeNull()
  })

  it('cancels the Host session when the user stops waiting', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('action=start')) return new Response(JSON.stringify({ loginId: 'demo-login', url: 'https://www.trae.cn/authorization?demo=1' }), { status: 200 })
      if (url.includes('action=cancel')) return new Response(JSON.stringify({ state: 'cancelled' }), { status: 200 })
      return new Response(JSON.stringify({ state: 'pending' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchImpl)
    render(<OAuthSignIn t={t} panel="cn" />)
    fireEvent.click(screen.getByRole('button', { name: 'row.oauthStart' }))
    await screen.findByRole('button', { name: 'row.oauthCancel' })
    fireEvent.click(screen.getByRole('button', { name: 'row.oauthCancel' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'row.oauthStart' })).toBeTruthy())
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('action=cancel&loginId=demo-login'))).toBe(true)
  })

  it('surfaces a Host refusal instead of waiting forever', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'too many pending browser sign-ins' }), { status: 429 })))
    render(<OAuthSignIn t={t} panel="cn" />)
    fireEvent.click(screen.getByRole('button', { name: 'row.oauthStart' }))
    await screen.findByText(/too many pending browser sign-ins/u)
  })

  it('cancels the Host session with its login id when unmounted', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('action=start')) return new Response(JSON.stringify({ loginId: 'demo-unmount', url: 'https://www.trae.cn/authorization?demo=1' }), { status: 200 })
      return new Response(JSON.stringify({ state: 'cancelled' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchImpl)
    const view = render(<OAuthSignIn t={t} panel="cn" />)
    fireEvent.click(screen.getByRole('button', { name: 'row.oauthStart' }))
    await screen.findByRole('button', { name: 'row.oauthCancel' })
    view.unmount()
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('action=cancel&loginId=demo-unmount'))).toBe(true)
  })

  it('cancels a session whose start response arrives after unmount', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    let release: ((response: Response) => void) | undefined
    const started = new Promise<Response>(resolve => { release = resolve })
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('action=start')) return await started
      return new Response(JSON.stringify({ state: 'cancelled' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchImpl)
    const view = render(<OAuthSignIn t={t} panel="cn" />)
    fireEvent.click(screen.getByRole('button', { name: 'row.oauthStart' }))
    view.unmount()
    release?.(new Response(JSON.stringify({ loginId: 'demo-late', url: 'https://www.trae.cn/authorization?demo=1' }), { status: 200 }))
    await waitFor(() => expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('action=cancel&loginId=demo-late'))).toBe(true))
  })
})
