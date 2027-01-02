import { normalizeUsageCache } from './usage-cache.ts'
import { randomUUID } from 'node:crypto'
import { SseDecoder, decodeTraeEvent } from './sse.ts'
import { toolCallsDefect } from './tool-call-completeness.ts'
import type { ToolCallDefect, ToolCallDraft } from './tool-call-completeness.ts'
import { describeFetchError } from './fetch-error.ts'
import { TraeStreamFailure } from './upstream.ts'
import type { TraeCatalog } from './catalog.ts'
import type { TraeChatResult, TraeSessionUsage, TraeUpstreamClient, TraeUpstreamErrorKind } from './upstream.ts'

/** Billing-side cache lookup passed to the bridge (issue #136). */
export type TraeSessionUsageLookup = (sessionId: string, signal?: AbortSignal) => Promise<TraeSessionUsage | undefined>

interface OpenAIToolCallDelta {
  index: number
  id?: string
  type?: 'function'
  function?: { name?: string; arguments?: string }
}

/**
 * One upstream failure as Trae reports it inside a 200 SSE body: an `error`
 * event, or any event carrying a `code` at or above Trae's error band.
 */
export interface TraeFailure {
  code?: number
  message: string
  extra?: unknown
}

/**
 * What Trae's in-stream error codes mean. Measured 2026-10-01 on live
 * credentials (issue #19), and re-measured 2026-10-12 on a live CN credential
 * (issue #33) with a 22-function × 6-model chat matrix:
 *
 *  - `1005` — the model needs a paid plan. Trae answers HTTP 200 with
 *    `event:error {"code":1005,"message":"","extra":"{\"plan\":1}"}`, so the
 *    gate is only visible in `extra.plan`; `gpt-6-sol` returned it under both
 *    `solo_work_remote` and `solo_agent_remote` on a free account.
 *  - `4011` — Trae throttled the SOLO route for this account. Trae's own text
 *    is `your requests have exceeded the rate limit. Please wait and try again
 *    later.`, and issue #33 is why that text is now taken at face value: the
 *    earlier reading of 4011 as "this function does not serve that model" is
 *    contradicted by measurement. On CN that condition is `4001`, and all 22
 *    functions answered `4001` — never `4011` — for a model absent from their
 *    roster, while `glm-5.3` streamed normally under its own function. Rate
 *    limiting is per account, route and moment, which is exactly the shape of
 *    that report: the same model through the same function was fine for days
 *    and then failed, with Trae's own text saying "rate limit".
 *  - `4001` — `config_name` is not one this function serves.
 *  - `4008` — the account's SOLO quota is exhausted. Deliberately a different
 *    code from `4011`: Trae words this one `your requests have exceeded the
 *    quota`, so "I still have plenty of credits" and "I am being throttled" are
 *    two different statements, and a user hits the second without touching the
 *    first (issue #33).
 *  - `4023` — the model name is unknown on the route that was asked.
 *  - `4222` — the ENTERPRISE tenant's allowance is exhausted. Measured
 *    2026-10-17 on a live tenant account whose enterprise credit ran out: the
 *    gateway answered HTTP 200 with `{"code":4222,"message":""}` for a model
 *    that streamed normally moments earlier (and still streams on the consumer
 *    gateway). Like `4008` it is a billing fact rather than a config one, but
 *    it is specific to the tenant pool -- the consumer balance is unaffected,
 *    which is why it must not be folded into the `4008` reading.
 *  - `2001` — the upstream has not published its function config for the route
 *    that was asked. Evidence is issue #39: on a live CN account every SOLO
 *    function's `get_detail_param` answered HTTP 200 with `config_info_list:
 *    []` (an empty directory), and each chat call failed with
 *    `{"code":2001,"message":"no function config found for appId=...,
 *    function=solo_work_remote"}` (and the variant `[LLMUtilsChat.resolveByUsage]
 *    function is empty, cannot resolve model by usage=`). The roster came back
 *    empty and then self-resolved later with rows per function, so this is a
 *    TRANSIENT server-side gap the user can wait out or retry — never a local
 *    credential, plugin or account fault, and not something to re-login for.
 *  - `3004` — Trae's own shared-queue rate limit (issue #85). Its text is
 *    `We're sorry, your requests have exceeded the rate limit.`, the same
 *    condition `4011` reports for the SOLO route, and it arrives as an
 *    `error` event AFTER `request_wait_in_queue` / `progress_notice` — which is
 *    why it is classified identically but is a distinct code worth keeping (the
 *    queue is shared, so it says nothing about this account's SOLO route).
 *    Deliberately NOT read as a quota: the kernel checks quota wording BEFORE
 *    rate-limit wording, so one stray "quota" would mis-file it as unretryable.
 */
const TRAE_ERROR_HINTS: Readonly<Record<number, string>> = {
  1001: 'Trae could not authenticate the request; the stored credential needs to be refreshed or replaced',
  3004: 'Trae throttled the shared request queue for this account (a rate limit, not the credit balance)',
  4017: 'Trae temporarily restricted this account through risk control',
  1005: 'Trae requires a paid plan for this model; the current account\'s plan does not cover it',
  2001: 'Trae has not published its function config for this route (an upstream condition, not a local credential or config problem)',
   4001: 'Trae does not serve this model under the SOLO function the request used (config_name rejected); refresh the model catalog in case the upstream model id changed',
  4008: 'Trae reports the account\'s SOLO quota is exhausted for this request',
  4011: 'Trae throttled the SOLO channel for this account (a rate limit, not the credit balance)',
  4023: 'Trae does not recognise this model name on the SOLO route that was asked',
  4222: 'The enterprise tenant allowance is exhausted (tenant spend is separate from the personal credit balance; the consumer gateway still has its own)',
}

/** `extra` is a JSON *string* on the wire; unwrap it to read `plan`. */
function traeErrorPlan(extra: unknown): number | undefined {
  let value = extra
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown } catch { return undefined }
  }
  if (typeof value !== 'object' || value === null) return undefined
  const plan = (value as Record<string, unknown>)['plan']
  return typeof plan === 'number' ? plan : undefined
}

/**
 * `2001` covers two unrelated conditions, so its hint is chosen by the
 * upstream's own wording (issue #111).
 *
 *  - `missing new user promo request identity` — a NEW-USER PROMO model needs
 *    `session_id` in the body. Deterministic: the same call fails forever, and
 *    the fix is in the request, not in waiting. `prepareSoloBody` now always
 *    stamps one, so this text should not be reachable in practice — it is kept
 *    so an older build's message is not misread as "upstream condition".
 *  - anything else (issue #39's `no function config found for appId=…`) — the
 *    roster came back empty and self-resolved later. Genuinely transient.
 */
const PROMO_IDENTITY_HINT = 'Trae refused a new-user promo model because the request carried no session identity (a request-body problem, not an upstream outage)'

/** A readable message for an in-stream Trae failure, with its code preserved. */
export function describeTraeFailure(failure: TraeFailure): string {
  const plan = traeErrorPlan(failure.extra)
  const incomplete = isAgentV3IncompleteFailure(failure)
  const hint = failure.code === 2001 && /promo request identity/i.test(failure.message)
    ? PROMO_IDENTITY_HINT
    : incomplete ? 'Trae returned an incomplete response'
      : failure.code === undefined ? 'Trae refused the request' : TRAE_ERROR_HINTS[failure.code] ?? 'Trae refused the request'
  const parts = [
    hint,
    ...plan === undefined ? [] : [`plan ${plan}`],
    ...failure.code === undefined ? [] : [`Trae code ${failure.code}`],
  ]
  const detail = failure.message.trim()
  // Trae's own text is appended as detail rather than replacing the hint, so the
  // message carries both the plugin's reading of the code and the upstream's own
  // words. It is NOT dropped: the client classifies an error by this text (see
  // classifyTraeFailure), and upstream wording is evidence — issue #33 showed
  // the plugin's own 4011 hint asserting a cause Trae's text contradicted.
  const message = detail === '' ? parts.join(' · ') : `${parts.join(' · ')} · upstream: ${detail}`
  // Once the SSE headers are gone, pi-ai/DSH only receive this text. A leading
  // xx status is the documented fallback classifier, so server-side failures
  // must carry it explicitly or DSH files them as non-retryable PI_AI_ERROR
  // (issue #173).
  return isRetryableServerFailure(failure) ? `502: ${message}` : message
}

