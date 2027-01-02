import { randomUUID } from 'node:crypto'
import { createProvider } from '@earendil-works/pi-ai'
import type { Api, AuthContext, Context, CredentialStore, Message, Model, Provider, ProviderStreams, Tool } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { ReasoningEffortId, resolveRetryPolicy, type RetryPolicyConfig } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { FALLBACK_CONTEXT_WINDOW, servedContextWindow, traeInputModalities, traeModelDisplayName, type TraeCatalog, type TraeModelInfo } from './catalog.ts'
import { traeModelBadge, type TraeModelBadge } from './model-badge.ts'
import { piAiRuntimeInfo, type PiAiGeneration } from './pi-ai-runtime.ts'
import { defaultEffortFor } from './default-effort.ts'
import type { TraeShim } from './shim.ts'
import type { TraeRegion } from './region.ts'
import { beginTraeCreditRequest, peekTraeCredit, releaseTraeCredit, TRAE_CREDIT_HEADER, traeCreditRequestId, withTraeCreditContext } from './turn-credits.ts'

/** Provider route this bundle owns for the domestic (CN) gateway. */
export const TRAE_PROVIDER = 'trae'

/**
 * Provider route this bundle owns for the CN **enterprise (tenant)** gateway.
 *
 * A separate provider id, not a mode switch, because the two pools bill
 * differently: a tenant account (`tob_online`) is served by BOTH gateways with
 * the SAME credential, and only the enterprise one draws on the enterprise
 * pool. Exposing one id would force a per-call guess about who pays.
 *
 * It never falls back to the consumer pool: picking this provider is the user
 * saying "bill the tenant", so a refusal is reported as an error instead of
 * being silently re-run against the personal quota.
 */
export const TRAE_ENTERPRISE_PROVIDER = 'trae-enterprise'

/**
 * Provider route this bundle owns for the international (trae.ai) gateway.
 * Named `-global` to match the plugin family's convention (`workbuddy-global`);
 * the internal region bucket stays `ai`, which is the gateway/protocol name.
 */
export const TRAE_AI_PROVIDER = 'trae-global'

/** The provider ids one region publishes, in model-picker order. */
export const TRAE_PROVIDER_IDS: Readonly<Record<TraeRegion, readonly string[]>> = {
  cn: [TRAE_PROVIDER, TRAE_ENTERPRISE_PROVIDER],
  ai: [TRAE_AI_PROVIDER],
}

/** Each region's default (first) provider id. */
export const TRAE_PROVIDERS: Readonly<Record<TraeRegion, string>> = {
  cn: TRAE_PROVIDER,
  ai: TRAE_AI_PROVIDER,
}

/**
 * Which chat pool a provider bills against.
 *
 * `trae` and `trae-global` keep the behaviour they always had (the consumer
 * SOLO pool); `trae-enterprise` is the only id that reaches the tenant gateway.
 */
export type TraeProviderRoute = 'solo' | 'enterprise'

export const TRAE_PROVIDER_ROUTES: Readonly<Record<string, TraeProviderRoute>> = {
  [TRAE_PROVIDER]: 'solo',
  [TRAE_ENTERPRISE_PROVIDER]: 'enterprise',
  [TRAE_AI_PROVIDER]: 'solo',
}

/** Chat pool a provider id bills against; `undefined` for an unknown id. */
export function routeOfTraeProvider(provider: string): TraeProviderRoute | undefined {
  return TRAE_PROVIDER_ROUTES[provider]
}

/** Human-readable provider names, shown in the DSH model picker. */
export const TRAE_PROVIDER_DISPLAY_NAMES: Readonly<Record<TraeRegion, string>> = {
  cn: 'Trae',
  ai: 'Trae Global',
}

/** Display name per provider id (the region table above only names the default). */
export const TRAE_PROVIDER_ID_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  [TRAE_PROVIDER]: 'Trae',
  [TRAE_ENTERPRISE_PROVIDER]: 'Trae 企业版',
  [TRAE_AI_PROVIDER]: 'Trae Global',
}

/** Display name of a provider id. */
export function displayNameOfTraeProvider(provider: string): string {
  return TRAE_PROVIDER_ID_DISPLAY_NAMES[provider] ?? provider
}

/** Region a provider route id belongs to. */
export function regionOfTraeProvider(provider: string): TraeRegion | undefined {
  for (const [region, ids] of Object.entries(TRAE_PROVIDER_IDS) as [TraeRegion, readonly string[]][]) {
    if (ids.includes(provider)) return region
  }
  return undefined
}

export const TRAE_STREAM_IDLE_TIMEOUT_MS = 300_000

const INERT_AUTH: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: {
    async read() { return undefined },
    async list() { return [] },
    async modify() { throw new Error('dsh-connect-trae has no pi-ai credential lifecycle') },
    async delete() {},
  },
  authContext: {
    async env() { return undefined },
    async fileExists() { return false },
  },
}

