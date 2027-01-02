/**
 * The card's ACCOUNT section, as its own component.
 *
 * WHY THIS IS ITS OWN MODULE: the card passed 2,300 lines once the section split
 * landed, and the account section alone — the preference lines, the per-account
 * roster, the check-in column and the pool — was roughly a third of the JSX. A
 * component that size cannot be read in one sitting, and every edit risked the
 * models and diagnostics sections by touching the same file.
 *
 * The split is deliberately DUMB, in the same spirit as {@link AccountPool}:
 * every verdict this panel draws arrives pre-derived. It does not decide which
 * account is serving, which row may claim, what an account is worth, or whether
 * the readout seat is available. Those rules stay in `TraeUsageCard`, next to the
 * writes they belong to, so there is exactly one place that knows them.
 *
 * @module dsh-connect-trae/client/TraeAccountPanel
 */

import type { ReactElement, ReactNode } from 'react'
import type {
  TraeCreditPosition,
  TraePanel,
  TraeRefreshIntervalMinutes,
  TraeWebCreditAlternative,
  TraeWebCreditExpiry,
  TraeWebModel,
  TraeWebUsage,
} from '../status-paths.ts'
import { TRAE_REFRESH_INTERVAL_MINUTES } from '../status-paths.ts'
import type { TraeUsageCardInjected } from './TraeUsageCard.tsx'
import { IconStylePreference } from './plugin-icon.tsx'
import { AccountPool } from './AccountPool.tsx'
import type { TraePoolRowClaim, TraePoolRowDetail } from './AccountPool.tsx'
import { AccountTransfer } from './AccountTransfer.tsx'
import { OAuthSignIn } from './OAuthSignIn.tsx'
import { dotStyle, formatDateTime, formatNumber, refreshTokenWarning } from './display.ts'
import { expiryHeadlineKey, expiryNotice, expiryToneClass } from './expiry-ladder.ts'
import type { TraeSettingsKey } from './locales.ts'

/** One row of the account roster, with everything the row cannot derive itself. */
export interface TraeAccountRowView {
  id: string
  accountName: string
  /** This is the account currently serving this panel. */
  current: boolean
  /** The binding points at this row (the signed-out variant's only clue). */
  selected: boolean
  /** `edition · source`, already worded by the card. */
  meta: string
  /**
   * The worth cell: a CN balance, an international plan verdict, or the
   * enterprise "console only" note. `undefined` means "no figure" — never zero —
   * so a status that has not loaded renders nothing.
   */
  value: ReactNode
  /** Absent when the credential carries no refresh token (a CLI token does not). */
  refreshExpiresAtMs?: number | undefined
  /** Dry of the last claim attempt for this row, already worded by the card. */
  error?: string | undefined
  /**
   * `busy` is a transient upstream condition (overload / timeout), not a
   * failure: render it more legibly than the small red error line that made
   * issue #89 look like a dead button.
   */
  errorTone?: 'error' | 'busy' | undefined
  /**
   * The check-in control for this row. Absent on a panel that has no check-in
   * surface at all (the international one), which is why the whole cell — not
   * just the button — disappears.
   */
  claim?: TraeRowClaim | undefined
}

/** The check-in cell's state, pre-derived by the card (see its `claimViewOf`). */
export interface TraeRowClaim {
  label: string
  title: string
  disabled: boolean
  busy: boolean
  /** False once the click can do nothing more: render the outcome, not a button. */
  claimable: boolean
  settled: 'claimed' | 'device' | undefined
  statusError?: string
}