/** Failures DSH should retry after the plugin's own bounded retry is exhausted. */
function isRetryableServerFailure(failure: TraeFailure): boolean {
  if (typeof failure.extra !== 'object' || failure.extra === null) return false
  const extra = failure.extra as { agentV3Incomplete?: unknown; v5Stall?: unknown; v5EmptyToolCalls?: unknown; v5StreamError?: unknown; v5ContinuationKind?: unknown; transportError?: unknown }
  return extra.agentV3Incomplete === true || extra.v5Stall === true || extra.v5EmptyToolCalls === true || extra.v5StreamError === true || extra.v5ContinuationKind === 'server' || extra.transportError === true
}

/**
 * HTTP status + error kind for an in-stream failure, so the loopback shim can
 * answer with a real error instead of a truncated 200 stream.
 *
 * `1005` is a subscription gate: 402 is what makes clients stop rather than
 * retry, and it is truthful.
 *
 * `4011` is a rate limit and is reported as one — `429` / `soft_rate` (issue
 * #33). It previously answered `400` / `client`, which contradicted both its own
 * message and the client's own behaviour: pi-ai classifies an error by its text
 * (`/\b429\b|rate.?limit/i` → `RATE_LIMIT`), and `RATE_LIMIT` is retryable, so
 * the kernel retried five times with backoff while this function called the same
 * failure a non-retryable client error. Reporting the real status makes all
 * three agree, and `soft_rate` is already what `fallback-upstream` refuses to
 * replay — correct, since a throttled route is not a route-compatibility
 * problem.
 *
 * `4008` means exhausted SOLO quota and shares the credit failure category.
 * `4017` restricts the account temporarily and shares the rate-limit category.
 * These account failures must reach pooled-account failover; replaying another
 * route for the same account cannot restore quota or remove its restriction.
 * Everything else stays a client-side rejection.
 *
 * `3004` joins the rate-limit category for the same reason as `4011` and on the
 * same evidence (issue #85): Trae's text says "rate limit", the kernel's own
 * text classifier says RATE_LIMIT, and `soft_rate` is what makes the account
 * pool try a DIFFERENT account instead of replaying the throttled one. It
 * previously fell through to `400`/`client` — a non-retryable verdict on a
 * condition that is retryable by definition.
 */
function classifyTraeFailure(failure: TraeFailure): { status: number; kind: TraeUpstreamErrorKind } {
  if (typeof failure.extra === 'object' && failure.extra !== null) {
    const continuationKind = (failure.extra as { v5ContinuationKind?: unknown }).v5ContinuationKind
    if (continuationKind === 'authentication') return { status: 401, kind: 'authentication' }
    if (continuationKind === 'soft_rate') return { status: 429, kind: 'soft_rate' }
    if (continuationKind === 'server') return { status: 502, kind: 'server' }
    if (continuationKind === 'client') return { status: 400, kind: 'client' }
    if ((failure.extra as { transportError?: unknown }).transportError === true) return { status: 502, kind: 'transport' }
  }
  if (isRetryableServerFailure(failure)) {
    return { status: 502, kind: 'server' }
  }
  if (failure.code === 1001) return { status: 401, kind: 'authentication' }
  if (failure.code === 1005 || failure.code === 4008) return { status: 402, kind: 'hard_credit' }
  if (failure.code === 3004 || failure.code === 4011 || failure.code === 4017) return { status: 429, kind: 'soft_rate' }
  return { status: 400, kind: 'client' }
}

/** Whether an empty upstream turn is safe to replay before any bytes reach the client. */
function isAgentV3IncompleteFailure(failure: TraeFailure): boolean {
  return typeof failure.extra === 'object' && failure.extra !== null
    && (failure.extra as { agentV3Incomplete?: unknown }).agentV3Incomplete === true
}

/**
 * Trae codes this build has actually measured (`TRAE_ERROR_HINTS`). Used to
 * recognise a refusal that arrives in an UNNAMED event: the generic rule only
 * trusts the 4xxx error band, and `3004` sits below it (issue #85). Membership
 * is the point — an arbitrary low `code` field on a normal payload still does
 * not become an error.
 *
 * DEPENDS ON: every entry in `TRAE_ERROR_HINTS` being a FAILURE code. Adding a
 * hint for a code that is not a failure would silently widen the unnamed-event
 * rule to cover it, so the two tables must keep the same purpose.
 */
const KNOWN_FAILURE_CODES: ReadonlySet<number> = new Set(Object.keys(TRAE_ERROR_HINTS).map(Number))

/**
 * Trae's numeric error code, or undefined.
 *
 * Accepts the string form too: the wire is JSON and Trae has been inconsistent
 * about quoting numerics elsewhere (`extra` is a JSON *string*). Reading only
 * `typeof === 'number'` would make the `3004` fix (issue #85) silently stop
 * working the day the code arrives as `"3004"` — the failure would fall through
 * to a codeless `client` verdict with nothing in the logs to say why.
 */
function traeCodeOf(payload: Record<string, unknown> | undefined): number | undefined {
  const raw = payload?.['code']
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw)
  return undefined
}

/** Recognise an in-stream failure event, or return undefined for anything else. */
function traeFailureOf(decoded: ReturnType<typeof decodeTraeEvent>): TraeFailure | undefined {
  if (decoded.type !== 'unknown') return undefined
  const payload = decoded.data as Record<string, unknown> | undefined
  const code = traeCodeOf(payload)
  if (decoded.event !== 'error' && !(code !== undefined && (code >= 4000 || KNOWN_FAILURE_CODES.has(code)))) return undefined
  return {
    ...code === undefined ? {} : { code },
    message: typeof payload?.['message'] === 'string' ? payload['message'] : '',
    ...payload?.['extra'] === undefined ? {} : { extra: payload['extra'] },
  }
}

function normalizeToolCalls(value: unknown): OpenAIToolCallDelta[] {
  if (!Array.isArray(value)) return []
  const calls: OpenAIToolCallDelta[] = []
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue
    const record = raw as Record<string, unknown>
    const rawFunction = typeof record['function_call'] === 'object' && record['function_call'] !== null
      ? record['function_call'] as Record<string, unknown>
      : typeof record['function'] === 'object' && record['function'] !== null
        ? record['function'] as Record<string, unknown>
        : {}
    const fn = {
      ...typeof rawFunction['name'] === 'string' ? { name: rawFunction['name'] } : {},
      ...typeof rawFunction['arguments'] === 'string' ? { arguments: rawFunction['arguments'] } : {},
    }
    calls.push({
      index: typeof record['index'] === 'number' ? record['index'] : calls.length,
      ...typeof record['id'] === 'string' ? { id: record['id'] } : {},
      ...record['type'] === 'function' ? { type: 'function' as const } : {},
      ...Object.keys(fn).length === 0 ? {} : { function: fn },
    })
  }
  return calls
}

/**
 * Upstream finish reasons that already say "this turn did not end normally".
 *
 * `length` is the one that decides the outcome downstream: it is the ONLY
 * reason dsh-llm-pi-ai tolerates a half-written tool call for — it drops the
 * incomplete call instead of raising `MALFORMED_RESPONSE`. Overwriting it
 * with `tool_calls` turned a recoverable truncation into a dead turn (issue
 * #93).
 *
 * `content_filter` and `network_error` belong to the same set because pi-ai
 * treats them as failures too: upgrading either to `tool_calls` would run a
 * tool the upstream had already refused to finish.
 */