/**
 * The image-request policy this hand-built profile hands to `dsh-llm-pi-ai`.
 *
 * WHY THIS OBJECT IS SPELLED OUT. DSH's own config resolution (`resolveProfiles`
 * in `dsh-llm-pi-ai`) defaults every route-level image bound. This plugin never
 * runs that path: it builds `ResolvedPiAiProviderProfile` by hand from a live
 * Trae catalog, so every field the host expects has to be named here or the
 * bound silently does not apply.
 *
 * `maxRequestImages` / `imageOffloadCountQuantum` joined that contract in DSH
 * 0.2.2-rc.1 (the required fields on `ResolvedPiAiProviderProfile`). The count
 * bound is what turns a request carrying more images than a route accepts into
 * the host's `IMAGE_OFFLOAD_REQUIRED` flow instead of an upstream rejection, and
 * the quantum is how many of the oldest occurrences that flow offloads at once.
 * Without them the host treats the route as count-unbounded — the pre-0.2.2
 * behaviour, which is why 4.8.0 kept working — but the type contract no longer
 * compiles, so they are declared here with the host's own defaults (50 / 10).
 *
 * `imageOffloadCountQuantum` must be a positive integer no greater than
 * `maxRequestImages`; 10 ≤ 50 keeps the host's default ratio.
 *
 * THE PER-IMAGE CAP HAS TWO SPELLINGS, AND BOTH MUST BE STATED (issue #96).
 * Up to 0.2.2 the RESOLVED profile carried `requestImageMaxBytes`; from 0.2.3
 * the host renamed that field to `maxImageBytes` on the resolved profile
 * (`resolveProfiles` maps the CONFIG spelling `requestImageMaxBytes` onto the
 * RESOLVED spelling `maxImageBytes`). This route hand-builds its resolved
 * profile — it never goes through `resolveProfiles()` — so neither the rename
 * nor its default happens for it. Stating both is what keeps the 1 MiB cap on
 * both host lines: 0.2.2 reads `requestImageMaxBytes`, 0.2.3 reads
 * `maxImageBytes`, and each ignores the key it does not know.
 *
 * `requestImageBudgetCount` is REQUIRED from 0.2.3, where
 * `resolveImageRequestBudget()` divides the aggregate byte budget by it:
 *
 *   allocated = floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3
 *   cap       = min(allocated, maxImageBytes ?? catalogBytes ?? 1 MiB)
 *
 * Omitting it divided by `undefined` → `NaN`, and `NaN < 1` is false, so the
 * host's own `INVALID_CONFIG` guard did NOT fire: the NaN travelled into the
 * attachment layer and came back as `INVALID_ATTACHMENT_REF` ("Image request
 * maxImageBytes must be a positive integer"). 0.2.2 never called that function,
 * so the missing field was inert there — which is why this only broke on 0.2.3.
 *
 * THE DIVISOR IS NOT A TASTE SETTING EITHER. The resolved cap is
 * `min(share, explicit cap)`, so a divisor whose equal share drops below 1 MiB
 * silently replaces the pinned cap with a smaller number nobody chose. Each
 * route therefore gets the LARGEST divisor whose share still clears 1 MiB:
 *
 *   consumer 20 MiB: 14 → 1_123_473   (15 → 1_048_575, ONE BYTE short)
 *   enterprise 8 MiB: 5 → 1_258_290   ( 6 → 1_048_575, ONE BYTE short)
 *
 * The host's own default of 20 would yield 786_432 and 314_571 — the second is
 * a 3.3x narrowing of the enterprise per-image cap, from a field nobody would
 * look at. A smaller divisor is merely wasteful (it inflates a share the
 * explicit cap clamps immediately), so the value is pinned per route rather
 * than shared, and the numbers are asserted in tests/adapter-image-budget-023.
 *
 * The BYTE bound is the one field here that is not a host contract: it has to
 * match the gateway at the other end, and the gateways disagree (issue #81).
 * See {@link ENTERPRISE_MAX_REQUEST_IMAGE_BYTES}.
 */
const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20_971_520,
  requestImagePixelBudget: 4_194_304,
  // 0.2.2 and earlier: the resolved profile's per-image cap.
  requestImageMaxBytes: 1_048_576,
  // 0.2.3 and later: the same cap, under its new resolved-profile name.
  maxImageBytes: 1_048_576,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
  // 0.2.3 and later: required divisor of the aggregate byte budget. Largest
  // value keeping the equal share above 1 MiB on a 20 MiB route.
  requestImageBudgetCount: 14,
} as const

/**
 * `requestImageBudgetCount` for the enterprise route.
 *
 * Separate from {@link REQUEST_IMAGE_BUDGETS} because the divisor depends on
 * the route's own `maxRequestImageBytes`: that route carries 8 MiB, so the
 * largest divisor keeping its share above 1 MiB is 5, not 14. Reusing 14 there
 * would leave 449_388 bytes of share and silently cut the per-image cap to 43%
 * of the value the same object declares.
 */
const ENTERPRISE_REQUEST_IMAGE_BUDGET_COUNT = 5

/**
 * Request-image byte bound for the enterprise route, in bytes (8 MiB).
 *
 * WHY THE HOST DEFAULT IS WRONG HERE. `maxRequestImageBytes` is not a taste
 * setting — DSH compares it against the base64 aggregate of every image a
 * request re-inlines, and raising `IMAGE_OFFLOAD_REQUIRED` is how the oldest
 * images get replaced by placeholders and the request retried. That only works
 * if the bound is BELOW what the gateway accepts: a bound above it means the
 * host believes an unsendable request fits and sends it anyway.
 *
 * Measured 2026-11-09 with unauthenticated probes (openresty rejects on body
 * size before authentication, so no credentials or credits are involved):
 *
 *   console.enterprise.trae.cn, /api/agent/v3/create_agent_task AND
 *   /api/agent/v3/llm_utils_chat:
 *     10_485_758 bytes -> 401        10_485_762 bytes -> 413
 *     => the cap is exactly 10 MiB (10_485_760)
 *
 * The other two regions have no comparable cap: `trae-api-cn.mchost.guru`
 * answered 401 at 48 MiB and `coresg-normal.trae.ai` at 20 MiB, so they keep
 * the host default — lowering them would offload images those gateways accept.
 *
 * WHY 8 MiB AND NOT 10. The budget bounds the IMAGES; the request also carries
 * the system prompt, tool declarations and message text. 8 MiB leaves 2 MiB of
 * envelope. The failure this fixes: a real 15-image session reached 12.32 MB of
 * base64 image payload, under the old 20 MiB budget and over the 10 MiB cap,
 * and died at step 20 with `413 Request Entity Too Large`.
 *
 * THE 2 MiB ENVELOPE IS NOT ENOUGH FOR LONG SESSIONS (issue #116). This comment
 * used to claim the measured requests "did not come close to" 2 MiB because
 * tool declarations are only ~49 KB. That reasoning was wrong: tool
 * declarations are FIXED, while the envelope's real occupant — message text —
 * grows with the session. A reported 45-image session measured 8,220,408 B of
 * base64 images (164 KiB UNDER this budget, so `requiredImageOffload()` returned
 * 0 and offload never fired) plus ~2.13 MiB of text, for ~9.97 MiB against the
 * 10 MiB cap. Every round then re-sent the same oversized body: permanent 413.
 *
 * This is NOT fixable by lowering the number. Any fixed envelope loses to text
 * that grows without bound; lowering it only moves the cliff. The real defect
 * is that `maxRequestImageBytes` bounds a PART while the gateway bounds the
 * WHOLE body, and `/compact` cannot help because it replays the same prefix to
 * reuse the KV cache — its request is never smaller than the one that failed.
 * Reported upstream:
 * https://github.com/deepseek-ai/deepseek-harness/discussions/15155
 *
 * Do NOT read this constant as a safety guarantee for long sessions.
 */
