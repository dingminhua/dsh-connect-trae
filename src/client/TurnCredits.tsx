/**
 * Per-Turn Trae credit readout, drawn under one finalized assistant message.
 *
 * WHY THE FIGURE IS READ OFF THE CHAT NODES RATHER THAN FETCHED. The charge for
 * a Turn is decided by the upstream and reported once, on the usage frame of
 * that Turn's request. The adapter stamps it onto the kernel chunk's `usage`
 * (`./adapter.ts`, `captureTraeCredits`), the kernel stores that object as-is on
 * the assistant node, and the Chat view hands those nodes to this seat — so the
 * number here is the reported charge, not a second estimate that could drift
 * from what the account was actually billed.
 *
 * WHY A TURN IS SUMMED RATHER THAN A MESSAGE. One Turn can issue several
 * requests (a tool round trip re-enters the model), and each is billed. Showing
 * the last request's charge under the message that ended the Turn would report a
 * fragment as if it were the whole cost.
 *
 * WHY OWNERSHIP NEEDS NO PROVIDER PROBE, unlike the composer readout
 * (`./ComposerPointsGate.tsx`). That readout asks the Host which provider is
 * SELECTED, because it describes what the next request will cost. This one
 * describes a Turn that has already happened, and the evidence for "this Turn
 * was ours" is the figure itself: `traeCredits` is a key only this plugin's
 * adapter writes. A projection-based test would additionally be WRONG after a
 * provider switch — every past Trae Turn would lose its readout the moment the
 * user picked another provider.
 *
 * WHY INCOMPLETE IS A SEPARATE WORD. An interrupted Turn, or a Turn where one
 * request reported a non-number, is a sum with a hole in it. Printing it as a
 * plain total would be a confident lie, so the copy switches to "reported" and
 * the reader is told the figure is a floor.
 */
import type { JSX } from 'react'
import type { TraeSettingsKey } from './locales.ts'

/** The translation shape this component needs, matching the slot's `inject`. */
export type TurnCreditsTranslate = (key: TraeSettingsKey, params?: Record<string, unknown>) => string

/**
 * The chat snapshot this readout consumes, as far as it is read here.
 *
 * Deliberately structural rather than imported: the client bundle must not pull
 * in a Host package at runtime (see `tests/client-runtime-imports.spec.ts`), and
 * a type-only import would still tie this module to one Host line's shape.
 */
export interface ChatSnapshotLike {
  legacy?: { nodes?: Iterable<unknown> }
  nodes?: { values?: () => Iterable<unknown>; get?: (key: unknown) => unknown }
  order?: readonly unknown[]
}

/** The selector hook the session slot injects. */
export type UseChatLike = (selector: (snapshot: ChatSnapshotLike) => string | undefined) => string | undefined

/** One Turn's running total while the nodes are walked. */
export interface TurnCreditsReading {
  /** Sum of the reported charges, absent when nothing has been reported yet. */
  amount?: number
  /** At least one request in this Turn could not be counted. */
  incomplete: boolean
}

/**
 * The assistant message a chat node carries, if it carries one.
 *
 * THREE SHAPES ARE ACCEPTED ON PURPOSE. The Chat view exposes each settled step
 * as an `assistant-step` node holding `data.finalNode`. Flat `assistant` records
 * (`AssistantMessageNode` in `dsh-client-ui-conversation`) instead carry
 * `messageId` / `turn` / `usage` / `interrupted` on the node itself and have NO
 * `data` object; earlier revisions read `data.turn` and dropped every one of
 * them (`message.turn === undefined`), which made a Turn shared with another
 * channel draw only the other channel's figure. Wrapped `assistant` nodes with
 * `data` are also still read, with the node-level field winning when present.
 */
function assistantOf(value: unknown): {
  messageId?: string
  turn?: number
  usage?: unknown
  interrupted: boolean
} | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const node = value as {
    kind?: unknown
    messageId?: unknown
    turn?: unknown
    usage?: unknown
    status?: unknown
    interrupted?: unknown
    data?: unknown
  }
  const data = (typeof node.data === 'object' && node.data !== null ? node.data : {}) as Record<string, unknown>
  const messageIdOf = (...candidates: unknown[]): string | undefined => {
    for (const candidate of candidates) if (typeof candidate === 'string' && candidate !== '') return candidate
    return undefined
  }
  const turnOf = (candidate: unknown): number | undefined =>
    typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : undefined

  if (node.kind === 'assistant') {
    if (data['status'] === 'running' || node.status === 'running') return undefined
    return {
      ...messageIdOf(node.messageId, data['messageId']) === undefined
        ? {}
        : { messageId: messageIdOf(node.messageId, data['messageId']) as string },
      ...turnOf(node.turn ?? data['turn']) === undefined ? {} : { turn: turnOf(node.turn ?? data['turn']) as number },
      usage: node.usage ?? data['usage'],
      interrupted: node.status === 'interrupted' || data['status'] === 'interrupted'
        || node.interrupted === true || data['interrupted'] === true,
    }
  }
  if (node.kind !== 'assistant-step') return undefined
  // A running Step has no finalized reply yet, so there is no charge to report
  // and no id to file it under; it joins the sum once it settles.
  if (data['status'] === 'running') return undefined
  const final = (typeof data['finalNode'] === 'object' && data['finalNode'] !== null ? data['finalNode'] : undefined) as
    | Record<string, unknown>
    | undefined
  if (final === undefined) return undefined
  return {
    ...messageIdOf(final['messageId'], data['messageId']) === undefined
      ? {}
      : { messageId: messageIdOf(final['messageId'], data['messageId']) as string },
    ...turnOf(data['turn'] ?? final['turn']) === undefined ? {} : { turn: turnOf(data['turn'] ?? final['turn']) as number },
    usage: final['usage'] ?? data['usage'],
    interrupted: data['status'] === 'interrupted' || final['interrupted'] === true,
  }
}

