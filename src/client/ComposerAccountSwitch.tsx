/**
 * Manual account selector for the composer toolbar (issue #121).
 *
 * The pool can keep its membership, check-in and test features enabled while
 * automatic billing is OFF. In that mode this control writes the same saved
 * `accounts[panel]` binding the settings card writes, so the next request uses
 * exactly the account the user picked. It deliberately does not rotate or fail
 * over: manual mode means manual.
 *
 * Kept separate from ComposerPointsGate because switching accounts must not
 * depend on whether the credit readout is enabled, and because the selector
 * belongs only in the composer seat — not in the ambient statistics dock.
 */
import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { TRAE_COMPOSER_PROVIDERS } from './ComposerPoints.tsx'
import { selectedProviderOf, type ModelSelectionProjectionLike } from './ComposerPointsGate.tsx'
import { ACCOUNT_SWITCH_CSS } from './styles.ts'
import { resolveRequestUrl } from './request-url.ts'
import {
  configuredAccountsOf,
  regionPoolOf,
  TRAE_USAGE_PATH,
  withTraeRegionFastDetail,
} from '../status-paths.ts'
import type { TraeWebAccount } from '../status-paths.ts'
import type { TraeSettingsKey } from './locales.ts'
import type { TraeUsageCardInjected } from './TraeUsageCard.tsx'

export interface ComposerAccountSwitchProps {
  t: (key: TraeSettingsKey, params?: Record<string, unknown>) => string
  settingsScope?: TraeUsageCardInjected['settingsScope']
  /** Standard slot hook; absent when rendered directly in a test. */
  useProjection?: (key: 'modelSelection') => unknown
}

export function ComposerAccountSwitch(props: ComposerAccountSwitchProps): JSX.Element | null {
  const { t, settingsScope, useProjection } = props
  const projection = useProjection === undefined
    ? undefined
    : useProjection('modelSelection') as ModelSelectionProjectionLike | undefined
  const provider = selectedProviderOf(projection)
  const region = provider === undefined ? undefined : TRAE_COMPOSER_PROVIDERS[provider]
  const [settingsTick, setSettingsTick] = useState(0)
  const [accounts, setAccounts] = useState<readonly TraeWebAccount[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => settingsScope?.subscribe(() => { setSettingsTick(tick => tick + 1) }), [settingsScope])
  useEffect(() => {
    const style = document.createElement('style')
    style.dataset.dsmTraeAccountSwitch = 'true'
    style.textContent = ACCOUNT_SWITCH_CSS
    document.head.appendChild(style)
    return () => { style.remove() }
  }, [])

  const value = settingsScope?.getSnapshot().value
  const pool = region === undefined ? undefined : regionPoolOf(value, region)
  const active = region !== undefined && pool?.enabled === true && pool.autoSelect === false
  const selected = region === undefined ? '' : configuredAccountsOf(value)[region] ?? ''

  useEffect(() => {
    if (!active || region === undefined) return
    const controller = new AbortController()
    setError(undefined)
    void fetch(resolveRequestUrl(withTraeRegionFastDetail(TRAE_USAGE_PATH, region)), {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
      signal: controller.signal,
    }).then(async response => {
      const body = await response.json().catch(() => ({})) as { accounts?: TraeWebAccount[]; error?: string }
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
      setAccounts(body.accounts ?? [])
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => { controller.abort() }
  }, [active, region, settingsTick])

  if (!active || region === undefined) return null

  const choose = async (accountId: string): Promise<void> => {
    if (settingsScope === undefined || accountId === '' || accountId === selected) return
    setBusy(true)
    setError(undefined)
    try {
      const configured = configuredAccountsOf(settingsScope.getSnapshot().value)
      const landed = await settingsScope.set('accounts', { ...configured, [region]: accountId })
      if (!landed) throw new Error(t('row.settingsWriteRefused'))
      if (configuredAccountsOf(settingsScope.getSnapshot().value)[region] !== accountId) {
        throw new Error(t('row.settingsWriteRefused'))
      }
      setSettingsTick(tick => tick + 1)
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="dsm-trae-composer-account-switch">
      <select
        className="dsm-trae-composer-account-select"
        aria-label={t('row.poolManualAccount')}
        title={error === undefined ? t('row.poolManualAccountHint') : t('row.poolManualAccountFailed', { message: error })}
        value={selected}
        disabled={busy || settingsScope?.getSnapshot().writable !== true}
        onChange={event => { void choose(event.target.value) }}
      >
        <option value="">{t('row.poolManualAccountPlaceholder')}</option>
        {accounts.map(account => (
          <option key={account.id} value={account.id}>
            {account.accountName || account.id}
          </option>
        ))}
      </select>
      {error === undefined ? null : <span className="dsm-trae-composer-account-error" role="alert" aria-label={error}>!</span>}
    </span>
  )
}