const ENTERPRISE_MAX_REQUEST_IMAGE_BYTES = 8_388_608

/**
 * The 0.2.3-only image fields this profile must also carry (issue #96).
 *
 * WHY THIS EXISTS AT ALL. The plugin's `devDependencies` pin
 * `@deepseek-ai/dsh-llm-pi-ai@0.2.2-rc.5`, so `ResolvedPiAiProviderProfile` in
 * the typecheck environment has no `maxImageBytes` and no
 * `requestImageBudgetCount`. The peer range admits 0.2.3, where both are real
 * (one renamed, one required). Naming them through this interface keeps the
 * hand-built literal honest on both host lines without a version branch — and
 * without waiting for the devDependency bump to make the object typecheck.
 *
 * These are declared REQUIRED here even though 0.2.2 does not know them: this
 * interface describes what the object always carries, and the plugin always
 * states both. 0.2.2 simply ignores the keys it does not read. Naming them as
 * optional would make it possible to drop one again without a type error,
 * which is exactly how issue #96 shipped.
 */
interface PiAiImageBudgetFields023 {
  /** 0.2.3+: resolved-profile name for the per-image cap. */
  maxImageBytes: number
  /** 0.2.3+: required divisor of `maxRequestImageBytes`. */
  requestImageBudgetCount: number
}

/**
 * Image-request budgets for one route.
 *
 * The byte bound is region-specific; every other field is shared. Kept as a
 * function rather than two constants so the shared fields cannot drift apart.
 *
 * The enterprise arm overrides TWO fields, and they move together:
 * `maxRequestImageBytes` shrinks to 8 MiB for issue #81, and
 * `requestImageBudgetCount` shrinks with it so the equal share stays above the
 * 1 MiB per-image cap. Overriding only the first would leave the divisor sized
 * for a 20 MiB route and let the share — not the cap — decide the limit.
 *
 * The return type is the profile's own field types rather than
 * `typeof REQUEST_IMAGE_BUDGETS`: that constant is `as const`, so its
 * `maxRequestImageBytes` is the LITERAL `20_971_520` and the enterprise arm
 * would not typecheck against it.
 * @param providerId - the route whose gateway will receive the request.
 */
function requestImageBudgets(
  providerId: string,
): Pick<
  ResolvedPiAiProviderProfile,
  'maxRequestImageBytes' | 'requestImagePixelBudget' | 'maxRequestImages' | 'imageOffloadCountQuantum'
> & PiAiImageBudgetFields023 {
  return providerId === TRAE_ENTERPRISE_PROVIDER
    ? {
        ...REQUEST_IMAGE_BUDGETS,
        maxRequestImageBytes: ENTERPRISE_MAX_REQUEST_IMAGE_BYTES,
        requestImageBudgetCount: ENTERPRISE_REQUEST_IMAGE_BUDGET_COUNT,
      }
    : REQUEST_IMAGE_BUDGETS
}

function toPiModel(info: TraeModelInfo, baseUrl: string, providerId: string, withRate = true): Model<Api> {
  return {
    id: info.id,
    name: traeModelDisplayName(info, withRate),
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: traeInputModalities(info),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: info.reasoningEfforts !== undefined,
    ...(info.reasoningEfforts === undefined ? {} : {
      /**
       * Which DSH levels this model may be asked for, and under which wire name.
       *
       * Every level is read from the model's OWN advertised capability, never
       * hardcoded. `minimal / medium / max` used to be pinned to `null`, so a
       * level the upstream published could not be selected even after it was
       * parsed — the second of the three places issue #60 reported. `null`
       * still means "not offered", which is what a model that does not
       * advertise the level reports: nothing here fabricates a level.
       *
       * `off` stays `null` deliberately: Trae's wire has no "no reasoning"
       * spelling, so an explicit off is not something this provider can send.
       */
      thinkingLevelMap: {
        off: null,
        minimal: info.reasoningEfforts.minimal ?? null,
        low: info.reasoningEfforts.low ?? null,
        medium: info.reasoningEfforts.medium ?? null,
        high: info.reasoningEfforts.high ?? null,
        xhigh: info.reasoningEfforts.xhigh ?? null,
        max: info.reasoningEfforts.max ?? null,
      },
    }),
    // Always present: the hand-built provider below has no defaulting step, so
    // an omitted key reaches DSH as `context.contextWindow === undefined` and
    // fails the whole route (see FALLBACK_CONTEXT_WINDOW).
    contextWindow: servedContextWindow(info),
    ...(info.maxTokens === undefined ? {} : { maxTokens: info.maxTokens }),
    compat: { supportsReasoningEffort: info.reasoningEfforts !== undefined },
  } as unknown as Model<Api>
}

/**
 * One `role: 'system'` entry as it appears in a NORMALIZED transcript (pi-ai
 * 0.86+). The legacy `Message` union has no system variant at all — that
 * absence is the whole defect (issue #27) — so the shape is declared here and
 * read structurally rather than through the library's types.
 */
