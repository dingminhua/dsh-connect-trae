// @vitest-environment jsdom
/**
 * The card's opt-in cache-usage backfill switch (issue #136).
 *
 * The switch is the only UI writer for `Config.cacheUsageBackfill`, so this
 * spec clicks the real checkbox and asserts the settings write rather than
 * inspecting internals. Default off is the consent boundary: enabling the
 * feature makes every zero-cache turn issue one extra billing request.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { TraeUsageCard } from '../src/client/TraeUsageCard.tsx'
import type { TraeSettingsKey } from '../src/client/locales.ts'

afterEach(cleanup)

const t = ((key: TraeSettingsKey, params?: Record<string, unknown>) =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`) as never

function makeScope(initial: Record<string, unknown>, writable = true) {
  let value: Record<string, unknown> = { ...initial }
  const listeners = new Set<() => void>()
  const writes: { field: string; value: unknown }[] = []
  return {
    writes,
    scope: {
      getSnapshot: () => ({ status: 'ready', value, writable }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      set: async (field: string, next: unknown) => {
        writes.push({ field, value: next })
        value = { ...value, [field]: next }
        for (const listener of listeners) listener()
      },
    },
  }
}

function renderOpen(scope: unknown): void {
  render(<TraeUsageCard t={t} settingsScope={scope as never} />)
  fireEvent.click(screen.getByRole('button', { name: /row\.title/ }))
}

function cacheSwitch(): HTMLInputElement {
  const [box] = screen.getAllByRole('checkbox', { name: /^row\.cacheUsageBackfillLabel\b/ }) as HTMLInputElement[]
  if (box === undefined) throw new Error('the cache-usage backfill checkbox is missing from the card')
  return box
}

describe('the cache-usage backfill switch in the card', () => {
  it('is unchecked by default and checked when the stored value is true', () => {
    renderOpen(makeScope({}).scope)
    expect(cacheSwitch().checked).toBe(false)
    cleanup()
    renderOpen(makeScope({ cacheUsageBackfill: true }).scope)
    expect(cacheSwitch().checked).toBe(true)
  })

  it('writes only cacheUsageBackfill when clicked', async () => {
    const holder = makeScope({})
    renderOpen(holder.scope)
    fireEvent.click(cacheSwitch())
    await vi.waitFor(() => { expect(holder.writes.length).toBeGreaterThan(0) })
    expect(holder.writes).toEqual([{ field: 'cacheUsageBackfill', value: true }])
    expect(cacheSwitch().checked).toBe(true)
  })
})
