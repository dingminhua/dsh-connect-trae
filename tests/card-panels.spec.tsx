// @vitest-environment jsdom
/**
 * The card's SECTION TABS (account / models / diagnostics).
 *
 * Ported from the sibling `dsh-connect-workbuddy` card, whose settings page
 * split for exactly this reason: the card had grown into one long column that
 * carried two unrelated jobs — operating an account (who serves, what is left,
 * the check-in, the pool) and editing the catalog (which models, image input,
 * context budget). The two do not even commit the same way: an account change
 * lands on the click, a catalog change is a draft until 「保存」. One column
 * therefore put the save button screens away from what it saves.
 *
 * What these tests pin, and why each line matters:
 *
 *   DEFAULT    The card opens on the account section. A card that opened on a
 *              section the user did not ask for would hide the account state
 *              they came to check.
 *   HIDDEN     An inactive panel leaves the accessibility tree via the `hidden`
 *              attribute, and the ACTIVE one carries `role="tabpanel"`.
 *   MOUNTED    The ACCOUNT and MODELS panels stay in the DOM while inactive.
 *              This is not an implementation detail: remounting them would
 *              refetch usage and drop a half-filled catalog draft every time
 *              the user glanced at another section.
 *   ARIA       Exactly one tab is `aria-selected`, and each tab points at the
 *              panel it controls (and each panel back at its tab).
 *   SCOPE      The section tabs sit UNDER the region row: switching sections
 *              must never switch which provider the card is about.
 *   SIGNED OUT A signed-out card is one screen of instructions; it renders no
 *              section strip, and nothing may hide that screen behind a tab the
 *              user cannot see.
 *   DIAG       The diagnostics section reports what the card actually READ, by
 *              name rather than by id, and carries no control.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { TraeUsageCard } from '../src/client/TraeUsageCard.tsx'
import { TRAE_CARD_CSS } from '../src/client/styles.ts'
import { seriesLayoutCss } from '../src/client/series-layout.ts'
import type { TraeSettingsKey } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const t = ((key: TraeSettingsKey, params?: Record<string, unknown>) =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`) as never

/** A stand-in settings scope over one mutable document. */
function makeScope(initial: Record<string, unknown> = {}) {
  let value: Record<string, unknown> = structuredClone(initial)
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => ({ status: 'ready', value, writable: true }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: async (field: string, next: unknown) => {
      value = { ...value, [field]: structuredClone(next) }
      for (const listener of listeners) listener()
      return true
    },
  }
}

/** A signed-in CN document, trimmed to what these tests read. */
function usageOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'signed-in',
    accountId: 'account-1',
    accountName: 'demo-user',
    tokenExpiresAtMs: Date.now() + 3_600_000,
    region: 'cn',
    enabled: true,
    accounts: [
      { id: 'account-1', accountName: 'demo-user', edition: 'cn', region: 'cn', source: 'desktop', tokenExpiresAtMs: Date.now() + 3_600_000, selected: true },
    ],
    models: [
      { id: 'glm-5.2', name: 'GLM 5.2', contextWindow: 200_000, maxContextWindow: 1_000_000 },
      { id: 'kimi-k3', name: 'Kimi K3', contextWindow: 128_000 },
    ],
    enabledModelIds: ['glm-5.2'],
    credits: { total: 7500, consumed: 5_879.63, available: 1_620.37, workAvailable: 0, generalAvailable: 20.37, accounts: [] },
    ...overrides,
  }
}

/** Serve the usage route (and the per-account status route) from one stub. */
function stubFetch(document: Record<string, unknown>): void {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('account-status')) {
      return new Response(JSON.stringify({ id: 'account-1', checkin: { checkedIn: false, didCheckedIn: false, credits: 150, enabled: true } }), { status: 200 })
    }
    if (url.includes('/usage')) return new Response(JSON.stringify(document), { status: 200 })
    return new Response('{}', { status: 200 })
  }))
}

/** Expand the card and wait for the section strip the usage read reveals. */
async function renderOpen(document: Record<string, unknown> = usageOf()): Promise<void> {
  stubFetch(document)
  render(<TraeUsageCard t={t} settingsScope={makeScope() as never} />)
  fireEvent.click(screen.getByRole('button', { name: /row\.title/ }))
  await screen.findByRole('tab', { name: 'row.panelAccounts' })
}

/**
 * A panel or a section tab by its id.
 *
 * Scanned by class plus id rather than by a `#id` selector: inside this harness
 * an id selector occasionally resolves to null for an element that is plainly in
 * the tree. Matching the class list and comparing `el.id` is deterministic.
 */