interface TranscriptSystemMessage {
  role: 'system'
  content?: unknown
  sections?: unknown
  toolsAdded?: unknown
  toolsRemoved?: unknown
}

function isSystemMessage(message: unknown): message is TranscriptSystemMessage {
  return typeof message === 'object'
    && message !== null
    && (message as { role?: unknown }).role === 'system'
}

/**
 * The text of one system message: its `content` (a string, as
 * `normalizeContext` writes, or text blocks, which a provider may send back)
 * followed by its named `sections` — exactly the join pi-ai's own
 * `getSystemMessageText` performs.
 *
 * `sections` is not decoration: it is the modern transcript's second carrier of
 * prompt text ("named, ordered prompt sections rendered verbatim after
 * content"). Folding `content` alone would silently drop a prompt that arrives
 * section-shaped, which is the same asymmetric-loss failure this adapter exists
 * to prevent.
 */
function systemTextOf(message: TranscriptSystemMessage): string {
  const parts = [contentTextOf(message.content)]
  const sections = message.sections
  if (typeof sections === 'object' && sections !== null && !Array.isArray(sections)) {
    for (const text of Object.values(sections)) {
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.filter(part => part.length > 0).join('\n\n')
}

function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const candidate = block as { type?: unknown, text?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') texts.push(candidate.text)
  }
  return texts.join('\n\n')
}

/**
 * Replay one transcript system message's tool deltas into `state`, the same
 * merge pi-ai's own `getCurrentTools` performs: removals first, then additions,
 * keyed by name so a mid-conversation redeclaration replaces the original.
 */
function replayToolState(message: TranscriptSystemMessage, state: Map<string, Tool>): void {
  const removed = message.toolsRemoved
  if (Array.isArray(removed)) {
    for (const tool of removed) {
      const name = (tool as { name?: unknown } | null)?.name
      if (typeof name === 'string') state.delete(name)
    }
  }
  const added = message.toolsAdded
  if (Array.isArray(added)) {
    for (const tool of added) {
      const name = (tool as { name?: unknown } | null)?.name
      if (typeof name === 'string') state.set(name, tool as Tool)
    }
  }
}

/**
 * Fold a NORMALIZED transcript back into the `{ systemPrompt, tools, messages }`
 * shape a LEGACY (≤0.85) api consumes — issue #27's crash and its two silent
 * siblings.
 *
 * WHY (issue #27). 0.86+ normalizes at every public entry point, and DSH's host
 * calls `Models.streamSimple()`, so on a modern host the context arriving here
 * ALWAYS carries its prompt and its tool declarations on a leading system
 * message — the top-level fields are gone. A legacy api has no branch for that
 * message: `estimateMessageTokens` iterates the string `content` character by
 * character and reads `.name` off a character, throwing
 * `Cannot read properties of undefined (reading 'length')` before the request
 * is even built. That is what surfaced as `PI_AI_ERROR` with all-zero usage.
 *
 * The fold must carry MORE than the prompt. `toolsAdded` is the ONLY remaining
 * carrier of the tool declarations once `normalizeContext` has run, and a
 * legacy api reads tools exclusively from `context.tools` — so lifting the text
 * alone would trade a loud crash for a silent one: a model that can never emit
 * a `toolCall` because the request declared no tools.
 *
 * Shape-guarded, not version-guarded: it asks "is there a system message inside
 * `messages`?" rather than "which pi-ai is loaded?". A version test would be
 * wrong the moment either side moves, and this predicate is an identity for the
 * legacy shape, so the ordinary path stays byte-for-byte untouched. WHICH
 * branch runs at all IS generation-gated — see {@link withContextAdaptation}.
 *
 * Returns the SAME object when there is nothing to fold, so a legacy host
 * (which never normalizes) pays one `Array.some` and nothing else.
 */
export function adaptLegacyPiAiContext(context: Context): Context {
  if (context === null || typeof context !== 'object') return context
  const messages = Array.isArray(context.messages) ? context.messages : undefined
  if (messages === undefined) return context
  if (!messages.some(isSystemMessage)) return context

  const systemTexts: string[] = []
  const rest: Message[] = []
  const toolState = new Map<string, Tool>()
  for (const message of messages) {
    if (!isSystemMessage(message)) {
      rest.push(message)
      continue
    }
    const text = systemTextOf(message)
    if (text !== '') systemTexts.push(text)
    replayToolState(message, toolState)
  }

  // A top-level prompt the caller already set wins its place at the head; the
  // folded texts follow, so a mixed context loses nothing and keeps its order.
  const texts = [
    ...(context.systemPrompt === undefined || context.systemPrompt === '' ? [] : [context.systemPrompt]),
    ...systemTexts,
  ]
  const systemPrompt = texts.length > 0 ? texts.join('\n\n') : undefined

  // Only a context with NO top-level tools gets the promoted set: when the
  // caller supplied one, it is authoritative for their shape.
  const promoted = Array.isArray(context.tools)
    ? undefined
    : [...toolState.values()]

  // The system messages are dropped from `messages` even when no text could be
  // extracted — leaving one there is exactly what crashes the legacy estimator,
  // and an entry with no text has nothing to lose. `systemPrompt` stays ABSENT
  // rather than `''` so no empty system turn is emitted on the wire.
  return {
    ...context,
    ...systemPrompt === undefined ? {} : { systemPrompt },
    ...promoted === undefined || promoted.length === 0 ? {} : { tools: promoted },
    messages: rest,
  }
}

/**
 * Lift the legacy `{ systemPrompt, tools, messages }` shape into the normalized
 * transcript a MODERN (0.86+) api consumes — the reverse mismatch, and just as
 * silent.
 *
 * WHY. DSH spans both generations (`dsh-llm-pi-ai` ≤0.2.0-rc.1 pins `^0.85.1`,
 * while the 0.2.1-rc.1 desktop host pins `^1.1.0` and still emits the legacy
 * envelope from its own `piContext()`)
 * while this plugin may resolve a newer copy than its host. A LEGACY host never
 * normalizes, so it hands the api the legacy shape; a modern api reads the
 * prompt from a leading system message and the tools from its `toolsAdded`, and
 * never looks at the top-level fields — so both are dropped without a sound.
 * Verified against the published tarballs: the request that reaches the wire
 * carries no system turn and `tools: []`. This is exactly the shape that
 * `dsh-llm-pi-ai@0.2.1-rc.1` + `pi-ai@1.1.0` would hit unaided, which is why
 * the wire-level matrix in `tests/pi-ai-context.spec.ts` pins both directions.
 *
 * Identity for anything already in transcript shape, and for a context with
 * neither a prompt nor tools (pi-ai's own `createInitialSystemMessage` returns
 * `undefined` there, keeping an empty transcript empty).
 */
export function adaptModernPiAiContext(context: Context): Context {
  if (context === null || typeof context !== 'object') return context
  const messages = Array.isArray(context.messages) ? context.messages : undefined
  if (messages === undefined) return context
  const prompt = context.systemPrompt
  const tools = Array.isArray(context.tools) && context.tools.length > 0 ? context.tools : undefined
  const hasPrompt = typeof prompt === 'string' && prompt.length > 0
  if (!hasPrompt && tools === undefined) return context

  const head: TranscriptSystemMessage = {
    role: 'system',
    content: prompt ?? '',
    ...tools === undefined ? {} : { toolsAdded: tools },
  }

  // `systemPrompt` is dropped: a modern api never reads it, and leaving it set
  // is what makes a later fold-up decide the context is already legacy-shaped.
  //
  // Prepend unconditionally, exactly as pi-ai's own `normalizeContext` does —
  // including for a MIXED context that already carries a system message, where
  // that reference implementation also prepends rather than replacing. Its
  // providers then collapse the two (`collapseSystemMessages`, joined with a
  // blank line) or keep both when the model accepts mid-conversation system
  // turns, so nothing is lost either way. Skipping the prepend when a system
  // message is already present would be the divergent choice: the top-level
  // prompt and its tools would be silently discarded. This function exists to
  // reconstruct what `normalizeContext` would have produced on a host that does
  // not call it, so it must not invent different semantics.
  const { systemPrompt: _lifted, tools: _liftedTools, ...rest } = context
  return { ...rest, messages: [head as unknown as Message, ...messages] }
}

/**
 * Wrap one pi-ai API module so BOTH stream entry points receive a context its
 * own generation can consume.
 *
 * The gate is the copy THIS plugin resolved (see {@link piAiRuntimeInfo}) —
 * what the host runs says nothing about it, because a nested copy on disk
 * shadows host injection and vice versa. The wrapping is cheap and lazy: only
 * `stream`/`streamSimple` are intercepted, the deferred-fetch entry points take
 * no context and are passed through untouched, and each adapter function is an
 * identity unless the context is actually the other generation's shape. So a
 * healthy install does one `Array.some` per request.
 *
 * THE CAST IS THE CONTRACT (pi-ai 1.1.0). From 1.1.0 `ProviderStreams` takes
 * `TranscriptContext`, a BRANDED type whose `unique symbol` member only
 * `normalizeContext()` can produce — so a `Context` is no longer assignable and
 * `tsc` reports `TS2345` at both call sites below. The brand cannot be acquired
 * honestly here, for two reasons that are both deliberate:
 *
 * 1. This wrapper sits BELOW the normalizer. `Models.stream()`/`streamSimple()`
 *    call `normalizeContext()` and hand a real transcript to the provider;
 *    `createProvider()` passes it straight through to `api.stream`. So on the
 *    modern path `adapt()` is an identity and the value already IS a branded
 *    transcript at runtime — the type just cannot see it across that boundary.
 * 2. The legacy path REQUIRES an unbranded shape. pi-ai ≤0.85 has no
 *    `normalizeContext` and no transcript type at all, so its api expects
 *    exactly the `{ systemPrompt, tools, messages }` object `adapt()` returns.
 *
 * So the value handed to `api` is "a context of the generation that api
 * speaks", which no single edition's declared type names. Casting at this one
 * boundary is what makes both generations expressible; deriving the type from
 * the resolved copy instead would make the wrapper uncompilable against the
 * other generation, which is the whole point of having it.
 */
export function withContextAdaptation(api: ProviderStreams, generation: PiAiGeneration): ProviderStreams {
  const adapt = generation === 'modern' ? adaptModernPiAiContext : adaptLegacyPiAiContext
  // See the docstring: the adapted value matches what `api` consumes at
  // runtime, but pi-ai 1.1.0's branded `TranscriptContext` cannot express the
  // legacy shape and the legacy edition cannot express the branded one.
  const forApi = (context: Parameters<typeof adapt>[0]): Parameters<ProviderStreams['stream']>[1] =>
    adapt(context) as Parameters<ProviderStreams['stream']>[1]
  return {
    ...api,
    stream: (model, context, options) => api.stream(model, forApi(context), options),
    streamSimple: (model, context, options) => api.streamSimple(model, forApi(context), options),
  }
}

/**
 * Put the current call's correlation id on the request pi-ai is about to send.
 *
 * WHY THE HEADER IS SAFE. pi-ai merges `model.headers` into the HTTP request it
 * sends (`openai-completions.js`, `createClient`), and the destination is this
 * plugin's own loopback shim — a header that never leaves the machine, and one
 * the shim reads and then ignores for forwarding purposes. It is also how the
 * sibling `dsh-connect-workbuddy` plugin correlates its per-turn charge.
 *
 * WHY THE ID COMES FROM ASYNC CONTEXT. The header is stamped HERE, but the id
 * is minted one layer up, where the chunk stream is wrapped (see
 * {@link DefaultEffortAdapter.stream}). `model` carries no field for it, so the
 * only way to reach this seam without a signature change is the async store the
 * wrapper runs its pulls inside.
 */
export function withCreditHeader(api: ProviderStreams): ProviderStreams {
  const stamped = (model: Model<Api>): Model<Api> => {
    const id = traeCreditRequestId()
    return id === undefined
      ? model
      : { ...model, headers: { ...model.headers, [TRAE_CREDIT_HEADER]: id } }
  }
  return {
    ...api,
    stream: (model, context, options) => api.stream(stamped(model), context, options),
    streamSimple: (model, context, options) => api.streamSimple(stamped(model), context, options),
  }
}

/**
 * Attach this call's charge to the usage chunk of the kernel's own stream.
 *
 * WHY THIS LAYER AND NOT pi-ai's. pi-ai's assistant usage never arrives intact:
 * `parseChunkUsage` rebuilds it field by field, and then `dsh-llm-pi-ai`'s
 * `mapUsage` rebuilds it AGAIN on the way to the kernel
 * (`node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js:1455`), which keeps
 * only the six token counters it names. A `traeCredits` key placed there is
 * dropped twice over. The kernel's `StreamChunk` usage is the last object before
 * the chat view's `node.usage`, and unknown keys survive on it — that is where
 * `dsh-connect-workbuddy` puts its per-turn charge, and the two plugins must
 * stay one presentation.
 *
 * WHY USAGE IS HELD BACK UNTIL `finish`. The shim records a charge while it
 * forwards bytes, and the terminal frame reaches it at roughly the same moment
 * as the kernel's own usage chunk. Yielding usage immediately would publish a
 * figure that is still `undefined` on a fast upstream; holding it one chunk
 * costs nothing (the host cannot act on usage before the stream ends anyway)
 * and makes the value deterministic. `done` also flushes it, so a stream that
 * ends without a `finish` chunk still reports what it saw.
 */
async function* captureTraeCredits(
  stream: () => AsyncIterable<StreamChunk>,
  id: string,
): AsyncGenerator<StreamChunk> {
  // Registered BEFORE the first pull so a charge the shim records on the very
  // first frame is not dropped for lack of a slot to land in.
  beginTraeCreditRequest(id)
  // Every pull runs inside the context, not just the construction: pi-ai builds
  // its HTTP request lazily, on the first `next()`, so an id stamped only at
  // construction time would be gone by the moment the header is read.
  const iterator = withTraeCreditContext(id, () => stream()[Symbol.asyncIterator]())
  let done = false
  let held: (StreamChunk & { type: 'usage' }) | undefined
  try {
    for (;;) {
      const result = await withTraeCreditContext(id, () => iterator.next())
      done = result.done === true
      if (done) {
        if (held !== undefined) yield withCredit(held, peekTraeCredit(id))
        return
      }
      const chunk = result.value
      if (chunk.type === 'usage') {
        held = chunk
        continue
      }
      if (chunk.type === 'finish') {
        if (held !== undefined) yield withCredit(held, peekTraeCredit(id))
        held = undefined
        yield chunk
        continue
      }
      yield chunk
    }
  } finally {
    releaseTraeCredit(id)
    // A consumer that stopped early leaves the upstream body open; closing it
    // also runs the same context, so an abort is attributed to this call.
    if (!done) await withTraeCreditContext(id, () => iterator.return?.())
  }
}

/**
 * The usage chunk with this call's charge added.
 *
 * `traeCredits` is an extra key on an object whose interface has no field for a
 * provider-specific charge — hence the cast, spelled once here. An ABSENT key
 * means "the upstream reported no charge", which the view shows differently
 * from a reported zero; that distinction is why `undefined` is not written as 0.
 */
function withCredit(chunk: StreamChunk & { type: 'usage' }, credits: number | undefined): StreamChunk {
  if (credits === undefined) return chunk
  return { ...chunk, usage: { ...chunk.usage, traeCredits: credits } } as StreamChunk
}

/**
 * The adapter, with the level each model runs at reported upward and the
 * selector badge this plugin advertises on its own rows.
 *
 * WHY THIS SUBCLASS EXISTS. The kernel asks the adapter for a model's reasoning
 * metadata and materialises `reasoning.defaultEffort` into every request that
 * names no level (`dsh-llm` `resolveCallWithInfo`), and DSH's model picker reads
 * the same field to say which level is current. This plugin knows the answer —
 * Trae publishes a per-model default and the user may override it — but the
 * hand-built provider cannot express a per-model default through pi-ai's `Model`
 * (its shape has one `reasoning: boolean` for the whole row). Reporting it here,
 * at the seam the kernel actually consults, is what makes the picker name a
 * level instead of `Default`. See `default-effort.ts` for the precedence.
 *
 * Both overrides are deliberately narrow: each rewrites ONE field of an object
 * the parent just built, and only where this plugin genuinely has something to
 * say that the parent cannot.
 */
class DefaultEffortAdapter extends PiAiAdapter {
  /**
   * The level one model should run at; `undefined` means it offers no reasoning.
   *
   * Read on every resolution rather than captured once, so a catalog refresh or
   * a settings change reaches the very next request without a restart.
   */
  private readonly defaultEffort: (model: string) => string | undefined

  /**
   * The badge for one advertised row id, judged at a caller-supplied clock;
   * `undefined` means "say nothing".
   *
   * Looked up per row rather than precomputed, for the same reason as
   * `defaultEffort`: `listModels()` is answered from the LIVE catalog, which a
   * refresh can replace between two reads.
   */
  private readonly badgeOf: (modelId: string, now: Date) => TraeModelBadge | undefined

  constructor(
    config: ConstructorParameters<typeof PiAiAdapter>[0],
    defaultEffort: (model: string) => string | undefined = () => undefined,
    badgeOf: (modelId: string, now: Date) => TraeModelBadge | undefined = () => undefined,
  ) {
    super(config)
    this.defaultEffort = defaultEffort
    this.badgeOf = badgeOf
  }

  /**
   * Attach the selector badge to the rows this provider advertises.
   *
   * WHY OVERRIDE `listModels` SPECIFICALLY: `badge` travels the CATALOG path
   * only. `normalizeModelInfo` (exact-route resolution) does not copy it, and no
   * request or Session event carries it — the host's `LlmRuntime.listModels`
   * is the one place it is read off an adapter and forwarded. `PiAiAdapter`'s
   * own implementation never emits one, so a subclass has to add it here.
   *
   * WHY THE CONDITIONAL SPREAD, AND NOT `{ ...model, badge }`: hosts before
   * 0.2.2 have no `badge` on `LlmModelInfo` at all, and a literal `badge` key
   * would be rejected there as an unknown property — this file has to compile
   * against BOTH host lines. Spreading a variable dodges that check, and the
   * old registry silently drops the key, so a row degrades to exactly the name
   * it had before. `undefined` must therefore express "no badge"; a `null`
   * would throw inside the registry's `badge.text` and take the whole provider
   * out of the catalog (see `model-badge.ts`).
   *
   * ONE CLOCK FOR THE WHOLE CATALOG. `now` is fixed before the map, not inside
   * it: a promotion window can end between two rows, and two models of one
   * directory disagreeing about whether the same offer is running is a bug the
   * user sees as one row decorated and its neighbour not.
   */
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await super.listModels(provider)
    const now = new Date()
    return models.map((model) => {
      const badge = this.badgeOf(model.id, now)
      return { ...model, ...(badge === undefined ? {} : { badge }) }
    })
  }

  override resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return super.resolveModel(provider, model, signal).then(info => this.advertiseDefaultEffort(info))
  }

  override prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return super.prepareCall(provider, model, signal).then(call => ({
      ...call,
      model: this.advertiseDefaultEffort(call.model),
      // The prepared call's own `stream` re-reads the adapter generation it was
      // captured with, so the credit wrapper has to go HERE as well as on the
      // class method below — otherwise a prepared dispatch would bypass it.
      stream: (options: GenerateOptions) => this.withCredits(call.stream(options)),
    }))
  }

  /**
   * Wrap the kernel's chunk stream so it reports what the call cost.
   *
   * WHY BOTH `stream` AND `prepareCall`. The kernel can dispatch a request two
   * ways — through a prepared call (`prepareCall(...).stream(...)`) or directly
   * (`runtime.stream(...)` → `adapter.stream(...)`). Skipping either one would
   * make the figure appear or vanish depending on which path the host happened
   * to take for that turn, which is worse than not showing it at all.
   */
  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.withCredits(super.stream(options))
  }

  /** One call, one correlation id, minted here so the shim and the header agree. */
  private withCredits(stream: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    return captureTraeCredits(() => stream, randomUUID())
  }

  /**
   * Write the level into the model metadata.
   *
   * It must NEVER contradict the tier list: reporting a level the model does not
   * offer makes the kernel reject the request outright with
   * `INVALID_MODEL_REASONING` — far worse than the picker saying `Default`.
   */
  private advertiseDefaultEffort(info: LlmResolvedModelInfo): LlmResolvedModelInfo {
    if (info.reasoning === undefined) return info
    const effort = this.defaultEffort(info.id)
    if (effort === undefined) return info
    if (!info.reasoning.efforts.some(level => level.id === effort)) return info
    if (info.reasoning.defaultEffort === effort) return info
    return {
      ...info,
      reasoning: { ...info.reasoning, defaultEffort: ReasoningEffortId(effort) },
    }
  }
}

