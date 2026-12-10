// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'

import * as clientEntry from '../src/client/index.tsx'
import { resetSidebarPanelWanted, setSidebarPanelWanted } from '../src/client/panel-switch.ts'

/**
 * Boots the REAL client entry against a simulated host line.
 *
 * This is the test that would have caught the shipped DSH 0.1.7 defect: on that
 * line `settingsScope` does not exist, so the entry's `inject` declaration kept
 * its fiber in `PENDING` forever — the plugin's browser half never ran, and the
 * user saw `web boot: 1 entry did not activate` /
 * `dsh-connect-trae: pending (waiting for service: settingsScope)`.
 *
 * `tests/client-fallback.spec.ts` cannot catch that: it mirrors the entry's
 * body by hand, so it exercises the IDEAS but never the real `inject` array.
 * Importing the real module is possible because its only runtime dependencies
 * are React and local files — every DSH package it names is a type-only import
 * and is erased at build time.
 *
 * The plugin targets DSH 0.1.7-rc.1 and up only, so the simulated lines are the
 * 0.1.7 shape (`configForms`, no `settingsScope`) and the no-settings-surface
 * shape (the card still renders, read-only).
 */

/** The services the 0.1.7 line provides. */
class Slots extends Service {
  readonly registrations: { name: string; key: string }[] = []
  constructor(owner: Context) { super(owner, 'slots') }
  /**
   * Mirrors the real service faithfully in ONE respect that matters here: the
   * callback's return value becomes this call's disposer. The sidebar panel
   * registration is kept as `push(ctx.slots.inject(...))`, so a double that
   * dropped it would leave "turned off again" indistinguishable from
   * "never registered" — the exact distinction the opt-in switch is about.
   */
  inject(_name: string, callback: () => void | (() => void)): () => void {
    return (callback() as (() => void) | undefined) ?? (() => {})
  }
  /**
   * The real 0.1.7 registry takes a slot's identity as `id` for the
   * conversation slots and as `key` for the plugin-config card slots — the
   * rc.6→rc.7 rename that this repository's client entry documents. The double
   * accepts either and records whichever was given, so an assertion about a
   * slot's identity cannot silently read `undefined` for a registration that
   * used the other spelling.
   */
  register(options: { name: string; key?: string; id?: string }): () => void {
    const entry = { name: options.name, key: options.key ?? options.id ?? '' }
    this.registrations.push(entry)
    // The REAL registry removes the entry when its disposer runs, and the
    // sidebar panel rides on exactly that (the opt-in switch disposes rather
    // than hiding). A double that only pushed would make "turned off again"
    // indistinguishable from "never registered".
    return () => {
      const index = this.registrations.indexOf(entry)
      if (index >= 0) this.registrations.splice(index, 1)
    }
  }
}

class Locale extends Service {
  constructor(owner: Context) { super(owner, 'locale') }
  register(): () => void { return () => {} }
  bind(): (key: string) => string { return key => key }
}

/**
 * The 0.1.7 settings surface: `configForms`, and NO `settingsScope`. The
 * mirror serves the patch-id namespace `dsh-connect-trae` — the shape the real
 * host reports (SettingsForms keys namespaces by `entry.options.id`, which the
 * include-wrapped loader keeps WITHOUT the `include:` prefix). A mutable
 * namespace list models the mirror gaining the entry after the client applied.
 */