function panel(id: PanelId): HTMLElement {
  const found = Array.from(document.querySelectorAll<HTMLElement>('.dsm-trae-panel'))
    .find(element => element.id === `dsm-trae-panel-${id}`)
  if (found === undefined) throw new Error(`no panel dsm-trae-panel-${id}`)
  return found
}

type PanelId = 'accounts' | 'capabilities' | 'models' | 'diag'

function tab(id: PanelId): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('.dsm-trae-panels [role="tab"]'))
    .find(element => element.id === `dsm-trae-tab-${id}`)
  if (found === undefined) throw new Error(`no tab dsm-trae-tab-${id}`)
  return found
}

describe('the card expiry notice names its account (issue #102)', () => {
  it('attributes the expiry sentence to the account the usage document describes', async () => {
    const usage = usageOf({
      accountName: 'Pooled User',
      credits: {
        total: 1_843.70, consumed: 700, available: 1_143.70, workAvailable: 0, generalAvailable: 1_143.70,
        accounts: [],
        expiry: {
          within24h: { total: 0, packs: 0 },
          within3d: { total: 0, packs: 0 },
          within7d: { total: 1_143.70, packs: 4, earliestExpiresAtMs: Date.now() + 3 * 86_400_000 },
          expired: { total: 0, packs: 0 },
        },
      },
    })
    await renderOpen(usage)
    const notice = globalThis.document.querySelector('.dsm-trae-expiry')
    expect(notice).not.toBeNull()
    expect(notice?.textContent).toContain('Pooled User')
  })
})