const HARD_FINISH_REASONS: ReadonlySet<string> = new Set(['length', 'content_filter', 'network_error'])

/**
 * The `finish_reason` the bridge reports, and what it had to judge to do so.
 *
 * The upstream's own reason wins whenever it says the turn ended abnormally.
 * The bridge only ever *upgrades* a plain completion to `tool_calls`, and only
 * when the accumulated tool calls are whole — issue #93's whole defect was
 * upgrading them unconditionally.
 */
function decideFinishReason(
  upstreamReason: string | undefined,
  drafts: ReadonlyMap<number, ToolCallDraft>,
): { reason: string, defect: ToolCallDefect | undefined } {
  const reason = upstreamReason ?? ''
  const defect = toolCallsDefect(drafts.values())
  if (HARD_FINISH_REASONS.has(reason)) return { reason, defect }
  // A call the upstream cut off is reported as `length` even when the upstream
  // claimed a plain `stop`: its arguments cannot be parsed, and `length` is the
  // only reason the downstream tolerates. `stop` would make the same broken
  // arguments fatal for the whole turn.
  if (defect !== undefined) return { reason: 'length', defect }
  if (drafts.size > 0) return { reason: 'tool_calls', defect }
  return { reason: reason === '' ? 'stop' : reason, defect }
}

/**
 * The accumulated tool calls, described for a log line.
 *
 * The LENGTH of the arguments, never the arguments themselves: they are the
 * user's own code (issue #93 cut a ~10 KB inline script in half).
 */
function describeToolCallDrafts(drafts: ReadonlyMap<number, ToolCallDraft>): Array<{ index: number, name: string, argumentsLength: number }> {
  return [...drafts.entries()].map(([index, draft]) => ({ index, name: draft.name, argumentsLength: draft.arguments.length }))
}

/**
 * Report a turn that ended with a tool call still open.
 *
 * Issue #93 asked for this because the two causes are indistinguishable after
 * the fact: the upstream stopping on its output limit (`finish_reason:
 * "length"`) and the upstream dropping the connection (no `done` event at
 * all) both used to arrive as `tool_calls`. The detail carries the received
 * argument length so the two can be told apart afterwards.
 */
function reportTruncatedToolCall(
  decided: { reason: string, defect: ToolCallDefect | undefined },
  upstreamReason: string | undefined,
  drafts: ReadonlyMap<number, ToolCallDraft>,
  model: string,
  log?: (message: string, detail?: unknown) => void,
): void {
  if (drafts.size === 0 || decided.reason !== 'length') return
  const cause = upstreamReason === undefined
    ? 'the stream ended without a done event'
    : `the upstream reported finish_reason "${upstreamReason}"`
  const consequence = decided.defect === undefined
    ? 'the turn ends on the output limit'
    : 'the incomplete call is dropped instead of failing the turn'
  log?.(`dsh-connect-trae: ${cause} while a tool call was still open; reporting length so ${consequence}`, {
    model,
    finishReason: decided.reason,
    upstreamFinishReason: upstreamReason ?? null,
    ...decided.defect === undefined ? {} : { defect: decided.defect },
    calls: describeToolCallDrafts(drafts),
  })
}

/**
 * Bounded budget for the optional billing lookup (issue #136).
 *
 * The SSE `token_usage` event is preferred whenever it reports a nonzero cache
 * read; this path only runs for turns where SSE says zero, and is capped at
 * two attempts / 1.5s total. A healthy cache report never pays for it.
 */
const CACHE_USAGE_BACKFILL_BUDGET_MS = 1_500
const CACHE_USAGE_BACKFILL_ATTEMPTS = 2
const CACHE_USAGE_BACKFILL_RETRY_DELAY_MS = 300

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Resolve within `budgetMs`, or return undefined without rejecting.
 *
 * The caller's lookup already swallows transport errors; this timer is the
 * second line of defence so a broken billing endpoint can never hold the final
 * usage chunk — and therefore the turn — open indefinitely.
 */
function withinDeadline<T>(promise: Promise<T>, budgetMs: number): Promise<T | undefined> {
  if (budgetMs <= 0) return Promise.resolve(undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), budgetMs)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/** The billing record is usable only when it describes THIS exact SSE turn. */
function usableSessionUsage(
  candidate: TraeSessionUsage | undefined,
  inputTokens: number,
  outputTokens: number,
): candidate is TraeSessionUsage {
  if (candidate === undefined) return false
  if (candidate.inputTokens !== inputTokens || candidate.outputTokens !== outputTokens) return false
  if (!Number.isFinite(candidate.cacheReadTokens) || candidate.cacheReadTokens < 0 || candidate.cacheReadTokens > inputTokens) return false
  if (candidate.cacheWriteTokens !== undefined
    && (!Number.isFinite(candidate.cacheWriteTokens) || candidate.cacheWriteTokens < 0)) return false
  return true
}

/** Convert Trae's named SSE events into OpenAI chat-completion SSE chunks. */
export function bridgeTraeSoloStream(response: Response, model: string, sessionUsage?: TraeSessionUsageLookup): Response {
  const source = response.body
  if (source === null) return new Response(null, { status: 502 })
  return bridgeTraeSource(source, model, undefined, sessionUsage)
}

