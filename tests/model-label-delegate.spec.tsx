// @vitest-environment jsdom
/** Foreign single-slot entries must not disappear behind Trae's winner (#132). */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { nextForeignLabelEntry, renderDelegatedLabel } from '../src/client/model-label-delegate.ts'
import { TraeModelLabel } from '../src/client/TraeModelLabel.tsx'
import type { ModelLabelProps } from '../src/client/TraeModelLabel.tsx'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const current = (): unknown => () => null
const foreignComponent = (): unknown => () => null
const own = current
const foreign = { component: foreignComponent, options: { priority: -1 }, module: 'dsh-amd-model-load' }

function props(renderNext?: ModelLabelProps['renderNext']): ModelLabelProps {
  return {
    provider: { id: 'amd', name: 'Radeon Cloud' },
    model: { id: 'radeon-model', name: 'Radeon Model' },
    placement: 'menu',
    selected: false,
    ...renderNext === undefined ? {} : { renderNext },
  }
}

describe('nextForeignLabelEntry', () => {
  it('picks the first non-connector entry after the winning priority', () => {
    const entries = [
      { component: own, options: { priority: -102 }, module: 'dsh-connect-trae-client' },
      { component: own, options: { priority: -101 }, module: 'dsh-connect-qoder-client' },
      foreign,
      { component: own, options: { priority: 0 }, module: 'another-plugin' },
    ]
    expect(nextForeignLabelEntry(entries, own, -102, 'single')).toBe(foreign)
  })

  it('does not delegate on a keyed host', () => {
    expect(nextForeignLabelEntry([foreign], own, -102, 'keyed')).toBeUndefined()
  })

  it('skips entries that need framework locale, store, or positional inject synthesis', () => {
    const withLocale = { ...foreign, locale: 'their.locale' }
    const withStore = { ...foreign, store: {} }
    const withArgs = { ...foreign, inject: (_scope: unknown) => ({ store: 'x' }) }
    expect(nextForeignLabelEntry([withLocale], own, -102, 'single')).toBeUndefined()
    expect(nextForeignLabelEntry([withStore], own, -102, 'single')).toBeUndefined()
    expect(nextForeignLabelEntry([withArgs], own, -102, 'single')).toBeUndefined()
  })

  it('returns undefined when only connectors follow', () => {
    expect(nextForeignLabelEntry([
      { component: own, options: { priority: -101 }, module: 'dsh-connect-workbuddy-client' },
    ], own, -102, 'single')).toBeUndefined()
  })
})

describe('renderDelegatedLabel', () => {
  it('merges the foreign entry inject face with the owner props', () => {
    const seen: Record<string, unknown>[] = []
    const entry = {
      component: (value: Record<string, unknown>) => { seen.push(value); return null },
      options: { priority: -1 },
      inject: () => ({ store: 'foreign-store' }),
    }
    const element = renderDelegatedLabel(entry, { provider: 'amd', model: 'm' })
    expect(element).toBeDefined()
    render(element!)
    expect(seen[0]).toEqual({ provider: 'amd', model: 'm', store: 'foreign-store' })
  })

  it('degrades to the host fallback when inject throws', () => {
    const entry = { component: own, options: { priority: -1 }, inject: () => { throw new Error('needs scope') } }
    expect(renderDelegatedLabel(entry, {})).toBeUndefined()
  })
})

describe('TraeModelLabel delegation', () => {
  it('renders the foreign entry instead of the plain host name', () => {
    render(<TraeModelLabel {...props(() => <span className="foreign-chip">idle 29.3%</span>)} />)
    expect(screen.getByText('idle 29.3%')).toBeTruthy()
    expect(screen.queryByText('Radeon Model')).toBeNull()
  })

  it('falls back to the host name when the foreign entry renders null', () => {
    render(<TraeModelLabel {...props(() => null as unknown as ReactElement)} />)
    expect(screen.getByText('Radeon Model')).toBeTruthy()
  })

  it('recovers when a previously empty foreign entry later renders a chip', () => {
    const { rerender } = render(<TraeModelLabel {...props(() => null as unknown as ReactElement)} />)
    expect(screen.getByText('Radeon Model')).toBeTruthy()
    rerender(<TraeModelLabel {...props(() => <span className="foreign-chip">idle 29.3%</span>)} />)
    expect(screen.getByText('idle 29.3%')).toBeTruthy()
  })

  it('recovers when a previously throwing foreign entry later renders', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    function SometimesBroken(props: { fail: boolean }): ReactElement {
      if (props.fail) throw new Error('temporary foreign failure')
      return <span className="foreign-chip">idle 29.3%</span>
    }
    const { rerender } = render(<TraeModelLabel {...props(() => <SometimesBroken fail />)} />)
    expect(screen.getByText('Radeon Model')).toBeTruthy()
    rerender(<TraeModelLabel {...props(() => <SometimesBroken fail={false} />)} />)
    expect(screen.getByText('idle 29.3%')).toBeTruthy()
  })

  it('falls back to the host name when the foreign entry throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    function Broken(): never { throw new Error('broken foreign label') }
    render(<TraeModelLabel {...props(() => <Broken />)} />)
    expect(screen.getByText('Radeon Model')).toBeTruthy()
  })
})