describe('the card splits into three sections', () => {
  it('opens on the account section, with the other two panels hidden', async () => {
    await renderOpen()
    expect(panel('accounts').hidden).toBe(false)
    expect(panel('models').hidden).toBe(true)
    expect(panel('diag').hidden).toBe(true)
  })

  it('shows the models section when its tab is clicked, and hides the account one', async () => {
    await renderOpen()
    fireEvent.click(tab('models'))
    expect(panel('models').hidden).toBe(false)
    expect(panel('accounts').hidden).toBe(true)
    // The panel is the real section, not a summary of it: the model list and
    // the save footer both live in there.
    expect(panel('models').querySelector('.dsm-trae-model-list')).not.toBeNull()
    expect(panel('models').querySelector('.dsm-trae-model-actions')).not.toBeNull()
  })

  it('shows the diagnostics facts when its tab is clicked', async () => {
    await renderOpen()
    fireEvent.click(tab('diag'))
    const text = panel('diag').textContent ?? ''
    expect(text).toContain('row.diagRegion')
    expect(text).toContain('row.tabCn')
    // The provider id is what a bug report is actually correlated on, so it is
    // printed verbatim rather than translated.
    expect(text).toContain('trae')
    expect(text).toContain('row.diagAccount')
    // …by NAME, not by id: the diagnostics panel must not print `account-1`.
    expect(text).toContain('demo-user')
    expect(text).not.toContain('account-1')
    expect(text).toContain('row.diagCatalog')
    expect(text).toContain('row.diagEnabled')
    expect(text).toContain('row.diagNoFailures')
  })

  it('keeps the account and model panels mounted, so a draft survives the trip', async () => {
    await renderOpen()
    // Present in the DOM while hidden: remounting would refetch usage and drop
    // unsaved catalog edits.
    expect(panel('models').querySelector('.dsm-trae-model-list')).not.toBeNull()
    fireEvent.click(tab('models'))
    expect(panel('models').querySelector('.dsm-trae-model-list')).not.toBeNull()
    // The account section is likewise still there behind the models panel.
    // Its marker is the pool/roster block, NOT `.dsm-trae-prefs`: the
    // preference switches moved to their own 「能力」 section, so asserting the
    // old marker here would fail for the right reason but describe the wrong
    // thing — "the account panel is mounted" is what this test is about.
    expect(panel('accounts').querySelector('.dsm-trae-pool-card, .dsm-trae-accounts')).not.toBeNull()
    // ...and the capabilities panel is mounted too, holding those switches.
    expect(panel('capabilities').querySelector('.dsm-trae-prefs')).not.toBeNull()
  })

  it('gives the preference switches their own section, with nothing that saves', async () => {
    await renderOpen()
    const caps = panel('capabilities')
    // The switches are HERE...
    expect(caps.querySelector('.dsm-trae-prefs')).not.toBeNull()
    expect(caps.textContent).toContain('row.panelCapabilitiesHint')
    // ...and NOT in the account section, which is about who is serving.
    expect(panel('accounts').querySelector('.dsm-trae-prefs')).toBeNull()
    // Every switch in this section commits on its own click, so there is no
    // Save/Reset footer. Asserted on the FOOTER's own classes rather than on
    // "any button", which is what this test wrongly said at first — the
    // sidebar-row switch needs no footer but the section still has controls.
    expect(caps.querySelector('.dsm-trae-model-actions')).toBeNull()
    expect(caps.querySelector('.dsm-trae-pool-save-row')).toBeNull()
  })

  it('keeps the icon picker in 能力, beside the switches, not in the account section', async () => {
    // The picker sat in the pool-settings header first, i.e. in 账号. That is the
    // wrong shelf: everything around it there is about WHICH ACCOUNTS serve, and
    // this control changes how the plugin is drawn. It also writes on click, so
    // it belongs with the other click-to-commit switches — not inside a block
    // whose note says 「点保存才生效」.
    await renderOpen()
    expect(panel('capabilities').querySelector('.dsm-icon-preference')).not.toBeNull()
    expect(panel('accounts').querySelector('.dsm-icon-preference')).toBeNull()
    // It is the LAST row of the prefs list: the three above change behaviour,
    // this one changes a drawing.
    const prefs = panel('capabilities').querySelector('.dsm-trae-prefs')
    expect(prefs?.lastElementChild?.classList.contains('dsm-icon-preference')).toBe(true)
  })

  it('does not leak trae section offsets into workbuddy CSS', () => {
    const css = seriesLayoutCss('workbuddy')
    expect(css).not.toContain('.dsm-workbuddy-section .dsm-workbuddy-pool{margin-bottom:-28px}')
    expect(css).not.toContain('.dsm-workbuddy-section .dsm-workbuddy-pool-save-bar{bottom:-24px}')
    expect(css).not.toContain('.dsm-workbuddy-section .dsm-workbuddy-usage .dsm-workbuddy-model-actions{position:sticky')
  })

  it('pins the models save bar to the bottom, like the account one', () => {
    // The bar used to be the model list's last row and nothing more: it scrolled
    // away with the content, so the two buttons that apply a catalog edit were
    // only reachable by scrolling to the very end. The account panel's bar was
    // already sticky, so the same card showed two different behaviours — the
    // models save button looked like it had gone missing.
    //
    // Asserted on the generated CSS, not on layout: jsdom computes no geometry,
    // so a rendered assertion here could only restate `position:sticky` from a
    // style object. The geometry itself was measured in a real browser.
    const css = seriesLayoutCss('trae')
    expect(css).toContain('.dsm-trae-section .dsm-trae-usage .dsm-trae-model-actions{position:sticky')
    // Same two offsets as the account bar: the shell's `.options` column pads
    // 24px below the scroll column's content box and the card adds 4px, so
    // `bottom:0` alone leaves the bar 28px above the visible edge.
    expect(css).toContain('.dsm-trae-section .dsm-trae-usage .dsm-trae-models{margin-bottom:-28px}')
    expect(css).toContain('.dsm-trae-section .dsm-trae-usage .dsm-trae-model-actions{position:sticky;bottom:-24px')
    // The bar's own bottom padding, matching the account bar's 12px. Without it
    // the buttons sit flush against the visible bottom edge once the bar is
    // pinned, while the account panel's buttons keep a 12px gap — the two bars
    // end up different heights at the same place on screen. Measured after the
    // fix: both bars 743–800, both button rows 756–788, both gaps 12px.
    expect(css).toContain('.dsm-trae-section .dsm-trae-usage .dsm-trae-model-actions{position:sticky;bottom:-24px;z-index:2;isolation:isolate;padding-bottom:12px')
  })

  it('orders the sections account, models, capabilities, diagnostics', async () => {
    await renderOpen()
    // READING ORDER, not an arbitrary list: who is serving → what can be served
    // → what the plugin may do with what it serves → the facts a bug report
    // needs. 「能力」 moved here (it briefly sat second, right after the
    // account) because its switches act on what 「模型」 enables.
    //
    // On the ids, not the labels: a label is localized text and this test must
    // not fail in a language we have not shipped.
    const order = Array.from(document.querySelectorAll<HTMLButtonElement>('.dsm-trae-panels [role="tab"]'))
      .map(tab => tab.id.replace('dsm-trae-tab-', ''))
    expect(order).toEqual(['accounts', 'models', 'capabilities', 'diag'])
  })

  it('marks exactly one tab selected and points each tab at its panel', async () => {
    await renderOpen()
    const selected = (): HTMLButtonElement[] =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('.dsm-trae-panels [role="tab"][aria-selected="true"]'))

    expect(selected().map(button => button.id)).toEqual(['dsm-trae-tab-accounts'])
    expect(tab('accounts').getAttribute('aria-controls')).toBe('dsm-trae-panel-accounts')

    fireEvent.click(tab('diag'))
    expect(selected().map(button => button.id)).toEqual(['dsm-trae-tab-diag'])
    expect(tab('diag').getAttribute('aria-controls')).toBe('dsm-trae-panel-diag')

    // Every panel names the tab that labels it.
    for (const id of ['accounts', 'models', 'diag'] as const) {
      expect(panel(id).getAttribute('aria-labelledby')).toBe(`dsm-trae-tab-${id}`)
    }
  })

  it('keeps the region scope untouched when the section changes', async () => {
    await renderOpen()
    // The region row is a DIFFERENT tablist: these section tabs select a part
    // of one provider's card, never the provider itself.
    const regions = Array.from(document.querySelectorAll<HTMLButtonElement>('.dsm-trae-tabs [role="tab"]'))
    expect(regions.map(button => button.textContent)).toHaveLength(3)
    const regionBefore = regions.find(button => button.getAttribute('aria-selected') === 'true')?.textContent

    fireEvent.click(tab('models'))
    const regionAfter = Array.from(document.querySelectorAll<HTMLButtonElement>('.dsm-trae-tabs [role="tab"]'))
      .find(button => button.getAttribute('aria-selected') === 'true')?.textContent
    expect(regionAfter).toBe(regionBefore)
  })

  it('carries no control in the diagnostics section', async () => {
    await renderOpen()
    fireEvent.click(tab('diag'))
    // A diagnostics panel that can change settings is a settings panel with a
    // worse name. Nothing in it may be focusable.
    expect(panel('diag').querySelectorAll('button, input, select, textarea, a[href]').length).toBe(0)
  })

  it('reports the check-in from the check-in document, not from the pool', async () => {
    // `pool` is a separate, OPT-IN feature: a CN profile with the pool switched
    // off still offers the daily reward. Judging the diagnostics row from
    // `pool.checkinSupported` therefore printed "not offered here" on exactly
    // the panel that does offer it.
    await renderOpen(usageOf({
      checkin: { checkedIn: false, didCheckedIn: false, credits: 150, enabled: true },
      pool: undefined,
    }))
    fireEvent.click(tab('diag'))
    const text = panel('diag').textContent ?? ''
    expect(text).toContain('row.diagCheckin')
    expect(text).toContain('row.diagCheckinOn')
    expect(text).not.toContain('row.diagCheckinOff')
  })

  it('renders EVERY model, with no inner scroller on the list', async () => {
    // The model list was briefly a max-height box with its own scrollbar, which
    // put the models a reader was looking for behind a second scroll gesture
    // inside a page that already scrolls. Every model is on the page now; the
    // only scroll is the card's own.
    const many = Array.from({ length: 30 }, (_, index) => ({
      id: `m-${index}`,
      name: `Model ${index}`,
      contextWindow: 128_000,
    }))
    await renderOpen(usageOf({ models: many, enabledModelIds: ['m-0'] }))
    fireEvent.click(tab('models'))

    const rows = panel('models').querySelectorAll('.dsm-trae-model')
    expect(rows.length).toBe(many.length)
    // Not one row is hidden, clipped or collapsed: a `hidden` attribute here
    // would mean "a scroller with extra steps".
    expect(Array.from(rows).filter(row => (row as HTMLElement).hidden).length).toBe(0)

    // The stylesheet must not cap the list again: no max-height, and no
    // overflow-y that would manufacture a scrollbar for it.
    const rule = /\.dsm-trae-model-list\{([^}]*)\}/.exec(TRAE_CARD_CSS)
    expect(rule).not.toBeNull()
    expect(rule?.[1]).not.toMatch(/max-height/)
    expect(rule?.[1]).not.toMatch(/overflow-y:\s*(auto|scroll)/)
  })

  it('renders no section tabs while signed out, and hides nothing', async () => {
    stubFetch({ status: 'signed-out', accounts: [], message: 'row.signedOutHint', searched: [] })
    render(<TraeUsageCard t={t} settingsScope={makeScope() as never} />)
    fireEvent.click(screen.getByRole('button', { name: /row\.title/ }))
    await waitFor(() => { expect(screen.getByText('row.signedOutHint')).toBeTruthy() })

    expect(document.querySelector('#dsm-trae-tab-accounts')).toBeNull()
    // The one screen of instructions stays visible: `hidden` is never applied
    // without the tabs that could undo it.
    expect(panel('accounts').hidden).toBe(false)
  })
})
