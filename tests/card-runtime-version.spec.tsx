// @vitest-environment jsdom
/** The card must expose a Host/Client version split after a hot update (#131). */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({ IconChevronDownOutline14: () => null }))

import { TraeUsageCard } from '../src/client/TraeUsageCard.tsx'
import { PLUGIN_VERSION } from '../src/version.ts'
import { TRAE_USAGE_PATH } from '../src/status-paths.ts'
import type { TraeSettingsKey } from '../src/client/locales.ts'

const t = ((key: TraeSettingsKey) => key) as (key: TraeSettingsKey) => string

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function scope() {
  return {
    getSnapshot: () => ({ status: 'ready', value: {}, writable: true }),
    subscribe: () => () => {},
    set: async () => true,
  }
}

function document(runtimeVersion?: string): Record<string, unknown> {
  return {
    status: 'signed-in',
    runtimeVersion,
    accountId: 'account-1',
    accountName: 'demo-user',
    tokenExpiresAtMs: Date.now() + 3_600_000,
    region: 'cn',
    enabled: true,
    accounts: [{ id: 'account-1', accountName: 'demo-user', edition: 'cn', region: 'cn', source: 'dsh', tokenExpiresAtMs: Date.now() + 3_600_000, selected: true }],
    models: [],
    enabledModelIds: [],
    credits: { total: 100, consumed: 0, available: 100, workAvailable: 0, generalAvailable: 100, accounts: [] },
  }
}

async function open(runtimeVersion?: string): Promise<void> {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(document(runtimeVersion)), { status: 200 }))
  render(<TraeUsageCard t={t} settingsScope={scope() as never} />)
  fireEvent.click(screen.getByRole('button', { name: /row\.title/ }))
  await waitFor(() => { expect(screen.getByText('demo-user')).toBeTruthy() })
}

describe('runtime version mismatch warning (#131)', () => {
  it('warns when the Client files are newer than the running Host', async () => {
    await open('4.19.20')
    expect(screen.getByRole('alert').textContent).toContain('row.runtimeVersionMismatch')
  })

  it('does not warn when both halves run the same build', async () => {
    await open(PLUGIN_VERSION)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('treats a missing Host version as an older build', async () => {
    await open(undefined)
    expect(screen.getByRole('alert').textContent).toContain('row.runtimeVersionMismatch')
  })
})