export interface TraeAccountPanelProps {
  t: (key: TraeSettingsKey, params?: Record<string, unknown>) => string
  /**
   * WHICH part of this panel to draw.
   *
   * The card grew a 「能力」 section (learned from dsh-connect-workbuddy): the
   * preference switches authorize what the plugin does on the user's behalf,
   * which is a different question from "which account is serving right now".
   * Mixing them put three standing preferences between the account list and the
   * pool, so a user reading their balance scrolled past settings to find it.
   *
   * `'all'` (the default) keeps the pre-split layout for the CARD surface, where
   * there are no section tabs at all — splitting content with nothing to
   * navigate by would hide the preferences entirely.
   */
  section?: 'all' | 'prefs' | 'accounts'
  settingsScope?: TraeUsageCardInjected['settingsScope'] | undefined
  /** The panel (provider) this section is about. */
  panel: TraePanel
  /** The region's usage document; only its signed-in variant reaches here. */
  status: TraeWebUsage
  /** The status word the card already chose (loading / signed-in / …). */
  statusLabel: string
  /** Whether this panel's credential is an international (pay-status) one. */
  credentialRegionIsAi: boolean
  /** Whether the panel's provider is switched on at all. */
  regionOn: boolean

  /** The "show the credit readout" preference, committed plus in-flight. */
  showPointsInMainUi: boolean
  onToggleShowPoints(value: boolean): void
  /**
   * The OPTIONAL sidebar row (`Config.sidebarPanel`), committed plus in-flight,
   * and its writer.
   *
   * REGION-AGNOSTIC, like the credit switch above: the row is one global seat
   * for the whole plugin, so it is offered on whichever tab the user happens to
   * be on and is never duplicated per region.
   */
  sidebarPanelOn: boolean
  sidebarPanelBusy: boolean
  onToggleSidebarPanel(value: boolean): void
  /**
   * The OPT-IN billing cache backfill (`Config.cacheUsageBackfill`), committed
   * plus in-flight, and its writer. Region-agnostic like the other global
   * switches; only the CN consumer route actually performs the extra lookup.
   */
  cacheUsageBackfillOn: boolean
  onToggleCacheUsageBackfill(value: boolean): void
  /** Where the readout sits for THIS panel. */
  creditPosition: TraeCreditPosition
  onCreditPositionChange(position: TraeCreditPosition): void
  /**
   * How often the plugin refreshes on its own, in MINUTES.
   *
   * REGION-AGNOSTIC, like the two switches above: this paces the plugin's whole
   * background chatter (the card's usage read AND the composer readout), not one
   * region's data. So it is offered on whichever tab the user is on and never
   * stored per region — two tabs set to different cadences would make the same
   * screen refresh at two rates.
   */
  refreshIntervalMinutes: TraeRefreshIntervalMinutes
  onRefreshIntervalChange(minutes: TraeRefreshIntervalMinutes): void
  savingPreferences: boolean
  /** Ids wiring the preference label to its hint (`useId` lives in the card). */
  creditsLabelId: string
  creditsHintId: string

  /** The roster, already judged. */
  rows: readonly TraeAccountRowView[]
  busy: boolean
  rescanNote?: string | undefined
  onRescan(): void
  switchingAccount: boolean
  onSwitchAccount(accountId: string): void
  onClaim(accountId: string): void
  /** Re-read this panel after import/export wrote a credential. */
  onTransferChanged(): void | Promise<unknown>

  /** The pool document, when the Host serves one. */
  /**
   * Pool-only inputs. OPTIONAL because the 「能力」 section draws this component
   * with `section: 'prefs'`, where none of them are read — the switches above
   * are region-level preferences and the pool belongs to the account section.
   * Making them required would force the capabilities caller to fabricate pool
   * state it never renders, which is how a prop that means "what the pool knows"
   * turns into "something the caller had to invent".
   */
  poolDetails?: Record<string, TraePoolRowDetail>
  poolClaims?: Record<string, TraePoolRowClaim> | undefined
  /** Every model of this panel, for the pool's target select. */
  models?: readonly TraeWebModel[]
  deviceClaimed?: boolean
  onPoolChanged?(): void | Promise<unknown>
  onPoolRefresh?(): void | Promise<unknown>

