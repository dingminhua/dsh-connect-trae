/**
 * Exact per-turn Trae credit charge from the commercial billing record.
 *
 * WHY THIS EXISTS. Live capture on a CN consumer account (agent-v5
 * `/api/agent/v5/generate`) showed that upstream `token_usage` carries ONLY
 * token counters and cache/reasoning fields — no `credits`, `credit` or
 * `original_credits` — and no `fee_usage` event arrives on the stream either.
 * The official IDE gets the figure under each reply from
 * `POST /api/v1/commercial/get_session_usage` (its `getCnSessionUsage` method),
 * passing the turn's `session_id` (which agent-v5 delivers inside
 * `history.history.session_id`).
 *
 * TWO CHARGE FIELDS, DIFFERENT PRECISION. The billing record reports
 * `credits_float: 0.04` (rounded to two decimals, what the IDE displays) and
 * `usage_group_details[].credits_by_source: { trae: "0.03880" }` (exact). On the
 * live account the latter matched the sum of pack `consumedCredits` deltas
 * (`+0.038800`) to the last decimal, so we prefer the exact sum and fall back
 * to `credits_float` when no `credits_by_source` breakdown is present.
 *
 * FAIL-OPEN AND BOUNDED. A billing lookup must never break, stall, or invent a
 * charge for a turn: only a record whose `session_id` AND `input_token` /
 * `output_token` match this turn's SSE counters is accepted, retries are capped
 * by attempt count AND a wall-clock budget, and every error resolves to
 * `undefined`.
 */

export const SESSION_USAGE_CREDITS_PATH = '/api/v1/commercial/get_session_usage'

/** Default ceiling on how long `done`/`token_usage` may wait for billing. */
export const SESSION_CREDIT_SETTLEMENT_BUDGET_MS = 2_500
const SESSION_CREDIT_RETRY_DELAY_MS = 500
const SESSION_CREDIT_MAX_ATTEMPTS = 4

export interface SessionCreditSettlementOptions {
  fetchImpl: typeof fetch
  url: string
  headers: Record<string, string>
  sessionId: string
  inputTokens: number
  outputTokens: number
  signal?: AbortSignal | undefined
  budgetMs?: number
  retryDelayMs?: number
  /** Injected for deterministic tests. */
  sleepImpl?: ((ms: number) => Promise<void>) | undefined
  /** Injected for deterministic tests. */
  nowImpl?: (() => number) | undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Non-negative finite number from a JSON number or plain decimal string. */
function nonNegativeAmount(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  return undefined
}

function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Read this turn's exact credit charge out of a `get_session_usage` response.
 *
 * Returns `undefined` when the record is missing, belongs to a different
 * `session_id`, reports token counters that do not match this turn's SSE usage
 * (an unsettled or mismatched row), or carries no valid charge field.
 */
export function parseSessionUsageCredits(
  document: unknown,
  expectedSessionId: string,
  expectedInputTokens: number,
  expectedOutputTokens: number,
): number | undefined {
  const root = record(document)
  if (root === undefined || typeof expectedSessionId !== 'string' || expectedSessionId === '') return undefined
  if (root['code'] !== undefined && root['code'] !== 0) return undefined
  const body = record(root['data']) ?? root
  const session = record(body['user_usage_group_by_session'])
  if (session === undefined || session['session_id'] !== expectedSessionId) return undefined
  const extra = record(session['extra_info'])
  if (extra === undefined) return undefined
  const input = countOf(extra['input_token'])
  const output = countOf(extra['output_token'])
  if (input === undefined || output === undefined || input !== expectedInputTokens || output !== expectedOutputTokens) {
    return undefined
  }

  let exactSum = 0
  let sawExact = false
  const details = Array.isArray(session['usage_group_details']) ? session['usage_group_details'] : []
  for (const rawDetail of details) {
    const detail = record(rawDetail)
    const bySource = record(detail?.['credits_by_source'])
    if (bySource === undefined) continue
    for (const rawAmount of Object.values(bySource)) {
      const amount = nonNegativeAmount(rawAmount)
      if (amount === undefined) continue
      exactSum += amount
      sawExact = true
    }
  }
  if (sawExact) return Math.round(exactSum * 1e6) / 1e6
  return nonNegativeAmount(session['credits_float'])
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Resolve `promise` within `budgetMs`, or `undefined` without rejecting. */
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

/**
 * Query the billing record for one completed turn, retrying only while the
 * record is absent or not yet matching this turn's token counters, and always
 * resolving within `budgetMs`. Never throws.
 */
export async function settleSessionCredits(options: SessionCreditSettlementOptions): Promise<number | undefined> {
  const budgetMs = options.budgetMs ?? SESSION_CREDIT_SETTLEMENT_BUDGET_MS
  const retryDelayMs = options.retryDelayMs ?? SESSION_CREDIT_RETRY_DELAY_MS
  const sleepImpl = options.sleepImpl ?? sleep
  const now = options.nowImpl ?? ((): number => Date.now())
  if (options.sessionId === '' || budgetMs <= 0) return undefined
  const startedAt = now()
  const deadline = startedAt + budgetMs

  try {
    for (let attempt = 0; attempt < SESSION_CREDIT_MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        const waitMs = Math.min(retryDelayMs, Math.max(0, deadline - now()))
        if (waitMs <= 0) return undefined
        await sleepImpl(waitMs)
      }
      const remaining = deadline - now()
      if (remaining <= 0) return undefined
      if (options.signal?.aborted === true) return undefined

      const request = (async (): Promise<{ charge?: number, retryable: boolean }> => {
        try {
          const response = await options.fetchImpl(options.url, {
            method: 'POST',
            headers: options.headers,
            body: JSON.stringify({ session_id: options.sessionId }),
            ...options.signal === undefined ? {} : { signal: options.signal },
          })
          // A 4xx refusal (bad route, unauthorized, unsupported account) will
          // not turn into a billing record on a later retry within 2.5s.
          if (response.status >= 400 && response.status < 500) return { retryable: false }
          if (!response.ok) return { retryable: true }
          const document: unknown = await response.json()
          const charge = parseSessionUsageCredits(document, options.sessionId, options.inputTokens, options.outputTokens)
          return charge === undefined ? { retryable: true } : { charge, retryable: false }
        } catch {
          return { retryable: true }
        }
      })()

      const result = await withinDeadline(request, remaining)
      if (result?.charge !== undefined) return result.charge
      if (result?.retryable === false) return undefined
    }
    return undefined
  } catch {
    return undefined
  }
}
