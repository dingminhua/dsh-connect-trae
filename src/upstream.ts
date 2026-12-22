export type TraeUpstreamErrorKind =
  | 'authentication'
  | 'hard_credit'
  | 'soft_rate'
  | 'not_found'
  | 'server'
  | 'client'
  | 'unconfigured'

export type TraeChatResult =
  /**
   * `residueOnly` says the answer is nothing but DeepSeek's own tool-call
   * markup with no structured `tool_calls` — issue #118, a turn that looks like
   * a normal `stop` and is therefore wasted. Only the SOLO bridge can tell, and
   * only the bridge class acts on it (one transparent retry); the flag rides
   * along so that decision is made where the request body is still in hand.
   */
  | { ok: true; response: Response; residueOnly?: boolean }
  | { ok: false; status: number; kind: TraeUpstreamErrorKind; message: string }

/**
 * A failure Trae reported INSIDE an already-200 SSE body, once the answer has
 * started crossing the loopback boundary.
 *
 * Issue #85 is why this is a class rather than a plain `Error`. A refusal that
 * arrives before any output can still become a real HTTP status, but one that
 * arrives after the headers and the first bytes are gone cannot: the only
 * remaining channel is the stream itself. The shim therefore has to tell
 * "the upstream throttled this request" apart from "the socket died", and it
 * gets that from `kind`/`status` here — the message text alone would have made
 * it guess.
 *
 * `traeCode` is Trae's own numeric code (`3004` for the shared-queue rate
 * limit), kept separate from `kind` so a log line can name the upstream code
 * without the plugin's reading of it.
 */
export class TraeStreamFailure extends Error {
  override name = 'TraeStreamFailure'

  constructor(
    message: string,
    readonly kind: TraeUpstreamErrorKind,
    readonly status: number,
    readonly traeCode?: number,
  ) {
    super(message)
  }
}

export interface TraeUpstreamClient {
  /**
   * The two extra optional parameters let a transport see the original
   * request's function/model before the bridge rewrites them to wire names.
   * Implementations that do not need them (including the wrappers) ignore
   * them.
   */
  chatStream(
    bodyJson: string,
    signal?: AbortSignal,
    functionName?: string,
    requestedModel?: string,
  ): Promise<TraeChatResult>
  /**
   * Optional cache accounting for one completed request (issue #136).
   *
   * The SOLO `token_usage` event may carry `cache_read_input_tokens: 0` even
   * when the same request was billed with cached input; Trae's commercial
   * session-usage record is the authoritative source. A client that can read
   * it exposes this lookup; the bridge opts in through
   * `TraeSoloBridge`'s `cacheUsageBackfill` switch and always fails open.
   */
  sessionUsage?(sessionId: string, signal?: AbortSignal): Promise<TraeSessionUsage | undefined>
}

/** Billing-side cache accounting for one SOLO request (issue #136). */
export interface TraeSessionUsage {
  /** `extra_info.input_token`: must equal the SSE `prompt_tokens`. */
  inputTokens: number
  /** `extra_info.output_token`: must equal the SSE `completion_tokens`. */
  outputTokens: number
  /** `extra_info.cache_read_token`: the real cache-hit counter. */
  cacheReadTokens: number
  /** `extra_info.cache_write_token`, when the billing record carries it. */
  cacheWriteTokens?: number
}

/**
 * Safe first-stage upstream. Real Trae traffic stays disabled until one
 * edition-specific endpoint and wire codec are verified with fixtures.
 */
export class UnconfiguredTraeUpstreamClient implements TraeUpstreamClient {
  async chatStream(_bodyJson: string, _signal?: AbortSignal): Promise<TraeChatResult> {
    return {
      ok: false,
      status: 503,
      kind: 'unconfigured',
      message: 'Trae upstream protocol is not configured; complete offline protocol verification first',
    }
  }
}