  /** Notices that are about the ACCOUNT, so they live in this section. */
  creditsUnavailable?: 'enterprise' | undefined
  creditsExpiry?: TraeWebCreditExpiry | undefined
  alternatives?: readonly TraeWebCreditAlternative[] | undefined
  onSwitchToAlternative(accountId: string): void
}

/**
 * A warning that credit is about to lapse.
 *
 * The balance alone cannot express this: a pack lapsing in an hour and one
 * lapsing next month both render as "150", so a user watching only the total
 * loses the first one silently. The notice names the amount, the pack count and
 * the soonest expiry, and escalates 7d → 24h → already-lapsed.
 *
 * Renders nothing when the upstream reported no end times at all — absence of
 * expiry data is not evidence that nothing lapses, so the component stays silent
 * rather than reassuring.
 */
function ExpiryNotice({ expiry, accountName, t }: {
  expiry: TraeWebCreditExpiry
  accountName: string
  t: TraeAccountPanelProps['t']
}): ReactNode {
  // The TIER comes from the shared ladder (`./expiry-ladder.ts`), which the
  // composer panel uses too. The two surfaces render the same locale keys, so
  // choosing the tier twice is how they drifted apart in the first place —
  // 4.6.7 shipped a card that said `2026/10/31 23:59` beside a panel that
  // said `23:59`, from ONE key.
  const notice = expiryNotice(expiry)
  if (notice === undefined) return null
  const message = t(expiryHeadlineKey(notice.tier), {
    account: accountName,
    total: formatNumber(notice.total),
    packs: String(notice.packs),
  })
  const tone = expiryToneClass(notice.tier)
  return (
    <div className={`dsm-trae-expiry ${tone}`} role="status">
      <span>{message}</span>
      {notice.soonestExpiresAtMs === undefined
        ? null
        : <span className="dsm-trae-expiry-detail">{t('row.expiryEarliest', { time: formatDateTime(notice.soonestExpiresAtMs) })}</span>}
    </div>
  )
}

/** The CN check-in cell for one row: an outcome once there is nothing left to do. */
function ClaimCell({ claim, onClaim, t }: {
  claim: TraeRowClaim
  onClaim: () => void
  t: TraeAccountPanelProps['t']
}): ReactElement {
  // Nothing left to do: a disabled "already claimed" button restates the status
  // line above it, in grey, forever. Say what happened in the cell instead.
  if (!claim.claimable) {
    if (claim.statusError !== undefined) {
      return <span className="dsm-trae-account-checkin-state dsm-trae-account-status-error" role="status">{claim.statusError}</span>
    }
    return (
      <span className="dsm-trae-account-checkin-state">
        {claim.settled === 'claimed' ? t('row.poolCheckedIn') : t('row.poolDeviceUsed')}
      </span>
    )
  }
  return (
    <button
      type="button"
      className="dsm-trae-account-checkin"
      disabled={claim.disabled}
      title={claim.title}
      onClick={onClaim}
    >
      {claim.label}
    </button>
  )
}

/**
 * The account section: preferences, the roster, the pool, and every notice about
 * the credential.
 *
 * Everything here commits ON THE CLICK (the preference boxes write themselves,
 * the check-in claims immediately, the pool saves through its own footer). That
 * is precisely why this section has no 「保存」 of its own — the model catalog,
 * which does, lives in its own section.
 */