/** {@link bridgeTraeSoloStream} over an already-opened byte stream. */
function bridgeTraeSource(
  source: ReadableStream<Uint8Array>,
  model: string,
  log?: (message: string, detail?: unknown) => void,
  sessionUsage?: TraeSessionUsageLookup,
): Response {
  const id = `chatcmpl-${randomUUID().replaceAll('-', '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const sse = new SseDecoder()
  /**
   * Every tool call seen so far, accumulated across its deltas.
   *
   * Issue #93: the bridge used to keep a single `sawToolCalls` flag and report
   * `tool_calls` for any stream that had contained one. What the flag could
   * not say is whether the call was WHOLE — and an upstream that cuts a tool
   * call in half must not look like one that finished it.
   */
  const toolCallDrafts = new Map<number, ToolCallDraft>()
  let emittedFinishReason = false
  let upstreamEnded = false
  let upstreamError: Error | undefined
  // OpenAI-shaped usage object. It is mostly flat counters, but
  // `prompt_tokens_details` nests the cache breakdown, so the value type is
  // widened beyond `number` rather than narrowing the cache fields away.
  let usage: Record<string, unknown> | undefined
  /**
   * `metadata.session_id`, captured when the upstream sends it. The billing
   * lookup below addresses the record by this id, so it must come from the
   * same stream and must never be guessed.
   */
  let sessionId: string | undefined

  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): Uint8Array => encoder.encode(`data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...usage === undefined ? {} : { usage },
  })}\n\n`)

  /**
   * Fill a zero SSE cache counter from Trae's billing record (issue #136).
   *
   * The SSE `token_usage` event sometimes reports `cache_read_input_tokens: 0`
   * while the commercial record for the same `session_id` has the real
   * `cache_read_token`. Only this exact condition triggers a lookup:
   *
   * - an SSE usage object exists and `prompt_tokens_details.cached_tokens` is 0;
   * - the stream carried `metadata.session_id`;
   * - the caller opted in (`cacheUsageBackfill`) and the upstream exposes
   *   `sessionUsage()`.
   *
   * The billing record is applied only when its input/output counters match
   * the SSE usage exactly, and it never overwrites a nonzero SSE cache value.
   * Every failure — transport, timeout, malformed record, mismatch — returns
   * silently and leaves the original usage untouched.
   */
  const backfillCacheUsage = async (): Promise<void> => {
    if (usage === undefined || sessionId === undefined || sessionUsage === undefined) return
    const rawDetails = usage['prompt_tokens_details']
    if (typeof rawDetails !== 'object' || rawDetails === null || Array.isArray(rawDetails)) return
    const details = rawDetails as Record<string, unknown>
    if (details['cached_tokens'] !== 0) return
    const inputTokens = usage['prompt_tokens']
    const outputTokens = usage['completion_tokens']
    if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number') return
    const id = sessionId
    const deadline = Date.now() + CACHE_USAGE_BACKFILL_BUDGET_MS
    for (let attempt = 0; attempt < CACHE_USAGE_BACKFILL_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        const waitMs = Math.min(CACHE_USAGE_BACKFILL_RETRY_DELAY_MS, deadline - Date.now())
        if (waitMs <= 0) return
        await sleep(waitMs)
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      const request = (async () => sessionUsage(id, AbortSignal.timeout(remaining)))()
        .catch(() => undefined)
      const candidate = await withinDeadline(request, remaining)
      if (!usableSessionUsage(candidate, inputTokens, outputTokens)) continue
      const nextDetails: Record<string, unknown> = { ...details, cached_tokens: candidate.cacheReadTokens }
      const existingWrite = nextDetails['cache_write_tokens']
      if ((typeof existingWrite !== 'number' || existingWrite === 0)
        && candidate.cacheWriteTokens !== undefined && candidate.cacheWriteTokens > 0) {
        nextDetails['cache_write_tokens'] = candidate.cacheWriteTokens
      }
      usage = { ...usage, prompt_tokens_details: nextDetails }
      return
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader()
      const consume = async (event: ReturnType<SseDecoder['push']>[number]): Promise<void> => {
        const decoded = decodeTraeEvent(event)
        if (decoded.type === 'unknown') {
          const failure = traeFailureOf(decoded)
          if (failure !== undefined) {
            // Trae surfaces quota/authorisation failures as an `error` event.
            // Surface it as a real upstream failure instead of letting DSH see
            // a completed-but-empty response (EMPTY_RESPONSE). Codes that arrive
            // before any output are turned into a real HTTP error by
            // {@link bridgeTraeSoloStreamOrFail}, which is the path the bridge
            // actually uses; this arm only covers a failure that interrupts an
            // already-streaming answer.
            //
            // Issue #85: that late failure still has to carry its KIND. The HTTP
            // status is gone by then, so the shim can only report a failure by
            // writing an error frame into the stream — and it must know whether
            // this was a rate limit or a dead socket to do that. A plain `Error`
            // left it guessing from the text, which is how a 3004 became a
            // generic `TRANSPORT` retry loop.
            const classified = classifyTraeFailure(failure)
            upstreamError = new TraeStreamFailure(
              describeTraeFailure(failure),
              classified.kind,
              classified.status,
              failure.code,
            )
          }
          return
        }
        if (decoded.type === 'diagnostic') {
          // Issue #67: record what the upstream said about prompt caching.
          // `prompt_cache_pool_record: null` alone does NOT establish "no
          // cache": issue #136 showed a zero SSE cache counter for a request
          // that the billing record proved was served from cache. The field
          // remains a diagnostic, not a verdict on the numbers.
          if (decoded.promptCachePoolRecord !== undefined || decoded.pipeline !== undefined) {
            log?.('dsh-connect-trae: upstream request diagnostics', {
              model,
              promptCachePoolRecord: decoded.promptCachePoolRecord,
              pipeline: decoded.pipeline,
              providerModelName: decoded.providerModelName,
            })
          }
          // Issue #136: the billing lookup addresses the record by the id the
          // upstream echoed in this exact metadata frame.
          if (event.event === 'metadata') {
            try {
              const metadata = JSON.parse(event.data) as Record<string, unknown>
              if (typeof metadata['session_id'] === 'string' && metadata['session_id'] !== '') sessionId = metadata['session_id']
            } catch { /* malformed metadata is already a diagnostic-only frame */ }
          }
          return
        }
        if (decoded.type === 'delta') {
          const delta: Record<string, unknown> = {}
          if (decoded.text !== '') delta['content'] = decoded.text
          if (decoded.reasoning !== undefined && decoded.reasoning !== '') delta['reasoning_content'] = decoded.reasoning
          const toolCalls = normalizeToolCalls(decoded.toolCalls)
          if (toolCalls.length > 0) {
            for (const call of toolCalls) {
              const draft = toolCallDrafts.get(call.index) ?? { name: '', arguments: '' }
              // A later delta may repeat the name, or send an empty one; the
              // last NON-EMPTY name is the call's name.
              const name = call.function?.name
              if (name !== undefined && name !== '') draft.name = name
              const args = call.function?.arguments
              if (args !== undefined) draft.arguments += args
              toolCallDrafts.set(call.index, draft)
            }
            delta['tool_calls'] = toolCalls
          }
          if (Object.keys(delta).length > 0) controller.enqueue(chunk(delta))
        } else if (decoded.type === 'usage') {
          // Preserve upstream counters and normalize cache_read_input_tokens /
          // cache_creation_input_tokens plus compatible aliases into OpenAI's
          // prompt_tokens_details.cached_tokens / .cache_write_tokens, which
          // pi-ai reads. These counters are subsets of prompt_tokens (see
          // docs/ISSUE10_DIAGNOSIS.md); missing counters remain missing and do
          // not establish whether a billing discount was applied.
          usage = normalizeUsageCache(JSON.parse(event.data) as Record<string, unknown>)
        } else if (decoded.type === 'done') {
          upstreamEnded = true
          // Trae may send both `event: done` and a trailing `[DONE]`. Emit one
          // OpenAI finish chunk only; pi-ai requires a non-null finish_reason
          // before the stream closes.
          if (!emittedFinishReason) {
            // Mark the terminal state before erroring the controller so the
            // post-loop fallback never enqueues after controller.error().
            emittedFinishReason = true
            if (upstreamError !== undefined) {
              controller.error(upstreamError)
              return
            }
            const decided = decideFinishReason(decoded.finishReason, toolCallDrafts)
            reportTruncatedToolCall(decided, decoded.finishReason, toolCallDrafts, model, log)
            await backfillCacheUsage()
            controller.enqueue(chunk({}, decided.reason))
          }
        }
      }
      try {
        while (true) {
          const next = await reader.read()
          if (next.done) break
          for (const event of sse.push(decoder.decode(next.value, { stream: true }))) await consume(event)
        }
        for (const event of sse.finish()) await consume(event)
        if (upstreamError !== undefined && !upstreamEnded) {
          controller.error(upstreamError)
          return
        }
        // A clean EOF is a valid Trae termination even when it omits an
        // explicit done event. Synthesize the required OpenAI finish chunk.
        //
        // Without an upstream reason the bridge has to judge the tool calls
        // itself: a call whose arguments do not close was cut off, and saying
        // `tool_calls` would make the downstream treat the broken arguments as
        // a malformed-but-complete response and fail the turn (issue #93).
        if (!emittedFinishReason) {
          emittedFinishReason = true
          const decided = decideFinishReason(undefined, toolCallDrafts)
          reportTruncatedToolCall(decided, undefined, toolCallDrafts, model, log)
          await backfillCacheUsage()
          controller.enqueue(chunk({}, decided.reason))
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      } catch (error) {
        controller.error(error)
      } finally {
        reader.releaseLock()
      }
    },
    cancel(reason) { return source.cancel(reason) },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

/**
 * How far {@link openTraeSource} reads before giving up on finding a failure.
 * Trae opens a real answer with small `metadata` / `timing_cost` events, so a
 * healthy stream is recognised well inside these bounds; they exist only so a
 * pathological stream cannot stall the response headers.
 */
const PEEK_MAX_CHUNKS = 64
const PEEK_MAX_BYTES = 262_144

/**
 * How long the peek may keep waiting once Trae has acknowledged the request
 * (`queue` / `progress` / diagnostics) but has sent no output yet.
 *
 * Issue #85 needs the peek to hold on past a queue event, because the 3004
 * shared-queue rate limit arrives right after one — but a genuinely queued
 * request waits for MINUTES, and the loopback answering 200 is what starts the
 * kernel's own idle clock. So the extra wait is a budget, not an unbounded
 * block: inside it a refusal becomes a real HTTP status (which the account pool
 * can act on by switching accounts); past it the stream is handed over exactly
 * as it arrives, which is the behaviour every queue had before this change.
 */
const PEEK_SETTLE_MS = 2_500

/**
 * One complete DSML tag, in every spelling the upstream has been seen to emit.
 *
 * DeepSeek's V4 family calls tools with its own markup language instead of the
 * structured `tool_calls` field, and when the surrounding protocol loses the
 * opening half of that markup only the closing tags arrive — as ordinary
 * assistant TEXT (issue #118). The bars are FULLWIDTH `｜` (U+FF5C) in what Trae
 * relayed, single `｜` in DeepSeek's own tokenizer, and ASCII `|` after a
 * gateway that re-encodes; all three are matched so the detector does not
 * depend on which transport carried the bytes.
 */
const DSML_COMPLETE_TAG = /^<(?:\/)?(?:｜{1,2}|\|{1,2})\s*DSML\s*(?:｜{1,2}|\|{1,2})[^<>]*>/u

/**
 * The same tag cut off before its `>`.
 *
 * Only ever allowed as the LAST piece of the text: it is the tag the upstream
 * was still writing when it stopped, and a half-written tag in the middle would
 * mean the answer is prose with markup in it, which is not this defect.
 */
const DSML_PARTIAL_TAG = /^<(?:\/)?(?:｜{1,2}|\|{1,2})\s*DSML\s*(?:｜{1,2}|\|{1,2})[^<>]*$/u

/**
 * A DSML tag that may still be arriving, matched as a PREFIX.
 *
 * Used by the peek, not by the final verdict: at this point the text is only
 * the head of the answer, so "could this still become markup?" is the question
 * that decides whether to keep reading. Every piece after `<` is optional so a
 * single `<` counts — and that costs at most one more chunk, because the next
 * byte decides it.
 */
const DSML_TAG_PREFIX = /^<(?:\/)?(?:\|{0,2})(?:[Dd][Ss]?[Mm]?[Ll]?)?(?:\s*\|{0,2})?[^<>]*$/u

/**
 * How much text the peek will hold while it is still undecided.
 *
 * A residue is a few dozen characters; this bound exists so a pathological
 * answer that opens with `<` and never closes a tag cannot hold the response
 * headers. Past it the text is treated as a real answer and streams at once.
 */
const DSML_RESIDUE_MAX_CHARS = 512

/**
 * An attribute assignment inside a tag (`name="read"`, `args='{}'`).
 *
 * Its presence is what separates issue #118's residue from a REAL tool call
 * written in the same markup: `</｜｜DSML｜｜ invoke>` carries nothing, while
 * `<｜｜DSML｜｜ invoke name="read" args="{}">` carries the whole call. Discarding
 * the second as residue would throw away a tool call that was never re-issued,
 * so a tag with any attribute disqualifies the answer outright.
 */
const DSML_ATTRIBUTE = /\b[A-Za-z_][\w-]*\s*=/u

/**
 * Whether `text` is nothing but DSML markup.
 *
 * Issue #118: when this is true the turn was WASTED — the upstream reported
 * `finish_reason: "stop"` with no `tool_calls`, so nothing downstream can tell
 * it apart from a model that answered with an empty message. The agent loop
 * ends, and the residue is written into the history where it reinforces itself.
 *
 * The bridge cannot repair the markup: the opening tags never arrived, so there
 * is nothing to re-parse. Recognising it is what makes a retry possible.
 *
 * Whitespace between tags is ignored, because the upstream emits the tags on
 * their own lines. Anything else — prose before, after, or between them — makes
 * this false: a turn that also answered was not wasted, and retrying it would
 * duplicate work. Neither does a tag carrying attributes (see
 * {@link DSML_ATTRIBUTE}): that markup still holds a name and arguments, so the
 * answer is a tool call the bridge must not discard.
 */
export function looksLikeDsmlResidue(text: string): boolean {
  let rest = text.trim()
  if (rest === '') return false
  let tags = 0
  while (rest !== '') {
    const complete = DSML_COMPLETE_TAG.exec(rest)
    if (complete !== null) {
      if (DSML_ATTRIBUTE.test(complete[0])) return false
      tags += 1
      rest = rest.slice(complete[0].length).trimStart()
      continue
    }
    // A half-written tag that already carries an attribute is a call being
    // written, not the tail of a residue.
    if (DSML_ATTRIBUTE.test(rest)) return false
    return tags > 0 && DSML_PARTIAL_TAG.test(rest)
  }
  return tags > 0
}

/**
 * Whether the head of an answer could still turn out to be DSML markup.
 *
 * Deliberately looser than {@link looksLikeDsmlResidue}: it is asked while the
 * answer is still arriving, so a tag that is still being written counts — even a
 * bare `<`. The cost of being wrong is one more chunk read; the cost of being
 * too strict is missing the defect entirely.
 *
 * It has to consume COMPLETE tags, not just look at the head. An earlier version
 * tested the whole accumulated text against {@link DSML_TAG_PREFIX}, which does
 * not admit `>` — so the first finished tag (`</｜｜DSML｜｜ invoke>`) already read
 * as "not residue", the peek released, `done` had not arrived yet, and
 * `residueOnly` was false for every stream that delivered the residue in more
 * than one network chunk. Every residue fixture joined all deltas into a single
 * chunk, which hid it: only then did `done` land before the release. Real
 * streams send one delta per chunk.
 */
function couldBeDsmlResidue(text: string): boolean {
  if (text.length > DSML_RESIDUE_MAX_CHARS) return false
  let rest = text.trimStart()
  while (rest !== '') {
    const complete = DSML_COMPLETE_TAG.exec(rest)
    if (complete !== null) {
      // A tag that already carries an attribute is a real tool call being
      // written out; there is nothing left to decide, so release at once.
      if (DSML_ATTRIBUTE.test(complete[0])) return false
      rest = rest.slice(complete[0].length).trimStart()
      continue
    }
    if (DSML_ATTRIBUTE.test(rest)) return false
    return DSML_TAG_PREFIX.test(rest)
  }
  // Every tag so far is markup with no attributes: still undecided, because a
  // residue is only confirmed at `done`. Keeping the peek open here is what
  // makes the verdict possible at all.
  return true
}

/** One `reader.read()` result, named here because the DOM lib is not in scope. */
type ReadableStreamReadResultOf = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>

/** One read, or "not yet" without cancelling the stream or losing the read. */
type PeekRead =
  | { kind: 'chunk'; value: ReadableStreamReadResultOf }
  | { kind: 'timeout'; pending: Promise<ReadableStreamReadResultOf> }

/**
 * Read with a deadline that does NOT abort the stream.
 *
 * `reader.read()` cannot be cancelled without cancelling the body, so a timed-out
 * read is returned to the caller as `pending` and handed on to
 * {@link replayTraeSource}: the bytes still arrive, they just arrive after the
 * peek gave up waiting for them. Without that handoff the first chunk of a slow
 * answer would sit in a discarded promise and be lost.
 */
async function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  waitMs: number | undefined,
): Promise<PeekRead> {
  const pending = reader.read()
  // The race below drops the chunk branch on timeout; marking `pending` handled
  // here keeps a late rejection from becoming an unhandled one before the replay
  // stream awaits it. It does not swallow the error for that await.
  void pending.catch(() => {})
  if (waitMs === undefined) return { kind: 'chunk', value: await pending }
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<PeekRead>(resolve => {
    timer = setTimeout(() => resolve({ kind: 'timeout', pending }), Math.max(0, waitMs))
  })
  try {
    return await Promise.race([pending.then(value => ({ kind: 'chunk' as const, value })), expired])
  } finally {
    clearTimeout(timer)
  }
}

/** Replay the bytes the peek consumed, then drain the rest of the upstream. */
function replayTraeSource(
  buffered: readonly Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ended: boolean,
  pending?: Promise<ReadableStreamReadResultOf>,
): ReadableStream<Uint8Array> {
  let index = 0
  let waiting = pending
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = buffered[index]
      if (chunk !== undefined) {
        index += 1
        controller.enqueue(chunk)
        return
      }
      if (waiting !== undefined) {
        // The peek's timed-out read: consume it rather than starting a second
        // read on a locked reader.
        const settled = await waiting
        waiting = undefined
        if (settled.done) { controller.close(); return }
        controller.enqueue(settled.value)
        return
      }
      if (ended) { controller.close(); return }
      const next = await reader.read()
      if (next.done) { controller.close(); return }
      controller.enqueue(next.value)
    },
    async cancel(reason) { await reader.cancel(reason).catch(() => {}) },
  })
}

/**
 * Open the upstream answer, failing fast when Trae refuses BEFORE producing any
 * output.
 *
 * This exists because Trae reports authorisation and subscription failures
 * inside a **200** SSE body. Relaying that as a 200 and aborting mid-stream
 * (what this bridge used to do) loses the code at the HTTP boundary: pi-ai only
 * sees a truncated stream and reports `Stream ended without finish_reason`,
 * which reads as a network fault and is retried five times — the exact symptom
 * in issue #19. Peeking until the first real output lets a refusal become a
 * normal error response with its code and plan intact.
 *
 * The peek is limited to the head of the stream and replayed verbatim, so a
 * healthy answer keeps streaming with no buffering beyond the first event.
 */
async function openTraeSource(response: Response): Promise<
  | { ok: true; source: ReadableStream<Uint8Array>; residueOnly: boolean }
  | { ok: false; status: number; kind: TraeUpstreamErrorKind; message: string }
> {
  const body = response.body
  if (body === null) return { ok: false, status: 502, kind: 'server', message: 'Trae upstream returned no response body' }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const sse = new SseDecoder()
  const buffered: Uint8Array[] = []
  let bytes = 0
  let ended = false
  let pending: Promise<ReadableStreamReadResultOf> | undefined
  /**
   * The assistant text seen so far, and what came with it.
   *
   * Issue #118: the residue is TEXT, so the peek's old rule — "the first
   * `delta` means the answer started, stop looking" — stopped exactly one event
   * too early to see it. Holding the text lets the peek ask a different
   * question: is this answer still indistinguishable from DSML markup? A real
   * answer diverges on its first character and is released immediately, so the
   * extra buffering costs a healthy turn nothing.
   */
  let text = ''
  let sawToolCall = false
  let sawFinish = false
  /**
   * Absolute deadline for the extra wait, fixed the FIRST time Trae
   * acknowledges the request.
   *
   * A per-read timeout would not bound anything: Trae keeps a queued request
   * alive with a `progress_notice` every few seconds, so a 2.5s-per-read budget
   * would reset forever and hold the response headers for up to
   * `PEEK_MAX_CHUNKS × PEEK_SETTLE_MS` (~160s) — the exact stall this change
   * exists to avoid. Measured before the fix: a queue event followed by one
   * progress notice per second kept the headers held for 6.0s. The deadline is
   * therefore absolute and set once, so the total extra wait is one budget.
   */
  let settleDeadline: number | undefined
  try {
    while (buffered.length < PEEK_MAX_CHUNKS && bytes < PEEK_MAX_BYTES) {
      // The extra wait is granted only AFTER Trae acknowledged the request (the
      // deadline is undefined until then): a silent upstream is NOT granted the
      // budget on top of its own. Before the first event the peek waits with no
      // timeout at all — that is deliberate and unchanged, because an upstream
      // that has answered neither way has not yet answered; the caller's own
      // abort signal bounds that wait. What this line guarantees is narrower than
      // "fails fast": it does not ADD the settle budget to it.
      const next = await readWithin(reader, settleDeadline === undefined ? undefined : settleDeadline - Date.now())
      if (next.kind === 'timeout') {
        // The bytes are not lost: the pending read is handed to the replay stream.
        pending = next.pending
        break
      }
      const value = next.value
      if (value.done) { ended = true; break }
      buffered.push(value.value)
      bytes += value.value.byteLength
      let answered = false
      for (const event of sse.push(decoder.decode(value.value, { stream: true }))) {
        const decoded = decodeTraeEvent(event)
        const failure = traeFailureOf(decoded)
        if (failure !== undefined) {
          await reader.cancel().catch(() => {})
          return {
            ok: false,
            ...classifyTraeFailure(failure),
            message: describeTraeFailure(failure),
            ...isAgentV3IncompleteFailure(failure) ? { incomplete: true } : {},
          }
        }
        if (decoded.type === 'delta') {
          // Text is judged below, after every event in this chunk has been
          // folded in: the residue arrives as several deltas and only the
          // accumulated text says whether it is still markup.
          if (decoded.text !== '') text += decoded.text
          // A structured tool call IS an answer, text or no text. Releasing the
          // peek here is what the old rule did (`delta` meant answered) and it
          // must keep doing it: a tool-call-only delta carries no text, so
          // waiting for `done` would hold the response headers for nothing.
          if (normalizeToolCalls(decoded.toolCalls).length > 0) {
            sawToolCall = true
            answered = true
            continue
          }
          // A delta carrying REASONING is a thinking model at work: it produced
          // output, it is just not the answer yet. Holding the headers for the
          // whole thinking phase would be a real latency regression — measured
          // at >1s on a stream whose first visible token never came — and no
          // residue can hide here, because a residue is TEXT.
          if (decoded.reasoning !== undefined && decoded.reasoning !== '') {
            answered = true
            continue
          }
          // A delta that carries NO text is not an answer by itself: an empty
          // `response` frame is how the upstream opens a tool call. It must not
          // release the peek, or the residue's own frames would too.
          if (decoded.text !== '' && !couldBeDsmlResidue(text)) answered = true
          continue
        }
        // Anything Trae itself recognises as OUTPUT means it accepted the
        // request; stop peeking and stream from here. `diagnostic` (`metadata` /
        // `timing_cost`) is deliberately excluded: those arrive BEFORE the
        // answer and a refusal can still follow them, so treating them as
        // "answered" would let a refusal escape as a mid-stream error instead of
        // a real HTTP error.
        //
        // Issue #85: `queue` and `progress` are excluded for the SAME reason.
        // They say the request was ACCEPTED INTO A QUEUE, not that an answer is
        // coming — and Trae's 3004 shared-queue rate limit is emitted right
        // after them, so reading a queue event as "answered" ended the peek one
        // event too early and turned a rate limit into a mid-stream truncation.
        // The extra waiting this costs is bounded by PEEK_SETTLE_MS, and a
        // genuinely queued request is replayed verbatim from the buffer.
        if (decoded.type === 'usage') {
          // Usage says the upstream finished counting — but issue #118's stream
          // sends usage BEFORE `done`, and the residue is only complete at the
          // end, so this alone must not release the peek while the text is
          // still undecided. It does release it for an answer that already
          // diverged, which the `text` check above has handled.
          if (!couldBeDsmlResidue(text)) answered = true
        } else if (decoded.type === 'done') {
          sawFinish = true
          answered = true
        }
        // Any other RECOGNISED event (`queue`, `progress`, `diagnostic`) proves
        // Trae has begun answering, so from here the peek is on the budget: it
        // keeps waiting for output, but not for minutes. The deadline is stamped
        // ONCE — a queue keeps ticking, and a per-event budget would never expire.
        else if (decoded.type !== 'unknown' && settleDeadline === undefined) settleDeadline = Date.now() + PEEK_SETTLE_MS
      }
      if (answered) break
    }
  } catch (error) {
    reader.releaseLock()
    return { ok: false, status: 0, kind: 'transport', message: `transport error: ${describeFetchError(error)}` }
  }
  /**
   * The verdict, judged on everything the peek saw.
   *
   * `sawToolCall` disqualifies it outright: a turn that called a tool did work,
   * whatever text came with it. Usage does NOT disqualify it — issue #118's own
   * stream carried `token_usage` before `done`, so requiring its absence would
   * have missed the exact case this exists for. `sawFinish` IS required, because
   * a stream the peek simply stopped reading (chunk budget, settle timeout) has
   * an INCOMPLETE answer, and half a residue is not evidence of the defect — the
   * replay hands those bytes on untouched, as before.
   */
  const residueOnly = sawFinish && !sawToolCall && looksLikeDsmlResidue(text)
  return { ok: true, source: replayTraeSource(buffered, reader, ended, pending), residueOnly }
}

/**
 * Bridge an upstream answer, turning an early refusal into a real error result.
 *
 * The sibling {@link bridgeTraeSoloStream} stays synchronous and always answers
 * 200; it is the primitive, and this is the policy the bridge class uses.
 */
export async function bridgeTraeSoloStreamOrFail(
  response: Response,
  model: string,
  log?: (message: string, detail?: unknown) => void,
  sessionUsage?: TraeSessionUsageLookup,
): Promise<TraeChatResult> {
  const opened = await openTraeSource(response)
  if (!opened.ok) return opened
  // Issue #118: the bridge discards this answer and retries it silently. Do not
  // spend the billing lookup (up to two attempts / 1.5s) on a response that can
  // never be delivered, then pay for the retry again.
  return {
    ok: true,
    response: bridgeTraeSource(opened.source, model, log, opened.residueOnly === true ? undefined : sessionUsage),
    residueOnly: opened.residueOnly,
  }
}

/**
 * One resolved wire target: the `config_name` `llm_utils_chat` accepts, plus
 * the directory function that listed it. Trae's roster is split across several
 * SOLO-mode functions and a model is only callable through the one listing it
 * (glm-5.3 answers only under `solo_work_remote`), so the chat call replays it.
 */
export interface TraeWireTarget {
  configName: string
  function?: string
}

/** Resolves a display model id to its wire target (config_name + function). */
export type TraeWireResolver = (displayId: string) => TraeWireTarget | undefined

/**
 * The startup wire map for one region's merged directory.
 *
 * EVERY row is registered, not only the ones whose wire config_name differs
 * from the display id. The runtime catalog is filtered by `enabledModelIds`, so
 * a pool that targets a model the user never enabled for chat would otherwise
 * reach the bridge with no catalog row AND no mapping — and the request would
 * carry the raw id under the DEFAULT function, which answers `4001 config_name
 * rejected` (Doubao-Seed-Code is served only by `solo_agent_remote`;
 * `solo_work_lite` rejects it). The identity mapping is what keeps the
 * discovered function alive for those ids.
 *
 * First row wins a display name: two directory ids can share one (`Seed-Code`),
 * and overwriting would answer with the later row's config_name. Ids are
 * unique, so `byId` needs no such guard.
 */
export function wireTargetsOf(models: readonly { id: string; name: string; wireConfigName?: string; wireFunction?: string }[]): {
  byId: Map<string, TraeWireTarget>
  byName: Map<string, TraeWireTarget>
} {
  const byId = new Map<string, TraeWireTarget>()
  const byName = new Map<string, TraeWireTarget>()
  for (const model of models) {
    const target: TraeWireTarget = {
      configName: model.wireConfigName ?? model.id,
      ...model.wireFunction === undefined ? {} : { function: model.wireFunction },
    }
    byId.set(model.id, target)
    const nameKey = model.name.trim().toLowerCase()
    if (!byName.has(nameKey)) byName.set(nameKey, target)
  }
  return { byId, byName }
}

/**
 * Mirror historical `reasoning_content` onto `reasoning` when the latter is
 * absent (issue #137).
 *
 * The CN gateway forwards both spellings, but the model only recalls the
 * `reasoning` field in the live four-arm comparison documented by
 * dsh-connect-workbuddy#390. pi-ai's OpenAI serializer writes this vendor's
 * history thinking as `reasoning_content`; without the mirror, every prior
 * thinking block silently vanishes from the model's context after a tool call.
 *
 * Only an ABSENT `reasoning` field is filled. An existing value — including an
 * explicit empty string, null, or a non-string value — remains the caller's.
 */
function mirrorReasoningContentField(input: Record<string, unknown>): boolean {
  const messages = input['messages']
  if (!Array.isArray(messages)) return false
  let changed = false
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    if (message['role'] !== 'assistant') continue
    const reasoning = message['reasoning_content']
    if (typeof reasoning !== 'string' || reasoning === '') continue
    if (message['reasoning'] !== undefined) continue
    message['reasoning'] = reasoning
    changed = true
  }
  return changed
}

/**
 * How many tools the request declared, read off the body the bridge is about to
 * send. Returns 0 for a body that is not JSON, which is the safe answer: a retry
 * is only worth its tokens when the model had something to reach for.
 */
function requestToolCount(prepared: string): number {
  try {
    const input = JSON.parse(prepared) as Record<string, unknown>
    const tools = input['tools']
    return Array.isArray(tools) ? tools.length : 0
  } catch {
    return 0
  }
}

/** Native SOLO client wrapper used by the loopback OpenAI adapter. */
export class TraeSoloBridge implements TraeUpstreamClient {
  constructor(
    private readonly upstream: TraeUpstreamClient,
    private readonly catalog?: Pick<TraeCatalog, 'current'>,
    private readonly wireResolver?: TraeWireResolver,
    /**
     * Optional sink for the upstream's own diagnostics (`metadata` /
     * `timing_cost`). Issue #67: without it, `prompt_cache_pool_record: null`
     * was invisible, so "the upstream attached no cache pool" and "the plugin
     * lost the numbers" looked identical to a user reading a 0% cache rate.
     */
    private readonly log?: (message: string, detail?: unknown) => void,
    /**
     * Whether to backfill cache counters from the billing record after a SOLO
     * stream (issue #136). Opt-in because it can add up to two billing POSTs to turns
     * whose SSE cache counter is zero; read per turn so a settings write takes
     * effect without rebuilding the provider stack.
     */
    private readonly cacheUsageBackfill?: () => boolean,
  ) {}

  async chatStream(bodyJson: string, signal?: AbortSignal): Promise<TraeChatResult> {
    // The model id doubles as the SSE chunk label; one model = one id, so the
    // label is exactly what DSH requested. DSH may retain a reasoning selection
    // while switching models: strip that stale option unless this exact model
    // advertises the corresponding wire value.
    let model = 'glm-5.2'
    let prepared = bodyJson
    try {
      const input = JSON.parse(bodyJson) as Record<string, unknown>
      if (typeof input['model'] === 'string' && input['model'] !== '') model = input['model']
      // Resolve the display model id to the real llm_utils_chat config_name.
      // The Remote directory id may differ from the wire id (e.g. Seed-Code).
      // Prefer the persisted catalog's `wireConfigName` when present, then fall
      // back to the startup wire resolver keyed by display name/id; the resolver
      // never depends on a user-refreshed or re-saved directory.
      //
      // Case-blind, because the gateways are NOT: `deepseek-v4.1-flash` is the
      // Remote directory id while the gateway's `config_name` is
      // `DeepSeek-V4.1-Flash`, and sending the lowercase spelling answers
      // `4001 param is invalid`. A card saved before this was understood, or a
      // row whose casing drifted, therefore had no mapping at all and could
      // never be called.
      const entryKey = model.trim().toLowerCase()
      const entry = this.catalog?.current().find(item => item.id === model || item.id.trim().toLowerCase() === entryKey)
      // The catalog row carries both halves once discovery has run; the
      // resolver covers ids that came from elsewhere (startup wire map). A row
      // may carry ONLY the function — a restricted network whose
      // `get_detail_param` roster came back empty, plus the directory-group
      // fallback in mergeTraeModelSources — and that half alone must still
      // reach the request: without it the call goes out under the DEFAULT
      // function and every model a non-default function serves answers
      // `4001 config_name rejected`.
      //
      // The row's own id is only the DISPLAY id, and the gateway is
      // CASE-SENSITIVE about the `config_name` it accepts: the directory
      // spells `deepseek-v4.1-flash` while the wire publishes
      // `DeepSeek-V4.1-Flash` (issue #38 — the lowercase spelling answers
      // `4001 param is invalid`). So a row WITHOUT a `wireConfigName` must
      // NOT be treated as knowing its own wire spelling; the resolver is the
      // only source that does, and it is consulted below.
      const catalogConfigName = entry?.wireConfigName
      const fromCatalog = entry === undefined || (catalogConfigName === undefined && entry.wireFunction === undefined)
        ? undefined
        : { configName: catalogConfigName ?? entry.id, ...entry.wireFunction === undefined ? {} : { function: entry.wireFunction } }
      const fromResolver = this.wireResolver?.(model) ?? this.wireResolver?.(entry?.name ?? '')
      /**
       * The catalog row wins the config_name, but it may not know the function.
       *
       * A row persisted by an older build -- or one whose `wireFunction` the
       * settings schema dropped -- carries the name mapping only, and asking
       * without the function is a `4001 config_name rejected` for every model
       * that a non-default function serves (`Doubao-Seed-Code` lives on
       * `solo_agent_remote` alone). The resolver is built from the same
       * directory, so borrowing its function is safe exactly when both sources
       * agree on the wire config_name; a disagreement means the resolver found
       * a different row and its function would be wrong.
       *
       * The MIRROR case is equally load-bearing and is the reason the row's own
       * id is not accepted as its wire spelling: a row that carries only the
       * FUNCTION (`wireConfigName` absent) has no config_name of its own, and
       * its display id is the wrong-cased spelling of the wire name in exactly
       * the cases issue #38 is about. The resolver's config_name is then the
       * only correct one, so it must win for the NAME while the row keeps
       * winning for the FUNCTION.
       */
      const sameWireConfig = fromCatalog !== undefined && fromResolver !== undefined
        && fromCatalog.configName.toLowerCase() === fromResolver.configName.toLowerCase()
      /**
       * Whether the catalog row knows its own wire `config_name` (as opposed to
       * only carrying the display id plus a function). Only such a row may
       * decide the name on its own.
       */
      const catalogKnowsConfigName = catalogConfigName !== undefined
      const target = fromCatalog !== undefined && fromCatalog.function === undefined
        && sameWireConfig && fromResolver !== undefined
        ? {
            configName: fromCatalog.configName,
            ...fromResolver.function === undefined ? {} : { function: fromResolver.function },
          }
        // The row knows the function but not the name: the resolver's
        // config_name is authoritative (issue #38's casing), and the row's
        // function is authoritative (the directory group it was found under).
        : fromCatalog !== undefined && !catalogKnowsConfigName && fromResolver !== undefined
        ? {
            configName: fromResolver.configName,
            ...fromCatalog.function === undefined ? {} : { function: fromCatalog.function },
          }
        : fromCatalog ?? fromResolver
      /**
       * Last line of defence: the discovered row's own id.
       *
       * For models whose directory id IS the gateway `config_name` the merge
       * deliberately emits no `wireConfigName` (there is nothing to map), so a
       * requested id that differs only by case has neither mapping source —
       * and the row we just matched case-blindly is exactly the canonical
       * spelling. Sending it is what a correct mapping would have produced.
       *
       * Deliberately NOT derived from the row's `name`: the rosters spell most
       * ids in the opposite case of their display names (`glm-5.3` vs
       * `GLM-5.3`) and the gateway accepts the LOWERCASE id for those — a
       * name-derived rewrite answered `4001` for 4 of 5 probed models.
       */
      const wireModel = target?.configName ?? entry?.id ?? model
      const wireFunction = target?.function ?? entry?.wireFunction
      if (wireModel !== input['model']) {
        input['model'] = wireModel
      }
      // Stamp the directory function the model was discovered under, so the
      // upstream is asked through the function that actually lists it.
      if (wireFunction !== undefined && input['function'] !== wireFunction) {
        input['function'] = wireFunction
      }
      if (wireModel !== JSON.parse(bodyJson)['model'] || wireFunction !== undefined) {
        prepared = JSON.stringify(input)
      }
      if (typeof input['reasoning_effort'] === 'string') {
        const info = entry
        const efforts = info?.reasoningEfforts
        const requested = input['reasoning_effort']
        const mapped = efforts?.[requested as keyof typeof efforts]
        const allowed = efforts === undefined
          ? []
          : Object.values(efforts).filter((value): value is string => typeof value === 'string')
        if (typeof mapped === 'string') input['reasoning_effort'] = mapped
        else if (!allowed.includes(requested)) delete input['reasoning_effort']
        prepared = JSON.stringify(input)
      }
      // Issue #137: keep the model's own earlier thinking reachable after a
      // tool call. This runs after every rewrite above so no later pass can
      // strip the mirrored field.
      if (mirrorReasoningContentField(input)) prepared = JSON.stringify(input)
    } catch {
      return { ok: false, status: 400, kind: 'client', message: 'invalid JSON request' }
    }
    /**
     * The billing lookup is only wired when the user opted in AND the upstream
     * exposes it. `get_session_usage` is a CN-consumer endpoint; the upstream
     * method returns undefined elsewhere, so a disabled lookup makes no request.
     */
    const sessionUsageLookup = this.upstream.sessionUsage?.bind(this.upstream)
    const sessionUsage = this.cacheUsageBackfill?.() === true ? sessionUsageLookup : undefined
    const first = await this.upstream.chatStream(prepared, signal)
    if (!first.ok) return first
    const answered = await bridgeTraeSoloStreamOrFail(first.response, model, this.log, sessionUsage)
    if (!answered.ok) {
      if (answered.incomplete !== true || signal?.aborted === true) return answered
      // Issue #165: an empty agent-v3 turn is an upstream conclusion about that
      // one attempt, not a bad request. The peek caught it before a single byte
      // reached the client, so replay the SAME prepared body once. Re-running
      // model-id mapping could ask a different wire model on the retry.
      this.log?.('issue #165: agent-v3 returned an incomplete empty turn, retrying once', { model })
      const second = await this.upstream.chatStream(prepared, signal)
      if (!second.ok) return second
      return await bridgeTraeSoloStreamOrFail(second.response, model, this.log, sessionUsage)
    }
    if (answered.residueOnly !== true) return answered
    /**
     * Issue #118: the model answered with nothing but its own tool-call markup,
     * which reached the client as a visible message and ended the turn.
     *
     * Retry ONCE, silently, and only when a tool was actually on the table: with
     * no declared tool the model cannot have been reaching for one, so the
     * markup is a plain glitch and a second request would only cost tokens.
     * `prepared` is replayed rather than `bodyJson` — a second pass through the
     * model-id mapping could rewrite the wire name again, and the retry must ask
     * the exact question the first attempt asked.
     *
     * The first answer is DISCARDED, not forwarded: its bytes are the defect.
     * If the retry also comes back as residue, that answer is handed over
     * unchanged — two in a row is not a transient glitch, and inventing a
     * failure kind here would hand the account pool a failover it cannot fix.
     */
    if (signal?.aborted === true) return answered
    const tools = requestToolCount(prepared)
    if (tools === 0) return answered
    await answered.response.body?.cancel().catch(() => {})
    this.log?.('issue #118: upstream answered with DSML tool-call markup only, retrying the turn once', {
      model,
      tools,
    })
    const second = await this.upstream.chatStream(prepared, signal)
    if (!second.ok) return second
    return await bridgeTraeSoloStreamOrFail(second.response, model, this.log, sessionUsage)
  }
}