/**
 * The nodes of one chat snapshot, whichever shape the Host provides.
 *
 * Three shapes exist across DSH lines and all three are live on some install:
 * a plain `legacy.nodes` array, a store exposing `values()`, and a store plus a
 * separate `order` list. Returning `undefined` (rather than an empty list) lets
 * the caller tell "not loaded yet" from "loaded and empty".
 */
export function chatNodesOf(snapshot: ChatSnapshotLike | undefined): Iterable<unknown> | undefined {
  if (snapshot === undefined) return undefined
  const legacy = snapshot.legacy?.nodes
  if (legacy !== undefined) return legacy
  const store = snapshot.nodes
  if (typeof store?.values === 'function') return store.values()
  if (typeof store?.get === 'function' && Array.isArray(snapshot.order)) {
    return snapshot.order.map(key => store.get?.(key))
  }
  return undefined
}

/**
 * The index of message id → Turn reading, cached per node collection.
 *
 * The seat is rendered once per finalized assistant message and re-renders on
 * every snapshot change, so a naive walk would be O(messages²) per streamed
 * token. The nodes collection is a new object per snapshot, which makes a
 * `WeakMap` key exactly the right lifetime: one walk per snapshot, collected as
 * soon as the snapshot is.
 */
const creditIndexes = new WeakMap<object, Map<string, TurnCreditsReading>>()

/** Reported charges per Turn, so one Turn's messages share one sum. */
interface TurnAccumulator {
  amount?: number
  incomplete: boolean
}

/**
 * The credits recorded for the Turn owning `messageId`.
 *
 * @returns the Turn's reading, or `undefined` when this message belongs to no
 *   known Turn — which is also the answer for a Turn whose requests reported
 *   nothing at all, since there is then no figure to show.
 */
export function turnCreditsForMessage(
  nodes: Iterable<unknown>,
  messageId: string,
): TurnCreditsReading | undefined {
  const cacheKey = nodes as unknown as object
  let index = creditIndexes.get(cacheKey)
  if (index === undefined) {
    index = new Map()
    const turns = new Map<number, TurnAccumulator>()
    for (const value of nodes) {
      const message = assistantOf(value)
      if (message === undefined || message.turn === undefined) continue
      const { turn } = message
      let accumulator = turns.get(turn)
      if (accumulator === undefined) {
        accumulator = { incomplete: false }
        turns.set(turn, accumulator)
      }
      if (message.messageId !== undefined && !index.has(message.messageId)) {
        index.set(message.messageId, accumulator as TurnCreditsReading)
      }
      // An interrupted request may never deliver its `traeCredits` frame at all;
      // that hole is still an incomplete sum even when `reported` is absent.
      if (message.interrupted) accumulator.incomplete = true
      const reported = (message.usage as { traeCredits?: unknown } | null | undefined)?.['traeCredits']
      if (reported === undefined) {
        // No key at all means the upstream reported no charge for this request;
        // that is different from a reported zero (handled below), so the sum is
        // not grown — but a Turn that ends with only such requests shows nothing,
        // which is the honest answer for "unknown".
        continue
      }
      if (typeof reported === 'number' && Number.isFinite(reported) && reported >= 0) {
        const total = (accumulator.amount ?? 0) + reported
        if (Number.isFinite(total)) accumulator.amount = total
        else accumulator.incomplete = true
      } else {
        accumulator.incomplete = true
      }
    }
    creditIndexes.set(cacheKey, index)
  }
  return index.get(messageId)
}

/** Sub-0.001 charges are real but would round to `0`, which reads as free. */
const creditFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })

/** Owner props this seat receives from the Chat view. */
export interface TurnCreditsOwnerProps {
  messageId: string
}

/** Full props of the readout: owner + the two session-standard bits it needs. */
export type TurnCreditsProps = TurnCreditsOwnerProps & {
  useChat?: UseChatLike
  t: TurnCreditsTranslate
}

/**
 * The readout itself.
 *
 * Older Hosts declare `conversation.chat.assistant-actions` without providing the
 * Chat reader (that slot predates `useChat`), and a selector hook cannot be
 * called conditionally — so the guard lives in the exported wrapper below and
 * this component always receives a hook.
 */
function TurnCreditsReadingView({ messageId, useChat, t }: TurnCreditsProps & { useChat: UseChatLike }): JSX.Element | null {
  const label = useChat((snapshot) => {
    const nodes = chatNodesOf(snapshot)
    if (nodes === undefined) return undefined
    const reading = turnCreditsForMessage(nodes, messageId)
    if (reading?.amount === undefined) return undefined
    if (reading.amount === 0) return t('row.footerCreditsZeroReported')
    const amount = reading.amount > 0 && reading.amount < 0.001 ? '<0.001' : creditFormat.format(reading.amount)
    return t(reading.incomplete ? 'row.footerCreditsPartial' : 'row.footerCredits', { amount })
  })
  if (label === undefined) return null
  return <span className="dsm-trae-turn-footer-credits">{label}</span>
}

/** Slot entry point: absent Chat reader on an old Host means nothing is drawn. */
export function TraeTurnCredits(props: TurnCreditsProps): JSX.Element | null {
  const { useChat } = props
  if (useChat === undefined) return null
  return <TurnCreditsReadingView {...props} useChat={useChat} />
}
