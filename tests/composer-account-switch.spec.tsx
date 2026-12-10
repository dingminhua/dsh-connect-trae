// @vitest-environment jsdom
/** Manual account switching in the composer toolbar (issue #121). */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComposerAccountSwitch } from '../src/client/ComposerAccountSwitch.tsx'
import type { TraeSettingsKey } from '../src/client/locales.ts'

const t = ((key: TraeSettingsKey) => key) as (key: TraeSettingsKey) => string

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function makeScope(options: { autoSelect?: boolean; accept?: boolean } = {}) {
  let value: Record<string, unknown> = {
    accounts: { cn: 'account-1', ai: 'account-ai' },
    regions: { cn: { pool: { enabled: true, autoSelect: options.autoSelect ?? false } }, ai: {} },
  }
  const listeners = new Set<() => void>()
  const writes: { field: string; value: unknown }[] = []
  return {
    scope: {
      getSnapshot: () => ({ status: 'ready', value, writable: true }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      set: async (field: string, next: unknown) => {
        writes.push({ field, value: structuredClone(next) })
        if (options.accept === false) return false
        value = { ...value, [field]: structuredClone(next) }
        for (const listener of listeners) listener()
        return true
      },
    },
    writes,
  }
}

function stubUsage() {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    status: 'signed-in',
    accounts: [
      { id: 'account-1', accountName: 'Demo One', edition: 'cn', region: 'cn', source: 'dsh', selected: true },
      { id: 'account-2', accountName: 'Demo Two', edition: 'cn', region: 'cn', source: 'dsh', selected: false },
    ],
  }), { status: 200 })))
}

const projection = (): unknown => ({ next: { provider: 'trae' } })

describe('ComposerAccountSwitch', () => {
  it('renders only in manual pool mode and writes the saved binding for the active panel', async () => {
    stubUsage()
    const { scope, writes } = makeScope()
    render(<ComposerAccountSwitch t={t} settingsScope={scope} useProjection={projection} />)
    const select = await screen.findByRole('combobox', { name: 'row.poolManualAccount' }) as HTMLSelectElement
    await waitFor(() => { expect(select.options.length).toBe(3) })
    fireEvent.change(select, { target: { value: 'account-2' } })
    await waitFor(() => { expect(writes).toHaveLength(1) })
    expect(writes[0]).toMatchObject({ field: 'accounts', value: { cn: 'account-2', ai: 'account-ai' } })
  })

  it('does not render when automatic selection is on', () => {
    const { scope } = makeScope({ autoSelect: true })
    render(<ComposerAccountSwitch t={t} settingsScope={scope} useProjection={projection} />)
    expect(screen.queryByRole('combobox', { name: 'row.poolManualAccount' })).toBeNull()
  })

  it('surfaces a refused settings write instead of silently showing the new account', async () => {
    stubUsage()
    const { scope } = makeScope({ accept: false })
    render(<ComposerAccountSwitch t={t} settingsScope={scope} useProjection={projection} />)
    const select = await screen.findByRole('combobox', { name: 'row.poolManualAccount' }) as HTMLSelectElement
    await waitFor(() => { expect(select.options.length).toBe(3) })
    fireEvent.change(select, { target: { value: 'account-2' } })
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(select.value).toBe('account-1')
  })

  it('ignores sessions using another provider', () => {
    const { scope } = makeScope()
    render(<ComposerAccountSwitch t={t} settingsScope={scope} useProjection={() => ({ next: { provider: 'other' } })} />)
    expect(screen.queryByRole('combobox', { name: 'row.poolManualAccount' })).toBeNull()
  })
})