export interface TraeAdapterOptions {
  shim: TraeShim
  catalog: TraeCatalog
  /**
   * The user's saved per-model level choices, region-scoped (model id -> level).
   *
   * Read lazily on every resolution so a settings save is picked up without
   * rebuilding the adapter. Absent means "no overrides", which still leaves the
   * upstream's own default in force — the feature is useful with zero choices.
   */
  defaultEfforts?: () => Readonly<Record<string, string | undefined>>
  /** Provider route id this instance serves; defaults to the CN route. */
  provider?: string
  /** pi-ai provider name and profile display name; defaults to the CN name. */
  displayName?: string
  /**
   * Bearer secret this provider presents to the shim.
   *
   * A region can publish more than one provider (consumer + enterprise), and
   * the shim picks the billing pool from that bearer. Defaults to the shim's
   * first route, which keeps the single-provider case unchanged.
   */
  secret?: string
  resolveAttachments?: () => AttachmentStore | undefined
  /** Live stream idle timeout in milliseconds; defaults to 300000. */
  streamIdleTimeoutMs?: () => number
  /** Live provider-owned retry policy; undefined selects DSH's normal defaults. */
  retryPolicy?: () => RetryPolicyConfig | undefined
  /** Reports invalid live profile config; the last valid policy is retained. */
  onProfileError?: (error: unknown) => void
  /**
   * Override the resolved pi-ai generation (see {@link withContextAdaptation});
   * tests use it to exercise the combination this machine does not have
   * installed.
   */
  piAiGeneration?: PiAiGeneration
}

