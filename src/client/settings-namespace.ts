/**
 * Which settings namespace the card should bind to.
 *
 * DSH keys settings namespaces by the Loader ENTRY ID, so this plugin's own
 * namespace is whatever the profile mounted it as (`dsh-connect-trae`,
 * `include:dsh-connect-trae`, or the bare fallback `trae` on a host that
 * mounts without a Loader entry). The client cannot read `ctx.fiber.entry`
 * (that is host-side), so it picks from the describe mirror by NAME — and
 * that is where issue #113 broke it.
 *
 * THE BUG (issue #113, reported by @aominds). The original rule was
 *
 *     namespaces.find(entry => entry.ns === 'trae' || /trae/i.test(entry.ns))
 *
 * `/trae/i` is a SUBSTRING match, so it also accepts a DIFFERENT plugin's
 * namespace: with `dsh-connect-trae-models` installed, its entry
 * `llm-connect-trae-models` matches `/trae/i`. When that entry happened to come
 * first in the mirror, `find()` returned it, the card bound to the wrong
 * namespace, and every save was refused by the Host's schema check
 * (`settings field "accounts" was not persisted`). The card then also reported
 * "no free model in this region" because the write that would have stored the
 * catalog never landed.
 *
 * Worse than "not found": binding to a foreign namespace LOOKS like success.
 * The scope reports `writable: true`, the controls stay enabled, and the
 * failure only surfaces as a refused write — which is why the reporter saw a
 * healthy diagnostics page next to a card that could not save anything.
 *
 * THE RULE, in order:
 *  1. this plugin's own entry id, exactly (`dsh-connect-trae`);
 *  2. a namespace that clearly belongs to us — contains `trae` but is not a
 *     sibling plugin (`models`, `workbuddy`, ... are separate plugins that
 *     merely share the word);
 *  3. the bare fallback `trae`;
 *  4. anything matching `/trae/i`, as a last resort, so an unusual mount name
 *     still works rather than leaving the card permanently read-only.
 *
 * Step 4 is deliberately kept: this module's job is to bind SOMETHING usable,
 * and a host that serves the plugin under an unexpected name is better served
 * by a fuzzy guess than by a dead card. Steps 1-2 are what make the guess
 * correct in the presence of sibling plugins.
 *
 * @module dsh-connect-trae/client/settings-namespace
 */

/** This plugin's own Loader entry id — the namespace the Host serves. */
export const OWN_SETTINGS_NAMESPACE = 'dsh-connect-trae'

/** The declared fallback, used by hosts that mount without a Loader entry. */
export const FALLBACK_SETTINGS_NAMESPACE = 'trae'

/**
 * Words that mark a namespace as a SIBLING plugin rather than this one.
 *
 * `dsh-connect-trae-models` is a real, separate plugin (issue #113) whose
 * namespace `llm-connect-trae-models` contains `trae`. Binding to it makes every
 * save fail, so these are excluded before the fuzzy fallback runs.
 */
const SIBLING_MARKERS = ['models', 'workbuddy'] as const

export interface NamespaceEntry {
  ns: string
}

/**
 * Pick the namespace this card should bind to, from the describe mirror.
 *
 * @returns the namespace name, or `undefined` when the mirror lists none that
 *          could be ours — the caller then stays read-only rather than writing
 *          into a namespace it does not own.
 */
export function pickSettingsNamespace(
  entries: readonly NamespaceEntry[],
  own: string = OWN_SETTINGS_NAMESPACE,
): string | undefined {
  const names = entries.map(entry => entry.ns)
  // 1. Our exact entry id.
  if (names.includes(own)) return own
  // 2. A name that contains `trae` and is not a sibling plugin's.
  const ours = names.find(ns =>
    /trae/i.test(ns) && !SIBLING_MARKERS.some(marker => ns.toLowerCase().includes(marker)))
  if (ours !== undefined) return ours
  // 3. The bare fallback.
  if (names.includes(FALLBACK_SETTINGS_NAMESPACE)) return FALLBACK_SETTINGS_NAMESPACE
  // 4. Last resort: anything trae-ish, so an unusual mount still binds — but
  //    STILL excluding sibling plugins. A wrong namespace is worse than none:
  //    the scope reports `writable: true`, the controls stay enabled, and the
  //    only symptom is a refused write (issue #113). Reporting "no namespace"
  //    at least leaves the card honestly read-only.
  return names.find(ns =>
    /trae/i.test(ns) && !SIBLING_MARKERS.some(marker => ns.toLowerCase().includes(marker)))
}
