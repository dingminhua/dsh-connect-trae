/**
 * Which settings namespace the card binds to (issue #113).
 *
 * The original rule was `find(ns === 'trae' || /trae/i.test(ns))`. `/trae/i` is
 * a substring match, so a SIBLING plugin's namespace — `llm-connect-trae-models`
 * from `dsh-connect-trae-models` — also matched. When that entry came first in
 * the mirror, the card bound to the wrong namespace and every save was refused
 * by the Host's schema check, while the card still looked writable.
 *
 * @module dsh-connect-trae/tests/settings-namespace
 */
import { describe, expect, it } from 'vitest'
import { pickSettingsNamespace, OWN_SETTINGS_NAMESPACE, FALLBACK_SETTINGS_NAMESPACE } from '../src/client/settings-namespace.ts'

const names = (...ns: string[]): { ns: string }[] => ns.map(name => ({ ns: name }))

describe('pickSettingsNamespace (issue #113)', () => {
  it('prefers its own entry id over a sibling that also matches /trae/i', () => {
    // The reported order: the models plugin's entry comes FIRST.
    const mirror = names('llm-connect-trae-models', 'dsh-connect-trae')
    expect(pickSettingsNamespace(mirror)).toBe(OWN_SETTINGS_NAMESPACE)
  })

  it('never binds to a sibling plugin namespace, whatever the order', () => {
    // Only siblings present: nothing here is ours, so the answer must NOT be a
    // sibling — a wrong namespace is worse than none, because the scope then
    // reports writable and the failure only shows up as a refused write.
    const mirror = names('llm-connect-trae-models', 'dsh-connect-workbuddy')
    const picked = pickSettingsNamespace(mirror)
    expect(picked).not.toBe('llm-connect-trae-models')
  })

  it('still binds when mounted under an include: prefixed id', () => {
    // A profile patch may mount the entry as `include:dsh-connect-trae`; that is
    // this plugin, so it must win over any sibling.
    const mirror = names('llm-connect-trae-models', 'include:dsh-connect-trae')
    expect(pickSettingsNamespace(mirror)).toBe('include:dsh-connect-trae')
  })

  it('falls back to the bare `trae` namespace when the entry id is absent', () => {
    // Hosts that mount without a Loader entry serve the declared fallback.
    expect(pickSettingsNamespace(names(FALLBACK_SETTINGS_NAMESPACE))).toBe(FALLBACK_SETTINGS_NAMESPACE)
  })

  it('uses a fuzzy match as the last resort, so an unusual mount is not dead', () => {
    // An unexpected name that is still clearly this plugin: better a guess than
    // a permanently read-only card.
    expect(pickSettingsNamespace(names('my-trae-build'))).toBe('my-trae-build')
  })

  it('returns undefined when nothing trae-ish is served', () => {
    expect(pickSettingsNamespace(names('dsh-connect-workbuddy', 'other'))).toBeUndefined()
    expect(pickSettingsNamespace([])).toBeUndefined()
  })

  it('does not treat a namespace merely containing "trae" as ours when a real one exists', () => {
    // `trae-something` is ambiguous; the exact id must still win.
    expect(pickSettingsNamespace(names('trae-extra', 'dsh-connect-trae'))).toBe(OWN_SETTINGS_NAMESPACE)
  })
})