export interface TraeAdapter {
  adapter: PiAiAdapter
  invalidate(): void
}

export function createTraeAdapter(options: TraeAdapterOptions): TraeAdapter {
  const providerId = options.provider ?? TRAE_PROVIDER
  const providerName = options.displayName ?? 'Trae'
  // The generation gate: what THIS plugin resolves, not what the host runs.
  // Getting it from the host would be wrong in exactly the case that produced
  // issue #27 — a nested older copy shadows the host's newer one.
  const generation = options.piAiGeneration ?? piAiRuntimeInfo().generation
  /**
   * The enterprise provider shows no rate: the multiplier belongs to the
   * consumer pool, and this provider bills the tenant pool.
   */
  const showRate = options.provider !== TRAE_ENTERPRISE_PROVIDER
  const buildModels = (): Model<Api>[] => options.catalog.current()
    .map(info => toPiModel(info, `${options.shim.baseUrl()}/v1`, providerId, showRate))

  const base = createProvider({
    id: providerId,
    name: providerName,
    auth: {
      apiKey: {
        name: 'Trae loopback secret',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0
            ? undefined
            : { auth: { apiKey }, source: 'Trae loopback' }
        },
      },
    },
    models: buildModels(),
    // Outer wrapper, because it rewrites the MODEL (the header it stamps) and
    // reads the events of whatever the inner layers produce; the context
    // adaptation below it only rewrites the context. Order is otherwise free.
    api: withCreditHeader(withContextAdaptation(openAICompletionsApi(), generation)),
  })
  const provider: Provider = { ...base, getModels: () => buildModels() }
  let lastRetryPolicy: ReturnType<typeof resolveRetryPolicy> | undefined
  const buildProfile = (): ResolvedPiAiProviderProfile => {
    let retryPolicy: ReturnType<typeof resolveRetryPolicy>
    try {
      retryPolicy = resolveRetryPolicy(options.retryPolicy?.(), 'dsh-connect-trae retryPolicy')
      lastRetryPolicy = retryPolicy
    } catch (error) {
      options.onProfileError?.(error)
      retryPolicy = lastRetryPolicy ?? resolveRetryPolicy(undefined, 'dsh-connect-trae retryPolicy')
    }
    const configuredTimeout = options.streamIdleTimeoutMs?.() ?? TRAE_STREAM_IDLE_TIMEOUT_MS
    const streamIdleTimeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout >= 1_000 && configuredTimeout <= 1_800_000
      ? configuredTimeout
      : TRAE_STREAM_IDLE_TIMEOUT_MS
    return {
      provider: providerId,
      displayName: providerName,
      streamIdleTimeoutMs,
      retryPolicy,
      configuredMaxTokens: new Map(),
    // DSH 0.1.5 made `modelErrors` a required field on this profile: the
    // adapter now consults it per model before a request and fails the call
    // with `INVALID_CONFIG` when the id is present. This plugin builds its
    // provider by hand from a live Trae catalog, so the kernel's own
    // catalog-resolution step (which populates this map) never runs for it;
    // an empty map states the correct fact — every served model is
    // serviceable. `piProvider` also became optional in 0.1.5, which this
    // hand-built profile still satisfies by always supplying it.
    modelErrors: new Map(),
    // Last-resort context capacity for any model row this route serves without
    // its own `contextWindow`. DSH rejects a model whose resolved window is not
    // a positive integer, and that rejection fails the WHOLE provider route, so
    // one unsized row would take an entire region offline (docs/ISSUE8_DIAGNOSIS.md).
    //
    // This field is kept for the kernel paths that read it, but it is NOT what
    // protects the hand-built provider below: `createProvider({ models })` hands
    // `Models.getModel()` the raw rows, so nothing here is consulted on the
    // adapter's own resolution path. {@link toPiModel} therefore applies
    // {@link FALLBACK_CONTEXT_WINDOW} itself — that is the guarantee, this is
    // the belt.
    defaultContextWindow: FALLBACK_CONTEXT_WINDOW,
    ...requestImageBudgets(providerId),
      piProvider: provider,
    }
  }
  // Replacing (not mutating) the map is what `invalidate` uses to force the
  // adapter's next profiles read to rebuild its snapshot.
  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, buildProfile()]])
  /**
   * The level one model should run at, resolved from the LIVE catalog.
   *
   * The catalog, not the saved `lastCatalog`, because `catalog.current()` is
   * what the provider serves and what `toPiModel` sized the tier list from —
   * answering from a different source could name a level that row does not
   * offer, which the kernel rejects.
   */
  const resolveDefaultEffort = (model: string): string | undefined => {
    const info = options.catalog.current().find(entry => entry.id === model)
    if (info === undefined || info.reasoning === undefined) return undefined
    return defaultEffortFor(
      { id: info.id, supported: info.reasoning.supported, defaultEffort: info.reasoning.defaultEffort },
      options.defaultEfforts?.() ?? {},
    )
  }
  /**
   * The badge for one advertised row, resolved from the LIVE catalog.
   *
   * `catalog.current()` for the same reason `resolveDefaultEffort` reads it:
   * those are the rows this provider actually serves, so the badge describes the
   * promotion running RIGHT NOW rather than one saved earlier.
   *
   * ONE CLOCK PER CALL, NOT PER ROW. `listModels()` maps over every row, so
   * reading `Date.now()` per row would let a window boundary fall between two
   * rows of the same catalog — one model marked "闲时 5 折" and the next not, in
   * the same menu, from the same clock tick that never happened. `listModels`
   * fixes the instant once and passes it here.
   *
   * THE ENTERPRISE ROUTE IS NOT SPECIAL-CASED. The badge now describes a
   * promotion rather than a consumer-pool price, and `activity_discount` is a
   * property of the row's own config, so a tenant row that publishes one is
   * genuinely discounted for that tenant. The `showRate` suppression stays where
   * it belongs: the NAME still omits the multiplier there.
   */
  const resolveBadge = (model: string, now: Date): TraeModelBadge | undefined => {
    const info = options.catalog.current().find(entry => entry.id === model)
    return info === undefined ? undefined : traeModelBadge(info, now)
  }
  const adapter = new DefaultEffortAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => options.secret ?? options.shim.token(),
    ...options.resolveAttachments === undefined ? {} : { resolveAttachments: options.resolveAttachments },
  }, resolveDefaultEffort, resolveBadge)

  return {
    adapter,
    invalidate() {
      profiles = new Map([[providerId, buildProfile()]])
    },
  }
}