export function TraeAccountPanel({
  t, settingsScope, panel, status, statusLabel, credentialRegionIsAi, regionOn,
  showPointsInMainUi, onToggleShowPoints, creditPosition, onCreditPositionChange,
  refreshIntervalMinutes, onRefreshIntervalChange,
  sidebarPanelOn, sidebarPanelBusy, onToggleSidebarPanel,
  cacheUsageBackfillOn, onToggleCacheUsageBackfill,
  savingPreferences, creditsLabelId, creditsHintId,
  rows, busy, rescanNote, onRescan, switchingAccount, onSwitchAccount, onClaim, onTransferChanged,
  poolDetails, poolClaims, models = [], deviceClaimed = false,
  onPoolChanged = () => {}, onPoolRefresh = () => {},
  creditsUnavailable, creditsExpiry, alternatives, onSwitchToAlternative,
  section = 'all',
}: TraeAccountPanelProps): ReactElement | null {
  const writable = settingsScope?.getSnapshot().writable === true
  const signedIn = status.status === 'signed-in'
  // `accounts` exists only on the signed-in variant.
  const accounts = signedIn ? status.accounts : []
  const pool = signedIn ? status.pool : undefined

  // The 「能力」 section draws ONLY the switches: this component owns the account
  // roster, the pool and the credential notices, none of which belong under
  // "what may the plugin do". Returning early (rather than gating each block
  // below) is what keeps those blocks from rendering a SECOND copy of the
  // roster in the capabilities panel — which they did, and which surfaced as
  // "Found multiple elements with the text: demo-user" across a dozen tests.
  if (section === 'prefs') {
    return (
      <>
      {/* The preference switches, as BARE LINES — no bordered box, no heading,
          no 「保存」/「放弃」 footer.
          
          That is the sibling dsh-connect-workbuddy card's shape, and the reason
          it is the better one here: a card that asks the user to press Save for a
          boolean is asking them to remember something with no reason to need
          remembering. The boxes write on their own click (see the card's
          `writePreference`), exactly like the region on/off boxes in the tab bar
          above — so the whole card has ONE commit model instead of two.
          
          The label IS the checkbox's own <label>, so the text is a larger click
          target and the accessible name needs no ARIA. */}
      {/* The preference switches live in their own 「能力」 section now. `'prefs'`
          draws ONLY this block; `'accounts'` skips it; `'all'` (the card) keeps
          both, because a card has no section tabs to navigate by — splitting
          content with nothing to navigate by would hide the switches entirely. */}
      <div className="dsm-trae-prefs">
        {/* REGION-AGNOSTIC: a readout exists on either side (CN credits,
            international plan), so the switch that turns it on belongs on either
            side. The hint names whichever figure THIS panel's readout would show,
            so the box answers "what do I get if I tick this?" without the reader
            having to switch panels to find out. */}
        <label className="dsm-trae-pref" title={t(credentialRegionIsAi ? 'row.showPointsInMainUiHintAi' : 'row.showPointsInMainUiHint')}>
          <input
            type="checkbox"
            className="dsm-trae-pref-check"
            checked={showPointsInMainUi}
            disabled={!writable || savingPreferences}
            aria-describedby={creditsHintId}
            onChange={event => { onToggleShowPoints(event.currentTarget.checked) }}
          />
          <span className="dsm-trae-pref-copy">
            <span className="dsm-trae-pref-label" id={creditsLabelId}>{t('row.showPointsInMainUi')}</span>
            <span className="dsm-trae-pref-hint" id={creditsHintId}>
              {t(credentialRegionIsAi ? 'row.showPointsInMainUiHintAi' : 'row.showPointsInMainUiHint')}
            </span>
          </span>
        </label>
        {/* WHERE that readout sits (learned from workbuddy #62). It sits directly
            beside the show/hide box because the two answer one question together
            ("show it, and where"), and because a user only reaches for this when
            the default seat is unavailable — typically after installing another
            plugin that occupies the composer row. A panel that is switched off
            gets a disabled control rather than none: it still has no readout to
            place, but the control's ABSENCE would look like the feature went
            away. */}
        <label className="dsm-trae-pref dsm-trae-credit-position-pref" title={t('row.creditPositionHint')}>
          <span className="dsm-trae-pref-copy">
            <span className="dsm-trae-pref-lead">
              <span className="dsm-trae-pref-label">{t('row.creditPositionLabel')}</span>
              <select
                className="dsm-trae-credit-position"
                value={regionOn ? creditPosition : 'composer'}
                disabled={!regionOn || !writable || savingPreferences}
                aria-label={t('row.creditPositionAria', {
                  region: panel === 'cn' ? t('row.tabCn') : panel === 'enterprise' ? t('row.tabEnterprise') : t('row.tabAi'),
                })}
                onChange={event => {
                  onCreditPositionChange(event.currentTarget.value === 'stats' ? 'stats' : 'composer')
                }}
              >
                <option value="composer">{t('row.creditPositionComposer')}</option>
                <option value="stats">{t('row.creditPositionStats')}</option>
              </select>
            </span>
            <span className="dsm-trae-pref-hint">{t('row.creditPositionHint')}</span>
          </span>
        </label>
        {/* HOW OFTEN it refreshes on its own.

            REGION-AGNOSTIC and therefore NOT gated on `regionOn`: the cadence
            paces the whole plugin's background reads, so a user who has one tab
            switched off must still be able to slow the other down. It is also
            the one control here whose value is a NUMBER rather than a choice of
            seat — hence its own class, so a test selecting the seat picker
            cannot start asserting about this one.

            The options come from the shared constant, never from a literal list
            here: the schema validates against that same array, and a second copy
            would let the picker offer a value the write refuses. */}
        <label className="dsm-trae-pref dsm-trae-refresh-interval-pref" title={t('row.refreshIntervalHint')}>
          <span className="dsm-trae-pref-copy">
            <span className="dsm-trae-pref-lead">
              <span className="dsm-trae-pref-label">{t('row.refreshIntervalLabel')}</span>
              <select
                className="dsm-trae-refresh-interval"
                value={String(refreshIntervalMinutes)}
                disabled={!writable || savingPreferences}
                aria-label={t('row.refreshIntervalAria')}
                onChange={event => {
                  // The `<option>` values are generated from the constant, so a
                  // number that is not in the set can only arrive from a
                  // hand-edited DOM; refusing it here keeps the writer's
                  // parameter type honest instead of casting.
                  const picked = Number(event.currentTarget.value)
                  const match = TRAE_REFRESH_INTERVAL_MINUTES.find(each => each === picked)
                  if (match !== undefined) onRefreshIntervalChange(match)
                }}
              >
                {TRAE_REFRESH_INTERVAL_MINUTES.map(minutes => (
                  <option key={minutes} value={String(minutes)}>
                    {t('row.refreshIntervalOption', { minutes: String(minutes) })}
                  </option>
                ))}
              </select>
            </span>
            <span className="dsm-trae-pref-hint">{t('row.refreshIntervalHint')}</span>
          </span>
        </label>
        {/* THE OPTIONAL SIDEBAR ROW (learned from dsh-connect-workbuddy's PR
            #188, which made the same seat opt-IN after shipping it
            unconditional).

            A bare line like its two siblings above, for the reason the block's
            own comment gives: it writes on the click, so there is no Save to
            remember. It is deliberately NOT gated on `regionOn` or on a sign-in —
            the row belongs to the whole plugin, and a signed-out card is exactly
            where someone may still want the page it opens.

            Its own accessible name (the localized label) is what a test should
            select on, rather than a second class: the box is the same control as
            its siblings, and an extra hook would be a stylesheet entry nobody
            needs. */}
        <label className="dsm-trae-pref" title={t('row.sidebarPanelHint')}>
          <input
            type="checkbox"
            className="dsm-trae-pref-check"
            checked={sidebarPanelOn}
            disabled={sidebarPanelBusy || savingPreferences}
            onChange={event => { onToggleSidebarPanel(event.currentTarget.checked) }}
          />
          <span className="dsm-trae-pref-copy">
            <span className="dsm-trae-pref-label">{t('row.sidebarPanelLabel')}</span>
            <span className="dsm-trae-pref-hint">{t('row.sidebarPanelHint')}</span>
          </span>
        </label>
        {/* Issue #136: the billing lookup costs one extra POST on zero-cache
            turns, so it is opt-in and named for what it actually does. */}
        <label className="dsm-trae-pref" title={t('row.cacheUsageBackfillHint')}>
          <input
            type="checkbox"
            className="dsm-trae-pref-check"
            checked={cacheUsageBackfillOn}
            disabled={!writable || savingPreferences}
            onChange={event => { onToggleCacheUsageBackfill(event.currentTarget.checked) }}
          />
          <span className="dsm-trae-pref-copy">
            <span className="dsm-trae-pref-label">{t('row.cacheUsageBackfillLabel')}</span>
            <span className="dsm-trae-pref-hint">{t('row.cacheUsageBackfillHint')}</span>
          </span>
        </label>
        {/* ICON STYLE — the plugin's appearance, so it belongs with the other
            「what this plugin does」 switches rather than in the account section.

            It sat in the pool-settings header before, next to 「账号池设置」, and
            that was the wrong shelf: everything around it there is about the
            ACCOUNTS (which ones are pooled, what the drafts will do on save),
            while this one changes how the plugin looks in the sidebar and on its
            page — no account involved, and nothing to save.

            Last in the block because it is the least consequential of the four:
            the three above change behaviour, this one changes a drawing. */}
        <IconStylePreference t={t} />
      </div>
      </>
    )
  }

  return (
    <>
      {/* ONE account table, not two. Once the pool document exists the pool's
          member table below lists the same accounts with the same credits and the
          same check-in state, so this roster would be a verbatim second copy of
          it — the row names, balances and check-in words all appeared twice on
          one screen. Its unique controls (rescan, import/export, the manual
          binding) move into the pool block's settings, which is also where the
          WorkBuddy card keeps them. */}
      {pool !== undefined
        ? null
        : <section className="dsm-trae-accounts" aria-label={t('row.accountsTitle')}>
          <div className="dsm-trae-accounts-head">
            <div>
              <h3 className="dsm-trae-accounts-title">{t('row.accountsTitle')}</h3>
              <p className="dsm-trae-accounts-hint">{t('row.accountsHint')}</p>
            </div>
            <button
              type="button"
              className="dsm-btn dsm-btn-outline"
              disabled={busy}
              onClick={onRescan}
            >
              {busy ? t('row.accountsScanning') : t('row.refreshTokens')}
            </button>
          </div>
          {/* A signed-out panel still lists what the Host FOUND, and the reason
              it refuses to use it. Dropping the table in this state is what made
              a dead binding a dead end: the Host returns the roster alongside the
              reason, and the card used to throw the roster away — so "the bound
              account's token cannot be refreshed" arrived with no rows to act on,
              and the only way out was editing the settings file by hand. */}
          {!signedIn || accounts.length === 0
            ? <div className="dsm-trae-usage-account" role="status">
                <div className="dsm-trae-usage-account-copy">
                  <div className="dsm-trae-usage-status">
                    <span aria-hidden="true" className="dsm-trae-usage-dot" style={dotStyle(status.status)} />
                    <span>{statusLabel}</span>
                  </div>
                  {signedIn
                    ? <span className="dsm-trae-usage-expiry">
                        {t('row.tokenExpiry', { expiresAt: formatDateTime(status.tokenExpiresAtMs) })}
                      </span>
                    : null}
                </div>
              </div>
            : null}
          {status.status !== 'error' && rows.length > 0
            ? <div className={`dsm-trae-account-table${credentialRegionIsAi ? '' : ' dsm-trae-account-table-checkin'}`}>
                {/* Column header, as the sibling WorkBuddy card has one: the
                    values line up in fixed tracks, so the eye reads DOWN a column
                    instead of re-finding the field on every row. Widths are
                    fractions of the container, not content — that is what stops
                    the "columns drift with the text" problem the previous table
                    had. */}
                <div className="dsm-trae-account-row dsm-trae-account-row-head" role="row">
                  <span>{t('row.accountColumnAccount')}</span>
                  <span>{t('row.accountColumnValue')}</span>
                  {credentialRegionIsAi ? null : <span>{t('row.accountColumnCheckin')}</span>}
                  {/* The actions column carries no header: the buttons speak
                      for themselves, and a label here would just be the word
                      "操作" above two words. */}
                  <span />
                </div>
                {rows.map(row => {
                  const warning = refreshTokenWarning(row.refreshExpiresAtMs, Date.now(), t, formatDateTime)
                  return (
                    /* One grid row per account: identity, worth, the day's
                       check-in, then the actions. The serving row is marked by a
                       LEFT ACCENT BAR plus the tint — a wash alone reads as a
                       zebra stripe in a long table. */
                    <div
                      key={row.id}
                      className={`dsm-trae-account-row${row.current ? ' dsm-trae-account-row-current' : ''}`}
                      role="row"
                    >
                      <span className="dsm-trae-account-who">
                        <span aria-hidden="true" className="dsm-trae-usage-dot" style={dotStyle(row.selected ? 'signed-in' : 'signed-out')} />
                        <span className="dsm-trae-account-name">
                          <b>{row.accountName}</b>
                          {/* Which account is serving, in WORDS. The tint alone
                              answers nothing when the question IS "which one is
                              it?". */}
                          {row.current ? <span className="dsm-trae-account-badge">{t('row.accountCurrentBadge')}</span> : null}
                          <span className="dsm-trae-account-meta">{row.meta}</span>
                          {/* The countdown that actually ends automatic renewal.
                              Per ACCOUNT, because the expiry is a property of
                              each credential, and rendered only when it is close
                              or already past — a healthy token must not add a
                              permanent line to every row. */}
                          {warning === undefined
                            ? null
                            : <span className={`dsm-trae-refresh-warn dsm-trae-refresh-warn-${warning.tone}`} role="status">
                                {warning.text}
                              </span>}
                          {row.error === undefined
                            ? null
                            : <span className={row.errorTone === 'busy' ? 'dsm-trae-account-note dsm-trae-account-note-busy' : 'dsm-trae-account-note'} role="status">{row.error}</span>}
                        </span>
                      </span>
                      <span className="dsm-trae-account-worth">{row.value}</span>
                      {credentialRegionIsAi
                        ? null
                        : <span className="dsm-trae-account-checkin-cell">
                            {row.claim === undefined
                              ? null
                              : <ClaimCell claim={row.claim} t={t} onClaim={() => { onClaim(row.id) }} />}
                          </span>}
                      <span className="dsm-trae-account-actions">
                        {/* The bound row offers no switch: it is already the one
                            in use, and a disabled copy of the badge beside the
                            badge said nothing. */}
                        {row.current
                          ? null
                          : <button
                              type="button"
                              className="dsm-btn dsm-btn-outline dsm-trae-account-switch"
                              disabled={switchingAccount || !writable}
                              onClick={() => { onSwitchAccount(row.id) }}
                            >
                              {switchingAccount ? t('row.accountSwitching') : t('row.accountSwitch')}
                            </button>}
                      </span>
                    </div>
                  )
                })}
              </div>
            : null}
          {/*
            Import / export (issue #37). Rendered on BOTH sign-in states, and
            outside the `signed-in` branch above on purpose: a machine that has
            never signed in is exactly where importing a file exported elsewhere
            matters most, and the export button simply stays disabled while there
            is nothing to select.
          */}
          <AccountTransfer
            t={t}
            // Import/export moves CREDENTIALS, which belong to a region, not a
            // billing pool: the enterprise panel shares the cn store.
            region={panel === 'ai' ? 'ai' : 'cn'}
            accounts={accounts.map(account => ({ id: account.id, accountName: account.accountName }))}
            onChanged={onTransferChanged}
          />
        </section>}
      {/*
        浏览器登录（新增账号）。

        这段必须放在 `dsm-trae-accounts` 那个 section **外面**：上面那块的整体
        条件是 `pool !== undefined ? null : …`，也就是一旦这个区域带账号池（已
        登录的 CN 面板就是这样），整块 section 都不渲染。把它写在 section 内部
        会让按钮在“最该出现”的时候恰好消失。

        放在两个分支之外（`signed-in` 与否都渲染），是因为一台从未登录过的机器
        最需要它：那正是本机没有 Trae 登录态、只能靠浏览器授权的场景。
      */}
      <OAuthSignIn t={t} panel={panel} onChanged={onTransferChanged} />

      {signedIn && creditsUnavailable === 'enterprise'
        ? <p className="dsm-trae-credits-unavailable" role="note">{t('row.enterpriseCreditsNotice')}</p>
        : null}
      {signedIn && alternatives !== undefined && alternatives.length > 0
        ? <div className="dsm-trae-usage-alternative" role="status">
            <p className="dsm-trae-usage-alternative-text">
              {t('row.creditsExhausted', { account: status.accountName })}
              {' '}
              {t('row.creditsAlternative', {
                accounts: alternatives
                  .map(alt => `${alt.accountName}（${t(`row.edition${alt.edition === 'cn' ? 'Cn' : alt.edition === 'sg' ? 'Sg' : alt.edition === 'solo' ? 'Solo' : 'SoloSg'}`)}：${formatNumber(alt.workAvailable + alt.generalAvailable)}）`)
                  .join('、'),
              })}
            </p>
            <button
              type="button"
              className="dsm-trae-usage-switch-button"
              disabled={switchingAccount || !writable}
              onClick={() => {
                const [target] = alternatives
                if (target !== undefined) onSwitchToAlternative(target.id)
              }}
            >
              {t('row.creditsAlternativeSwitch')}
            </button>
          </div>
        : null}
      {/* Credit about to lapse. Sits right after the exhausted/alternative rows,
          because it answers the same question those do — "is there anything I
          should do about my balance?" — and unlike them it is actionable while
          the account still works. */}
      {signedIn && creditsExpiry !== undefined
        ? <ExpiryNotice expiry={creditsExpiry} accountName={status.accountName} t={t} />
        : null}
      {rescanNote === undefined ? null : <p className="dsm-trae-usage-note" role="status">{rescanNote}</p>}

      {signedIn
        ? <>
            {pool !== undefined
              ? <AccountPool
                  panel={panel}
                  pool={pool}
                  models={models}
                  t={t}
                  settingsScope={settingsScope}
                  topActions={<button
                    type="button"
                    className="dsm-btn dsm-btn-outline"
                    disabled={busy}
                    onClick={onRescan}
                  >
                    {busy ? t('row.accountsScanning') : t('row.poolRescan')}
                  </button>}
                  tools={<div className="dsm-trae-pool-tool-row">
                    <span className="dsm-trae-pool-tool-label">{t('row.poolToolsLabel')}</span>
                    <AccountTransfer
                      t={t}
                      // The row already carries its own label; the section's
                      // heading would be a second one.
                      hideLabel
                      region={panel === 'ai' ? 'ai' : 'cn'}
                      accounts={accounts.map(account => ({ id: account.id, accountName: account.accountName }))}
                      onChanged={onTransferChanged}
                    />
                  </div>}
                  details={poolDetails}
                  claims={pool.checkinSupported === true ? poolClaims : undefined}
                  onClaim={onClaim}
                  deviceClaimed={deviceClaimed}
                  onBind={onSwitchAccount}
                  bindingBusy={switchingAccount}
                  onChanged={onPoolChanged}
                  onRefresh={onPoolRefresh}
                />
              : null}
            {status.checkin !== undefined && !status.checkin.enabled
              ? <p className="dsm-trae-usage-error">{t('row.checkinDisabled')}</p>
              : null}
            {status.checkinError === undefined || status.checkin?.checkedIn === true || status.checkin?.didCheckedIn === true || status.pool?.autoCheckinState?.deviceBlocked === true
              ? null
              : <p className="dsm-trae-usage-error">{t('row.checkinStatusError', { message: status.checkinError })}</p>}
          </>
        : null}
    </>
  )
}