class ConfigForms extends Service {
  readonly requested: string[] = []
  namespaces: { ns: string }[] = [{ ns: 'dsh-connect-trae' }]
  private readonly listeners = new Set<() => void>()
  constructor(owner: Context) { super(owner, 'configForms') }
  describe(): {
    getSnapshot(): { view: { namespaces: { ns: string }[] } }
    subscribe(listener: () => void): () => void
  } {
    return {
      getSnapshot: () => ({ view: { namespaces: this.namespaces } }),
      subscribe: (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
    }
  }
  get(ns: string): unknown {
    this.requested.push(ns)
    return { getSnapshot: () => ({ status: 'ready', value: {}, writable: true }), subscribe: () => () => {}, set: () => Promise.resolve(true) }
  }
  /** Publish a mirror change to subscribers (what the host does on describe). */
  publish(): void { for (const listener of [...this.listeners]) listener() }
}

type PluginShape = Parameters<Context['plugin']>[0]

async function boot(plugins: PluginShape[]): Promise<Context> {
  const ctx = new Context()
  for (const plugin of plugins) await ctx.plugin(plugin)
  return ctx
}

describe('client entry activation on 0.1.7', () => {
  it('ACTIVATES on a 0.1.7-shaped host and binds the served namespace', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })

    const ctx = await boot([Slots, Locale, ConfigForms])
    const fiber = ctx.plugin(clientEntry as unknown as PluginShape)

    // The regression: with `settingsScope` in `inject`, this fiber stayed
    // PENDING (0) forever because the service never appears.
    await vi.waitFor(() => { expect(fiber.state).toBe(2) /* ACTIVE */ })

    const slots = ctx.get('slots') as unknown as Slots
    const forms = ctx.get('configForms') as unknown as ConfigForms
    // The 0.1.7 slots are registered, and the scope came from configForms
    // bound to the namespace the mirror actually serves (the patch id, not the
    // declared fallback `trae`).
    // A third and fourth slot join the two config ones: the credit readout,
    // registered in BOTH of its seats (learned from workbuddy #62) —
    // `conversation.input.right` (immediately before the model picker) and
    // `conversation.composer.dock` (the ambient row below the input box, beside
    // the shell's own round/step/token pills). Both are registered
    // unconditionally because the CHOICE between them lives in the gate's
    // per-region `creditPosition` test — registering only the chosen seat would
    // mean re-registering a slot on every settings change, which this repository
    // already documents as fragile across DSH lines.
    //
    // The composer row exists precisely so two connector plugins do not fight
    // over a single shared row — which is why the earlier
    // `sidebar.footer.action` line is GONE (2.12.0): the sidebar foot is one
    // root-level row shared with the shell's own controls, so two plugins each
    // parking a line there squeezed one of them down to a clipped fragment. That
    // same crowding is what the second seat insures against: a list seat cannot
    // promise that every occupant is visible.
    //
    // The gate renders nothing unless this plugin's own model is selected AND
    // the setting names this seat.
    //
    // `conversation.input.model.label` is the HOST's model-picker row (the
    // upstream's activity badge, ported from the sibling workbuddy plugin): a
    // different seam from the two credit seats below, and registered
    // unconditionally too — the component renders the plain name for any
    // provider that is not ours.
    expect(slots.registrations.map(entry => entry.name).sort())
      .toEqual([
        'conversation.composer.dock',
        'conversation.input.model.label',
        'conversation.input.right',
        'conversation.input.right',
        'settings.section',
        'settings.section.icon',
      ])
    // The two SEATS must have DISTINCT slot ids: two registrations sharing one
    // id would have the second silently replace the first, leaving the setting
    // able to select a seat that is no longer registered — the readout would
    // then vanish entirely, which is the defect this feature exists to fix.
    // The double records the id under `key`, the field name the real 0.1.7
    // registry takes it as. Scoped to the two credit seats on purpose: the
    // model-label slot is a third `conversation.*` registration with no id.
    const pointSlots = slots.registrations.filter(entry =>
      entry.key === 'dsh-connect-trae-composer-points' || entry.key === 'dsh-connect-trae-stats-points')
    expect(pointSlots.map(entry => entry.key)).toEqual(['dsh-connect-trae-composer-points', 'dsh-connect-trae-stats-points'])
    expect(forms.requested).toEqual(['dsh-connect-trae'])
    expect(errors).toHaveLength(0)

    spy.mockRestore()
    await ctx.fiber.dispose()
  })

  it('REBINDS the scope when the mirror gains the namespace after apply', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })

    // The regression this pins: this plugin was added to a RUNNING profile, so
    // at client-apply time the mirror had already loaded without the trae
    // entry. A one-shot bind fell back to `trae` and every write was refused
    // (`No configurable plugin entry "trae"`). The scope must re-bind once the
    // mirror reports the entry.
    const ctx = await boot([Slots, Locale, ConfigForms])
    const forms = ctx.get('configForms') as unknown as ConfigForms
    forms.namespaces = [] // mirror already settled before the entry appeared
    const fiber = ctx.plugin(clientEntry as unknown as PluginShape)
    await vi.waitFor(() => { expect(fiber.state).toBe(2) })

    // Nothing to bind yet — the fallback `trae` must NOT be requested.
    expect(forms.requested).toEqual([])

    // The host describe now reports the entry; the mirror notifies.
    forms.namespaces = [{ ns: 'dsh-connect-trae' }]
    forms.publish()
    await vi.waitFor(() => { expect(forms.requested).toEqual(['dsh-connect-trae']) })

    expect(errors).toHaveLength(0)

    spy.mockRestore()
    await ctx.fiber.dispose()
  })

  /**
   * ISSUE #74: a duplicate registration must not escape as an uncaught error.
   *
   * The reporter's error was thrown from INSIDE the `inject` callback, on a
   * later declaration pass, and surfaced as
   *
   *   Uncaught Error: single slot "conversation.input.model.label" already has
   *   a registration at priority 0 (registered by dsh-connect-trae-client)
   *
   * — the plugin colliding with ITSELF. Two independent fixes are pinned here,
   * because either one alone leaves the other failure mode reachable:
   *
   *  1. the entry is RELEASED before it is registered again, so the duplicate
   *     never happens (the store-switch test above already exercises the
   *     dispose path; this one exercises the re-`apply` path);
   *  2. anything the registry DOES refuse is caught inside the callback, so it
   *     becomes a log line instead of a renderer crash.
   */
  it('survives the same client being applied twice (issue #74 self-collision)', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })

    const ctx = await boot([Slots, Locale, ConfigForms])
    // TWO fibers running the SAME entry: the reload/rebuild shape that applies
    // one client twice. `Context.plugin` returns a distinct fiber per callback,
    // so this really is two `apply()` runs over one service instance.
    const first = ctx.plugin(clientEntry as unknown as PluginShape)
    await vi.waitFor(() => { expect(first.state).toBe(2) })
    const second = ctx.plugin(clientEntry as unknown as PluginShape)
    await vi.waitFor(() => { expect(second.state).toBe(2) })

    const slots = ctx.get('slots') as unknown as Slots
    // ONE entry per seat, not two. Before the fix the second `apply` added a
    // duplicate and the double's `register` (like the real registry) would have
    // thrown — which is exactly the reported error.
    const names = slots.registrations.map(entry => entry.name).sort()
    expect(names).toEqual([
      'conversation.composer.dock',
      'conversation.input.model.label',
      'conversation.input.right',
      'conversation.input.right',
      'settings.section',
      'settings.section.icon',
    ])
    expect(errors).toHaveLength(0)

    spy.mockRestore()
    await ctx.fiber.dispose()
  })

  it('turns a registry refusal into a log line, never an uncaught throw (#74)', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })

    // The REAL failure shape: `inject` runs its callback LATER, so the throw
    // cannot be caught at the call site. This double defers the callback the
    // way the renderer does for an undeclared slot — if the guard were only a
    // try/catch around `inject`, the throw below would escape into the test.
    class DeferredSlots extends Service {
      readonly registrations: { name: string; key: string }[] = []
      private readonly pending: Array<() => void> = []
      constructor(owner: Context) { super(owner, 'slots') }
      inject(_name: string, callback: () => void | (() => void)): () => void {
        this.pending.push(() => { (callback as () => void)() })
        return () => {}
      }
      /** Run every deferred callback — where a real re-declaration would. */
      flush(): void { for (const run of this.pending.splice(0)) run() }
      register(options: { name: string; key?: string; id?: string }): () => void {
        // The registry's own rule for a `single` slot, which is what #74 hit.
        if (options.name === 'conversation.input.model.label') {
          throw new Error(`single slot "${options.name}" already has a registration at priority 0`)
        }
        const entry = { name: options.name, key: options.key ?? options.id ?? '' }
        this.registrations.push(entry)
        return () => {
          const index = this.registrations.indexOf(entry)
          if (index >= 0) this.registrations.splice(index, 1)
        }
      }
    }

    const ctx = await boot([DeferredSlots, Locale, ConfigForms])
    const fiber = ctx.plugin(clientEntry as unknown as PluginShape)
    await vi.waitFor(() => { expect(fiber.state).toBe(2) })
    const slots = ctx.get('slots') as unknown as DeferredSlots

    // Flushing is where the crash used to happen.
    expect(() => { slots.flush() }).not.toThrow()
    // The other seats still registered: one refused seat must not cost the rest.
    // The nav glyph is NOT here: it is injected from INSIDE the settings page's
    // callback, and this double defers every callback without running its effect
    // tree, so that nested `inject` is still pending at flush time — the same
    // deferral the page itself went through one frame earlier.
    expect(slots.registrations.map(entry => entry.name).sort()).toEqual([
      'conversation.composer.dock',
      'conversation.input.right',
      'conversation.input.right',
      'settings.section',
    ])
    // And the refusal was REPORTED rather than swallowed silently.
    expect(errors.some(args => String((args as unknown[])[0]).includes('model label slot failed to register'))).toBe(true)

    spy.mockRestore()
    await ctx.fiber.dispose()
  })

  it('ACTIVATES even with no settings surface at all, degrading to read-only', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })

    const ctx = await boot([Slots, Locale])
    const fiber = ctx.plugin(clientEntry as unknown as PluginShape)
    await vi.waitFor(() => { expect(fiber.state).toBe(2) })

    // A missing settings surface must not cost the card its slots: only saving
    // needs the scope, so the card still registers (the scope stays unbound
    // and read-only). BOTH credit seats register too — with no scope the gate
    // reads the switch as false and renders nothing, which is the correct
    // default for a host that cannot be asked. Losing the second seat here
    // would be invisible until a user picked it, so the count is asserted
    // rather than left implied. The fifth is the model-picker label; the sixth is the manual account selector, which
    // needs no settings at all (it reads the usage route directly).
    const slots = ctx.get('slots') as unknown as Slots
    expect(slots.registrations).toHaveLength(6)
    expect(errors).toHaveLength(0)

    spy.mockRestore()
    await ctx.fiber.dispose()
  })

  /**
   * The OPTIONAL sidebar panel, exercised through the REAL `apply()`.
   *
   * The store gate is what keeps the row off by default, and the panel row is
   * built from slot ENTRY METADATA — so "off" has to mean NO registration, not a
   * component returning null (which would leave a blank, still-clickable nav
   * button). Driving the store and watching the registry is the only way to see
   * that difference from outside.
   */
  it('registers the sidebar row and page only while the opt-in store says so', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })
    resetSidebarPanelWanted()

    const ctx = await boot([Slots, Locale, ConfigForms])
    const fiber = ctx.plugin(clientEntry as unknown as PluginShape)
    await vi.waitFor(() => { expect(fiber.state).toBe(2) })
    const slots = ctx.get('slots') as unknown as Slots

    const panelEntries = () => slots.registrations.filter(entry =>
      entry.name === 'sidebar.panellist' || entry.name === 'main')
    // OFF by default: no row, no page.
    expect(panelEntries()).toEqual([])

    // The switch turns BOTH on, sharing one id (the row addresses the page by
    // list id, so mismatched ids would open nothing), and without a reload.
    setSidebarPanelWanted(true)
    await vi.waitFor(() => { expect(panelEntries().length).toBe(2) })
    expect(panelEntries()).toEqual([
      { name: 'sidebar.panellist', key: 'dsh-connect-trae' },
      { name: 'main', key: 'dsh-connect-trae' },
    ])

    // And back off again: the entry disposes rather than hiding.
    setSidebarPanelWanted(false)
    await vi.waitFor(() => { expect(panelEntries()).toEqual([]) })

    expect(errors).toHaveLength(0)

    spy.mockRestore()
    await ctx.fiber.dispose()
    resetSidebarPanelWanted()
  })
})
