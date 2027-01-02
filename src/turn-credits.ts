/**
 * Correlate one local chat call with the credits its upstream request consumed.
 *
 * WHY A REGISTRY AND NOT A RETURN VALUE. The number is produced by the shim
 * while it forwards bytes, and the object that needs it is the adapter holding
 * only the SSE stream — two different objects, one request. They meet on an id
 * the adapter puts on the request header and the shim reads back, which is the
 * same seam `dsh-connect-workbuddy` uses for its per-turn charge: pi-ai hands
 * `model.headers` straight to the HTTP client, so a local field can ride along
 * without touching the wire protocol.
 *
 * WHY THE SHIM AND NOT pi-ai's USAGE. pi-ai's `parseChunkUsage` rebuilds the
 * usage object field by field and drops everything it does not name, and the
 * kernel's `mapUsage` (dsh-llm-pi-ai) rebuilds it AGAIN on the way out, so a
 * provider-specific `credits` counter put on the SSE payload never reaches the
 * assistant message. Reading the forwarded bytes here is the only place the
 * value still exists; the adapter then re-attaches it one layer higher, on the
 * kernel's own `usage` chunk, which is the object the chat view reads.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * The call whose HTTP request is being assembled on this async branch.
 *
 * WHY ASYNC CONTEXT RATHER THAN A PARAMETER. The id is BORN where the chunk
 * stream is wrapped, but it has to be READ one layer deeper, where pi-ai turns
 * `model.headers` into the request it sends — a seam that takes an object, not a
 * callback, so there is no argument to thread it through. AsyncLocalStorage
 * carries it across that boundary without changing a single signature, and it
 * is how the sibling `dsh-connect-workbuddy` plugin transports the same id.
 *
 * WHY THE ITERATION IS ALSO WRAPPED, NOT JUST THE SET-UP. pi-ai's provider
 * streams may be lazy: `stream()` can hand back a generator whose request is
 * only built when the first chunk is pulled. Stamping the header during
 * construction without also running the pulls inside this context would leave
 * the store empty at exactly the moment it is read.
 */
const current = new AsyncLocalStorage<{ id: string }>()

/** The id of the call this async branch is serving, if any. */
export function traeCreditRequestId(): string | undefined {
  return current.getStore()?.id
}

/** Run `work` with `id` readable through {@link traeCreditRequestId}. */
export function withTraeCreditContext<T>(id: string, work: () => T): T {
  return current.run({ id }, work)
}

/**
 * Request header carrying the local correlation id.
 *
 * Prefixed `x-dsh-` so it is unmistakably ours in a log, and never collides
 * with an OpenAI-compatible provider's own header.
 */
export const TRAE_CREDIT_HEADER = 'x-dsh-trae-credit-request'

/**
 * The keys Trae has been observed to report a request's charge under.
 *
 * Order matters: `credits` is the consumer-pool spelling this plugin's bridge
 * already forwards, while `original_credits` reads as the PRE-discount amount
 * and is therefore only a last resort — quoting it as the charge would
 * overstate what the account actually paid.
 */
const CREDIT_FIELDS = ['credits', 'credit', 'original_credits'] as const

/**
 * One watched call.
 *
 * The record deliberately outlives the last byte of its response: the shim
 * reads a charge and forwards the same bytes in the same tick, so the adapter
 * asks for the value AFTER the socket has finished — deleting the entry when
 * streaming stops would lose it on exactly the fast path.
 */
interface Pending {
  credits: number | undefined
}

const pending = new Map<string, Pending>()

/** First finite, non-negative credit counter in `usage`, if any. */
function creditOf(usage: unknown): number | undefined {
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return undefined
  const record = usage as Record<string, unknown>
  for (const field of CREDIT_FIELDS) {
    const value = record[field]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
    // A decimal amount arrives as a string on some routes; a negative one is
    // never a charge and is ignored rather than clamped to zero.
    if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) return Number(value)
  }
  return undefined
}

/**
 * Start watching `id` for a charge. The caller owns the id from here.
 *
 * Nothing is returned on purpose: there is no promise to await, because the
 * adapter reads the figure on the terminal chunk of the stream it is already
 * iterating. An accounting detail must never be able to hold an answer open.
 */
export function beginTraeCreditRequest(id: string): void {
  pending.set(id, { credits: undefined })
}

/**
 * Accept the charge one forwarded frame reported.
 *
 * LAST VALUE WINS, not a sum: the bridge repeats its accumulated usage object
 * on every chunk after the counters arrive, so adding frames together would
 * multiply one charge by however many chunks followed it. A multi-round turn
 * is already aggregated upstream before it is reported.
 */
export function recordTraeCredit(id: string | undefined, usage: unknown): void {
  if (typeof id !== 'string' || id === '') return
  const entry = pending.get(id)
  if (entry === undefined) return
  const credits = creditOf(usage)
  if (credits !== undefined) entry.credits = credits
}

/**
 * What `id` has reported so far, without waiting for anything.
 *
 * The shim records a frame BEFORE it forwards the bytes that carry it, so by
 * the time the adapter sees the stream stop, the figure is already here and no
 * wait is needed. `undefined` means "the upstream reported no charge", which is
 * an ordinary outcome and not a failure.
 */
export function peekTraeCredit(id: string | undefined): number | undefined {
  if (typeof id !== 'string' || id === '') return undefined
  return pending.get(id)?.credits
}

/** Stop watching `id`. Called by the adapter once its stream is over. */
export function releaseTraeCredit(id: string | undefined): void {
  if (typeof id !== 'string' || id === '') return
  pending.delete(id)
}

/** Ids still being watched. Test-only visibility into the registry. */
export function watchedTraeCredits(): readonly string[] {
  return [...pending.keys()]
}
