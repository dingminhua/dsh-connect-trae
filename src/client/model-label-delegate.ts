/**
 * Foreign-row delegation for the model-label single slot (#132).
 *
 * The lowest-priority entry renders every provider on a `single` slot. This
 * plugin wins that seat, so without delegation it can only reproduce the host's
 * name + `model.badge` for foreign rows. A plugin that decorates a provider it
 * does not register cannot publish that provider's `model.badge`; its own slot
 * entry is the only carrier, and losing the seat silently removes its chip.
 *
 * Delegation is deliberately narrow:
 * - only on a `single` slot (a keyed host already dispatches per provider);
 * - only to the first lower-priority entry after this plugin;
 * - connector entries are skipped, so two connectors cannot delegate into each
 *   other or replace the host fallback with an unknown component;
 * - the entry's own `inject()` face is merged, because stores and other business
 *   props live there rather than in `entry.options`.
 */
import { createElement } from 'react'
import type { ComponentType, ReactElement } from 'react'
import type { ModelLabelSeatKind } from './model-label-seat.ts'

export interface ModelLabelEntryLike {
  component: unknown
  options: { priority?: number }
  inject?: ((...args: never[]) => Record<string, unknown>) | undefined
  module?: string | undefined
  registrant?: string | undefined
  locale?: string | undefined
  store?: unknown
}

/** The first foreign entry that may render after this plugin's winning seat. */
export function nextForeignLabelEntry(
  entries: readonly ModelLabelEntryLike[],
  currentComponent: unknown,
  currentPriority: number,
  kind: ModelLabelSeatKind | undefined,
): ModelLabelEntryLike | undefined {
  if (kind !== 'single') return undefined
  return entries
    .filter(entry => entry.component !== currentComponent)
    .filter(entry => (entry.options.priority ?? 0) > currentPriority)
    .filter(entry => {
      const owner = `${entry.module ?? ''} ${entry.registrant ?? ''}`
      return !owner.includes('dsh-connect-')
    })
    // Manual delegation cannot reproduce the framework's positional scope,
    // locale and store synthesis. The verified dsh-amd-model-load entry uses a
    // zero-argument inject and declares neither locale nor store; anything outside
    // that safe subset keeps the host fallback instead of receiving broken props.
    .filter(entry => entry.locale === undefined && entry.store === undefined)
    .filter(entry => entry.inject === undefined || entry.inject.length === 0)
    .sort((left, right) => (left.options.priority ?? 0) - (right.options.priority ?? 0))[0]
}

/** Render the delegated entry with its own inject face and the owner's props. */
export function renderDelegatedLabel(
  entry: ModelLabelEntryLike,
  ownerProps: Record<string, unknown>,
): ReactElement | undefined {
  try {
    const injected = entry.inject?.() ?? {}
    return createElement(entry.component as ComponentType<Record<string, unknown>>, { ...ownerProps, ...injected })
  } catch {
    // A foreign entry whose inject face needs arguments this seam cannot supply
    // is not safe to render. Keep the host fallback rather than breaking the row.
    return undefined
  }
}
