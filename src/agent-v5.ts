/**
 * Trae CN agent-v5 chat transport (`POST /api/agent/v5/generate`).
 *
 * Why this exists: since 2026-12-26 Trae CN refuses third-party-shaped traffic
 * on both legacy v3 endpoints (`llm_utils_chat` and `create_agent_task`) with
 * HTTP 403 + `{"code":4011,"message":"access_rejected [U002]"}` — even with
 * `X-Helios`/`X-Medusa` and >=10 tools, which only worked briefly on 12-26.
 * The official Trae CN 3.4.44 IDE moved its main conversation to v5 with a
 * masticate AES-256-GCM sealed body, and the same account on the same token
 * answers v5 HTTP 200 in ~1.7s (verified on this repo's live account for
 * `deepseek-v4.1-flash` and `kimi-k3.2-flash`, including a tool call).
 *
 * Protocol attribution: wire shape, request template and the
 * ToolSearch / DeferExecuteTool loop adapted in TypeScript from
 * `@magpie-community/opencode-trae-auth` (`v5bridge.mjs`, MIT,
 * Copyright (c) 2026 magpie-community contributors), itself building on
 * `trae2api-hub`'s MIT-licensed agent-v3 crypto. License notices are preserved
 * in THIRD_PARTY_NOTICES.md.
 *
 * This transport yields the same named SSE events (`output`, `token_usage`,
 * `done`, `error`) as `agent-v3.ts` so `TraeSoloBridge` consumes it unchanged.
 *
 * @module dsh-connect-trae/agent-v5
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import type { TraeCredential } from './auth.ts'
import type { TraeIdentity } from './identity.ts'
import { identityHeaders } from './identity.ts'
import { buildTraeCnHeaders, traeEndpoint } from './protocol.ts'
import { REGION_GATEWAYS } from './region.ts'
import { regionOfCredential } from './region.ts'
import type { TraeChatResult, TraeUpstreamErrorKind } from './upstream.ts'
import { SESSION_USAGE_CREDITS_PATH, settleSessionCredits } from './session-credits.ts'
import { TRAE_AGENT_V5_TEMPLATE } from './agent-v5-template.ts'
import { normalizeTraeToolSchema } from './raw-chat.ts'
import { describeFetchError } from './fetch-error.ts'
import {
  AgentV3ImageError,
  currentTurnImages,
  uploadAgentV3Image,
  type TraeAgentV3Client,
} from './agent-v3.ts'

export const TRAE_AGENT_V5_PATH = '/api/agent/v5/generate'
export const TRAE_AGENT_V5_CLIENT = { version: '3.4.44', code: '20261222' } as const

const DEFAULT_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const STALL_MS = 120_000
const PROGRESS_EVENTS = new Set([
  'output_text_delta', 'reasoning_delta', 'tool_call_delta', 'request_completion', 'error', 'token_usage',
])
const MAX_DISCOVERY_ROUNDS = 10
const TOOL_DISCOVERY = new Set(['ToolSearch', 'DeferExecuteTool'])
const AGENT_V5_AVAILABLE_TOOL_SLOTS = 10
const HARD_FINISH_REASONS = new Set(['length', 'content_filter', 'network_error'])

/** Hidden legacy aliases v5 refuses to answer under their old name. */
const V5_MODEL_ALIAS: Readonly<Record<string, string>> = {
  Doubao_1_6: 'Doubao-Seed-Code',
  'doubao-for-auto': 'Doubao-Seed-Code',
}

interface SealedV5 {
  body: string
  pin: string
  requestedAt: string
}

function baseKey(): Buffer {
  const raw = process.env['TRAE_AGENT_V3_BASE_KEY'] ?? process.env['TRAE_BASE_KEY'] ?? DEFAULT_BASE_KEY_HEX
  if (!/^[a-f0-9]{64}$/i.test(raw.trim())) throw new Error('TRAE_AGENT_V3_BASE_KEY must be a 32-byte hex key')
  return Buffer.from(raw.trim(), 'hex')
}

export function sealAgentV5Body(plaintext: string): SealedV5 {
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const requestedAt = String(Math.floor(Date.now() / 1000))
  const key = baseKey()
  for (let i = 0; i < 8; i += 1) key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'ascii'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return {
    body: Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64'),
    pin: salt.toString('hex'),
    requestedAt,
  }
}

/** Test/debug counterpart of `sealAgentV5Body`. */
export function unsealAgentV5BodyForTest(body: string, pin: string, requestedAt: string): string {
  const key = baseKey()
  const salt = Buffer.from(pin, 'hex')
  for (let i = 0; i < 8 && i < salt.length; i += 1) key[i] = (key[i] ?? 0) ^ (salt[i] ?? 0)
  const bytes = Buffer.from(body, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(String(requestedAt), 'ascii'))
  decipher.setAuthTag(bytes.subarray(bytes.length - 16))
  return Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString('utf8')
}

export function buildAgentV5Headers(
  credential: TraeCredential,
  identity: TraeIdentity,
  sealed: SealedV5,
  url = traeEndpoint(REGION_GATEWAYS.cn.chat, TRAE_AGENT_V5_PATH),
): Record<string, string> {
  const trace = randomBytes(16).toString('hex')
  const span = randomBytes(8).toString('hex')
  const { version, code } = TRAE_AGENT_V5_CLIENT
  const device = identityHeaders(identity)
  return {
    'Authorization': `Cloud-IDE-JWT ${credential.accessToken}`,
    'x-ide-token': credential.accessToken,
    'x-uid': credential.userId,
    'x-app-id': '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8',
    ...device,
    'Content-Type': 'application/json',
    'Accept': '*/*',
    'User-Agent': 'TraeClient/TTNet',
    'app-version': version,
    'package-type': 'stable_cn',
    'x-app-version': version,
    'x-app-version-code': code,
    'x-ide-version': version,
    'x-ide-version-code': code,
    'x-ide-version-type': 'stable',
    'x-user-region': 'CN',
    'x-harness': '1',
    'x-bridge-transport': 'aha',
    'x-agent-host-type': '0',
    'x-lgw-req-sdk-type': '3',
    'x-trae-exec-review-capability': 'exec_review_v1',
    'x-custom-trace-id': trace,
    'traceparent': `00-${trace}-${span}-01`,
    'x-flow-traceparent': `04-${trace}-${span}-01`,
    'x-request-id': `req_${randomUUID()}`,
    'x-trae-request-id': `req_${randomBytes(12).toString('hex')}`,
    'x-lscbd-aid': '787976',
    'x-ss-dp': '787976',
    'x-lscbd-platform': 'windows',
    'x-ahanet-timeout': '86400',
    'referer': url,
    'x-request-pin': sealed.pin,
    'x-requested-at': sealed.requestedAt,
    'x-requested-at-ms': String(Date.now()),
  }
}

interface V5Tool {
  name: string
  description: string
  parameters: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function declaredToolsOf(payload: Record<string, unknown>): Map<string, V5Tool> {
  const out = new Map<string, V5Tool>()
  const choice = payload['tool_choice']
  if (choice === 'none') return out
  let only = ''
  if (typeof choice === 'string' && !['auto', 'required', 'any', ''].includes(choice)) only = choice
  else {
    const choiceRec = asRecord(choice)
    if (choiceRec !== undefined) {
      const fn = asRecord(choiceRec['function'])
      only = String(fn?.['name'] ?? choiceRec['name'] ?? '').trim()
    }
  }
  const tools = payload['tools']
  if (!Array.isArray(tools)) return out
  for (const raw of tools) {
    const record = asRecord(raw)
    if (record === undefined) continue
    const fn = asRecord(record['function']) ?? record
    const name = String(fn['name'] ?? '').trim()
    if (name === '' || out.has(name) || (only !== '' && name !== only)) continue
    const params = fn['parameters']
    let schema = params
    if (typeof schema === 'string') {
      try { schema = JSON.parse(schema) as unknown } catch { schema = { type: 'object', properties: {} } }
    }
    out.set(name, {
      name,
      description: String(fn['description'] ?? ''),
      parameters: JSON.stringify(normalizeTraeToolSchema(schema ?? { type: 'object', properties: {} })),
    })
  }
  return out
}

const normName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/** True for synthetic empty-slot names that only satisfy the upstream entry gate. */
function isSyntheticToolSlot(name: string): boolean {
  return /^__trae_client_tool_slot_\d+$/.test(normalizeV5DiscoveryName(name))
}

/**
 * Advertise only the two discovery tools, then pad empty slots to 10 — the
 * measured Trae CN entry-gate minimum (9 entries → 403 U002, 10 → 200).
 *
 * Client tools are NOT listed here: v5 lists them under
 * `allowed_deferred_tool_names` in its `metadata` event while
 * `allowed_tool_names` holds only ToolSearch/DeferExecuteTool (captured for
 * deepseek-v4.1-flash-1214). Listing a client tool as directly callable makes
 * the model emit a direct call the gateway silently drops, ending the turn
 * with finish_reason "tool_calls" and no tool_call_delta at all (issue #187).
 * Synthetic slot names are never executable and are dropped again on the
 * response side.
 */
function availableToolListForV5(): string[] {
  const names = [...TOOL_DISCOVERY]
  const length = Math.max(AGENT_V5_AVAILABLE_TOOL_SLOTS, names.length)
  return Array.from({ length }, (_, index) => names[index] ?? `__trae_client_tool_slot_${index}`)
}

/**
 * Tell the model how v5 exposes client tools. The upstream `metadata` allows
 * only ToolSearch/DeferExecuteTool as direct calls and lists client tools under
 * `allowed_deferred_tool_names`; without this rule the model announces a plan
 * in text and never calls a tool, and the turn ends as "tool_calls" with zero
 * tool_call_delta frames (issue #187, reproduced through the v5 path).
 */
function deferredToolRuleForV5(tools: Map<string, V5Tool>): string {
  const example = tools.keys().next().value ?? '<ToolName>'
  return [
    '',
    '[Tool use in this session]',
    'The tools of this session are loaded on demand: to use any tool you call ToolSearch first and then DeferExecuteTool, in exactly this form:',
    '1. ToolSearch({"tool_names":["<ToolName>"]})',
    '2. DeferExecuteTool({"toolName":"<ToolName>","params":{<arguments of the tool>}})',
    `Example: for the tool named ${example}, call ToolSearch({"tool_names":["${example}"]}) and then DeferExecuteTool({"toolName":"${example}","params":{...}}).`,
    'Every tool call goes through ToolSearch first and then DeferExecuteTool, even when the conversation above shows earlier tool calls in another form. Never write a tool call as plain text, and never end your turn with only a description of what you intend to do. If the task needs a tool, finish this turn with the DeferExecuteTool call.',
  ].join('\n')
}

/**
 * Strip MCP/client namespace variants from a model-emitted tool name. Some v5
 * responses prefix discovery tools or declared tools with `mcp__client__`,
 * `client_`, or `client.`; those are naming variants of declared tools, not
 * extra tools to execute.
 */
function normalizeV5DiscoveryName(raw: string): string {
  return String(raw ?? '').trim()
    .replace(/^mcp__.+?__/i, '')
    .replace(/^client[._]/i, '')
}

function v5ToolNameCandidates(raw: string): string[] {
  const key = String(raw ?? '').trim()
  const out: string[] = []
  const push = (value: string): void => {
    const item = String(value ?? '').trim()
    if (item !== '' && !out.includes(item)) out.push(item)
  }
  push(key)
  const withoutMcp = key.replace(/^mcp__.+?__/i, '')
  push(withoutMcp)
  push(withoutMcp.replace(/^client[._]/i, ''))
  push(key.replace(/^client[._]/i, ''))
  push(key.replace(/^functions[._]/i, ''))
  return out
}

/**
 * Resolve a v5 response tool name against the declared tool map. Accept exact
 * names and namespace/case/separator variants, but never apply substring
 * matching (which could turn an unknown `read_something` into `read`).
 */
function resolveV5Declared(tools: Map<string, V5Tool>, raw: string): V5Tool | undefined {
  const candidates = v5ToolNameCandidates(raw)
  for (const candidate of candidates) {
    const hit = resolveDeclared(tools, candidate)
    if (hit !== undefined) return hit
  }
  const normalized = new Set(candidates.map(candidate => normName(candidate)).filter(name => name.length >= 2))
  if (normalized.size === 0) return undefined
  const hits = [...tools.values()].filter(tool => normalized.has(normName(tool.name)))
  return hits.length === 1 ? hits[0] : undefined
}

function resolveDeclared(tools: Map<string, V5Tool>, raw: string, loose = false): V5Tool | undefined {
  const key = raw.trim()
  if (key === '') return undefined
  const hit = tools.get(key) ?? [...tools.values()].find(t => t.name.toLowerCase() === key.toLowerCase())
  if (hit !== undefined) return hit
  if (loose) {
    const n = normName(key)
    if (n.length >= 2) {
      const near = [...tools.values()].filter(t => {
        const xn = normName(t.name)
        return xn.includes(n) || n.includes(xn)
      })
      if (near.length === 1) return near[0]
    }
  }
  return undefined
}

function textOfContent(content: unknown, images: { count: number }, currentTurn: boolean): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content === undefined || content === null ? '' : String(content)
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') parts.push(item)
    else {
      const rec = asRecord(item)
      if (rec === undefined) continue
      const t = String(rec['type'] ?? '')
      if (t === 'text' || t === 'input_text' || t === 'output_text' || rec['text'] !== undefined) {
        const value = String(rec['text'] ?? rec['text_content'] ?? '')
        if (value !== '') parts.push(value)
      } else if (rec['image_url'] !== undefined || t === 'image' || t === 'image_url') {
        if (currentTurn) {
          images.count += 1
          parts.push(`[Image #${images.count}]`)
        } else {
          parts.push('[历史图片]')
        }
      }
    }
  }
  return parts.join('\n')
}

/** Rough token estimate matching v5's observed tokenizer (CJK ≈ 0.6, ASCII ≈ 0.2). */
function charCost(code: number): number {
  return (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xffef) ? 0.6 : 0.2
}

export function estimateV5Tokens(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i += 1) n += charCost(text.charCodeAt(i))
  return Math.ceil(n)
}

function tailWithinBudget(text: string, budget: number): string {
  let at = text.length
  for (let left = budget; at > 0; at -= 1) {
    left -= charCost(text.charCodeAt(at - 1))
    if (left < 0) break
  }
  // Never split a UTF-16 surrogate pair.
  const c = text.charCodeAt(at)
  return text.slice(c >= 0xdc00 && c <= 0xdfff ? at + 1 : at)
}

/** Default prompt token budget below v5's ~190k server-compaction cliff. */
export const V5_INPUT_TOKEN_BUDGET = 180_000

/**
 * Keep a flattened prompt under v5's compaction budget.
 *
 * `4026 no consumed history prefix available for compaction` happens when v5
 * decides a turn needs server-side compaction, but this bridge sends the whole
 * conversation as ONE user message with `history_id_list: []` — there is no
 * consumed server history prefix to compact, so the turn is refused. Measured
 * ceiling on deepseek-v4.1-flash: ~189.8k prompt tokens pass, ~193.2k fail.
 */
function fitPromptBudget(messages: readonly unknown[], prompt: string, budget: number): string {
  if (estimateV5Tokens(prompt) <= budget || messages.length <= 1) {
    return estimateV5Tokens(prompt) <= budget ? prompt : tailWithinBudget(prompt, budget)
  }
  const sys: unknown[] = []
  const rest: unknown[] = []
  for (const m of messages) {
    const role = String(asRecord(m)?.['role'] ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') sys.push(m)
    else rest.push(m)
  }
  const render = (list: readonly unknown[]): string => {
    const s = list === messages ? prompt : flattenForV5(list)
    return s
  }
  const cost = (m: unknown): number => estimateV5Tokens(render([m])) + 10
  const costs = rest.map(cost)
  let left = budget - sys.reduce<number>((n, m) => n + cost(m), 0) - 10
  let keepFirst = rest.length > 1 && costs[0]! <= left / 4
  if (keepFirst) left -= costs[0]!
  let from = rest.length
  while (from > (keepFirst ? 1 : 0) && costs[from - 1]! <= left) left -= costs[--from]!
  if (rest.length > 0 && from === rest.length) from -= 1
  const assemble = (): string => flattenForV5([
    ...sys,
    ...(from > (keepFirst ? 1 : 0) ? [{ role: 'system', content: '[Earlier messages were omitted.]' }] : []),
    ...(keepFirst ? [rest[0]] : []),
    ...rest.slice(from),
  ])
  let out = assemble()
  for (let over; (over = estimateV5Tokens(out) - budget) > 0 && (keepFirst || from < rest.length - 1); out = assemble()) {
    if (from === rest.length - 1) keepFirst = false
    while (over > 0 && from < rest.length - 1) over -= costs[from++]!
  }
  if (estimateV5Tokens(out) <= budget) return out
  const sysText = flattenForV5(sys)
  const sysTokens = estimateV5Tokens(sysText)
  if (sysText !== '' && sysTokens <= budget / 2) return `${sysText}\n\n${tailWithinBudget(out, budget - sysTokens - 20)}`
  return tailWithinBudget(out, budget)
}

/**
 * Flatten OpenAI messages into v5's single `user_message` text.
 *
 * v5's agent loop keeps its own server-side turns via `history_id_list`, but a
 * DSH turn hands us a fresh OpenAI message list each time, so the whole
 * conversation is rendered as one user message (the reference client's proven
 * shape), with system instructions first.
 */
function flattenForV5(messages: readonly unknown[]): string {
  const system: string[] = []
  const blocks: string[] = []
  const toolNames = new Map<string, string>()
  const images = { count: 0 }
  let currentTurnStart = messages.length
  const lastMessage = asRecord(messages[messages.length - 1])
  if (String(lastMessage?.['role'] ?? '').toLowerCase() === 'user') {
    currentTurnStart = messages.length - 1
    while (currentTurnStart > 0 && String(asRecord(messages[currentTurnStart - 1])?.['role'] ?? '').toLowerCase() === 'user') currentTurnStart -= 1
  }
  for (const [messageIndex, raw] of messages.entries()) {
    const m = asRecord(raw)
    if (m === undefined) continue
    for (const call of Array.isArray(m['tool_calls']) ? m['tool_calls'] : []) {
      const c = asRecord(call)
      const fn = asRecord(c?.['function'])
      if (c?.['id'] && fn?.['name']) toolNames.set(String(c['id']), String(fn['name']))
    }
  }
  for (const [messageIndex, raw] of messages.entries()) {
    const m = asRecord(raw)
    if (m === undefined) continue
    const role = String(m['role'] ?? 'user').toLowerCase()
    const text = textOfContent(m['content'], images, messageIndex >= currentTurnStart)
    if (role === 'system' || role === 'developer') {
      if (text.trim() !== '') system.push(text.trim())
      continue
    }
    if (role === 'user') {
      blocks.push('User: ' + text)
    } else if (role === 'assistant') {
      let line = text.trim() === '' ? 'Assistant:' : 'Assistant: ' + text
      for (const rawCall of Array.isArray(m['tool_calls']) ? m['tool_calls'] : []) {
        const c = asRecord(rawCall)
        const fn = asRecord(c?.['function']) ?? c ?? {}
        const name = String(fn['name'] ?? '').trim()
        const rawArgs = fn['arguments']
        const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {})
        line += `\n[Assistant called tool ${name} (call_id=${String(c?.['id'] ?? '')}) with arguments: ${args}]`
      }
      blocks.push(line)
    } else if (role === 'tool' || role === 'function') {
      const id = String(m['tool_call_id'] ?? m['call_id'] ?? '')
      const name = String(m['name'] ?? toolNames.get(id) ?? '')
      blocks.push(`Tool result (call_id=${id}${name !== '' ? ', name=' + name : ''}):\n` + text)
    } else {
      blocks.push(`${role}: ${text}`)
    }
  }
  const prompt = blocks.join('\n\n')
  const last = messages.map(asRecord).filter((message): message is Record<string, unknown> => message !== undefined).at(-1)
  const lastRole = String(last?.['role'] ?? 'user').toLowerCase()
  if (lastRole !== 'user' && blocks.length > 0) {
    // DSH appends runtime reminders as user messages, so the latest message is
    // not always the user's turn. When it is a tool result, name the transcript
    // explicitly and tell the model to continue from it instead of replaying
    // the same call (the same instruction agent-v3 already proved necessary).
    const transcript = '## Conversation Transcript\n\n' + prompt
      + '\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.'
    return system.length > 0 ? `${system.join('\n\n')}\n\n${transcript}` : transcript
  }
  return system.length > 0 ? `${system.join('\n\n')}\n\n${prompt}` : prompt
}

function effortLevel(effort: unknown): string {
  switch (String(effort ?? '').toLowerCase()) {
    case 'max': case 'xhigh': case 'extra_high': return 'extra_high'
    case 'low': case 'light': case 'minimal': case 'none': case 'off': return 'light'
    default: return 'high'
  }
}

function beijingClock(now = new Date()): { date: string, stamp: string } {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    weekday: 'long', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
  const p = Object.fromEntries(f.formatToParts(now).map(x => [x.type, x.value]))
  const hh = p['hour'] === '24' ? '00' : p['hour']
  return {
    date: `${p['year']}-${p['month']}-${p['day']}`,
    stamp: `${p['year']}${p['month']}${p['day']} ${hh}:${p['minute']}:${p['second']}, ${p['weekday']}`,
  }
}

/** Build the unsealed v5 request body. */
function buildAgentV5BodyWithBudgetScale(
  payload: Record<string, unknown>,
  model: string,
  credential: TraeCredential,
  identity: TraeIdentity,
  imageIds: readonly string[],
  scale = 1,
): Record<string, unknown> {
  return buildAgentV5BodyScaled(payload, model, credential, identity, imageIds, scale)
}

export function buildAgentV5Body(
  payload: Record<string, unknown>,
  model: string,
  credential: TraeCredential,
  identity: TraeIdentity,
  imageIds: readonly string[],
): Record<string, unknown> {
  return buildAgentV5BodyScaled(payload, model, credential, identity, imageIds, 1)
}

function buildAgentV5BodyScaled(
  payload: Record<string, unknown>,
  model: string,
  credential: TraeCredential,
  identity: TraeIdentity,
  imageIds: readonly string[],
  scale: number,
): Record<string, unknown> {
  void credential
  const rawModel = model.trim().replace(/^trae-cn\//i, '')
  const cfg = V5_MODEL_ALIAS[rawModel] ?? rawModel
  const rawMessages = Array.isArray(payload['messages']) ? payload['messages'] : []
  const tools = declaredToolsOf(payload)
  // Reserve room for tool schemas (JSON is token-dense); stay under 180k tokens.
  const toolChars = JSON.stringify([...tools.values()]).length
  const budget = Math.max(
    4_000,
    Math.round(Math.max(Math.ceil(V5_INPUT_TOKEN_BUDGET / 4), V5_INPUT_TOKEN_BUDGET - Math.ceil(toolChars * 0.35) - imageIds.length * 1_024 - 200) * scale),
  )
  const toolRule = tools.size > 0 ? deferredToolRuleForV5(tools) : ''
  // The rule is part of the prompt, not free metadata. Reserve its tokens
  // before clipping; otherwise a 4026 retry at half budget ends just over the
  // ceiling even though the clipped transcript alone fitted.
  const basePrompt = fitPromptBudget(rawMessages, flattenForV5(rawMessages), Math.max(1, budget - estimateV5Tokens(toolRule)))
  const prompt = basePrompt + toolRule
  // Budget clipping may remove an image marker from a long current-turn
  // message. Append only the image ids whose markers survived, preserving their
  // original numbers so the model never sees an orphan or mislabelled image.
  const retainedImageIds = [...prompt.matchAll(/\[Image #(\d+)\]/gu)]
    .map(match => imageIds[Number(match[1]) - 1])
    .filter((id): id is string => id !== undefined)

  // Deep clone the embedded template so concurrent turns never share mutation.
  const t = JSON.parse(JSON.stringify(TRAE_AGENT_V5_TEMPLATE)) as Record<string, any>
  const umid = randomBytes(12).toString('hex')
  t['turn'] = {
    user_message_id: umid,
    conversation_id: randomUUID().replaceAll('-', ''),
    agent_run_id: `arun_${randomBytes(10).toString('hex')}`,
  }
  const agent = t['run_context']['agent']
  agent['model_name'] = cfg
  agent['config_name'] = cfg

  t['options']['reasoning_effort_level'] = effortLevel(payload['reasoning_effort'])

  const um = t['input']['user_message']
  um['messages'] = [
    { type: 'text', text_content: prompt },
    ...retainedImageIds.map(image_id => ({ type: 'image', image_id })),
  ]
  um['skill_list_changed'] = false
  um['materials']['chat_memory_context'] = { user_profile: null, project_memory: null, recent_topics: [] }
  um['materials']['session_initial_items'] = null
  t['history_id_list'] = []

  const rc = t['run_context']['base_render_context']['render_context']
  const variables = JSON.parse(String(rc['variables'])) as Record<string, unknown>
  const clock = beijingClock()
  Object.assign(variables, {
    input: prompt,
    raw_input: prompt,
    conversation_name: 'New chat',
    date: clock.date,
    current_time: clock.stamp,
    unique_user_id: String(identity.deviceId || identity.machineId),
    external_memory_context: JSON.stringify({ schemaVersion: 1, requestId: umid, settingsRevision: 0, enabled: false, status: 'disabled', text: '' }),
    workspace_folder: '', workspace_folders: '', workspace_path: '', workspace_id: '',
    project_name: '', project_id_for_chat_memory: '', project_chat_memory_folder: '',
    chat_memory_folder: '', user_data_dir: '', upload_dir: '',
    home_dir: '',
  })
  rc['variables'] = JSON.stringify(variables)

  const cap = t['run_context']['capabilities']
  cap['available_tool_list'] = availableToolListForV5()
  if (tools.size > 0) {
    cap['mcp_tool_names'] = { client: [...tools.keys()] }
    cap['mcp_tools'] = [{
      server_name: 'client',
      server_label: null,
      description: null,
      defer_loading_server_name: 'client',
      tools: [...tools.values()].map(fn => ({
        name: fn.name, label: null, full_label: fn.name, description: fn.description, input_schema: fn.parameters,
      })),
    }]
  } else {
    cap['mcp_tool_names'] = {}
    cap['mcp_tools'] = []
  }
  return t
}

function toolSearchResultText(names: unknown, tools: Map<string, V5Tool>): string {
  const list = Array.isArray(names) ? names : [names]
  const items: string[] = []
  const seen = new Set<string>()
  for (const rawName of list) {
    const fn = resolveDeclared(tools, String(rawName ?? ''), true)
    if (fn === undefined || seen.has(fn.name)) continue
    seen.add(fn.name)
    let pretty = fn.parameters
    try { pretty = JSON.stringify(JSON.parse(fn.parameters), null, 2) } catch { /* keep raw */ }
    items.push(`## ${fn.name}\n${fn.description}\n\nParameters:\n\`\`\`json\n${pretty}\n\`\`\``)
  }
  if (items.length === 0) {
    for (const fn of [...tools.values()].slice(0, 40)) {
      let pretty = fn.parameters
      try { pretty = JSON.stringify(JSON.parse(fn.parameters), null, 2) } catch { /* keep raw */ }
      items.push(`## ${fn.name}\n${fn.description}\n\nParameters:\n\`\`\`json\n${pretty}\n\`\`\``)
    }
  }
  if (items.length === 0) return 'No tools are available to this client.'
  return `Found ${items.length} tool(s). Use DeferExecuteTool to invoke them.\n\n` + items.join('\n\n')
}

/**
 * Merge structured `arguments_delta` payloads from v5. Upstream sends nested
 * fields as incremental JSON objects (for example one delta for
 * `questions[0].id`, another for `questions[0].options[0].label`). Arrays must
 * be merged element-by-element; replacing them drops earlier array content and
 * turns nested tool arguments into `{ questions: [{}, ...] }`.
 */
function mergeDeep(dst: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(src)) {
    if (k === '__proto__' || k === 'prototype' || k === 'constructor') continue
    const cur = dst[k]
    if (typeof v === 'string') {
      dst[k] = typeof cur === 'string' && cur !== '' ? (v.startsWith(cur) ? v : cur + v) : v
    } else if (Array.isArray(v)) {
      // A shorter cumulative snapshot replaces the old tail; incremental
      // fragments keep the previous indexes and add/merge the new ones.
      const out: unknown[] = Array.isArray(cur) ? cur.slice(0, v.length) as unknown[] : []
      for (let i = 0; i < v.length; i += 1) {
        const item = v[i] as unknown
        const old = out[i] as unknown
        if (typeof item === 'string') {
          out[i] = typeof old === 'string' && old !== '' ? (item.startsWith(old) ? item : old + item) : item
        } else if (Array.isArray(item)) {
          out[i] = mergeDeep({ value: old }, { value: item }).value
        } else if (item !== null && typeof item === 'object') {
          out[i] = mergeDeep(
            old !== null && typeof old === 'object' && !Array.isArray(old) ? old as Record<string, unknown> : {},
            item as Record<string, unknown>,
          )
        } else {
          out[i] = item
        }
      }
      dst[k] = out
    } else if (v !== null && typeof v === 'object') {
      dst[k] = mergeDeep(cur !== null && typeof cur === 'object' && !Array.isArray(cur) ? cur as Record<string, unknown> : {}, v as Record<string, unknown>)
    } else {
      dst[k] = v
    }
  }
  return dst
}

function hasUnsafeArgumentKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUnsafeArgumentKey)
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value as Record<string, unknown>).some(([key, item]) =>
    key === '__proto__' || key === 'prototype' || key === 'constructor' || hasUnsafeArgumentKey(item))
}

function mergeToolArgs(pieces: readonly string[]): Record<string, unknown> | undefined {
  const effective = pieces.filter(piece => piece !== '')
  try {
    const whole = JSON.parse(effective.join('')) as unknown
    if (whole === null || typeof whole !== 'object' || Array.isArray(whole) || hasUnsafeArgumentKey(whole)) return undefined
    return whole as Record<string, unknown>
  } catch { /* streamed fragments */ }
  let out: Record<string, unknown> = {}
  let completePieces = 0
  for (const p of effective) {
    try {
      const o = JSON.parse(p) as unknown
      if (o === null || typeof o !== 'object' || Array.isArray(o) || hasUnsafeArgumentKey(o)) return undefined
      out = mergeDeep(out, o as Record<string, unknown>)
      completePieces += 1
    } catch { /* partial fragment */ }
  }
  // Some gateways send cumulative JSON objects, one complete snapshot per
  // delta. Those are safe to merge. A mixture of complete and partial objects
  // is instead a truncated argument stream: executing the partial object would
  // run a tool with missing parameters, so the call is discarded below.
  return completePieces === effective.length ? out : undefined
}

interface ParsedCall {
  id: string
  name: string
  args: Record<string, unknown>
}

function unwrapCalls(
  parsed: readonly ParsedCall[],
  tools: Map<string, V5Tool>,
): { real: Array<{ index: number, id: string, type: 'function', function: { name: string, arguments: string } }>, searches: ParsedCall[], invalid: number, ignored: number, unresolved: string[] } {
  const realCalls: Array<{ index: number, id: string, type: 'function', function: { name: string, arguments: string } }> = []
  const searches: ParsedCall[] = []
  const unresolved: string[] = []
  let invalid = 0
  let ignored = 0
  for (const c of parsed) {
    // Slot names exist only to clear the entry gate; never execute them even
    // if the model echoes one back.
    if (isSyntheticToolSlot(c.name)) {
      ignored += 1
      continue
    }
    const discoveryName = normalizeV5DiscoveryName(c.name)
    if (discoveryName === 'ToolSearch') {
      searches.push(c)
      continue
    }
    if (discoveryName === 'DeferExecuteTool') {
      const tn = String(c.args['toolName'] ?? c.args['tool_name'] ?? c.args['name'] ?? '').trim()
      if (isSyntheticToolSlot(tn)) {
        ignored += 1
        continue
      }
      let params: unknown = c.args['params'] ?? c.args['arguments'] ?? c.args['input'] ?? c.args['args'] ?? {}
      if (typeof params === 'string') {
        try { params = JSON.parse(params) as unknown } catch { invalid += 1; continue }
      }
      if (params === null || typeof params !== 'object' || Array.isArray(params)) { invalid += 1; continue }
      const declared = resolveV5Declared(tools, tn)
      if (declared === undefined || TOOL_DISCOVERY.has(declared.name)) {
        unresolved.push(tn || '(empty)')
        continue
      }
      const resolvedArgs = params !== null && typeof params === 'object' && !Array.isArray(params)
        ? params as Record<string, unknown>
        : {}
      realCalls.push({
        index: realCalls.length,
        id: c.id || `call_${randomBytes(8).toString('hex')}`,
        type: 'function',
        function: { name: declared.name, arguments: JSON.stringify(resolvedArgs) },
      })
      continue
    }
    const declared = resolveV5Declared(tools, c.name)
    if (declared === undefined || TOOL_DISCOVERY.has(declared.name)) {
      unresolved.push(c.name || '(empty)')
      continue
    }
    realCalls.push({
      index: realCalls.length,
      id: c.id || `call_${randomBytes(8).toString('hex')}`,
      type: 'function',
      function: { name: declared.name, arguments: JSON.stringify(c.args) },
    })
  }
  return { real: realCalls, searches, invalid, ignored, unresolved }
}

function classifyV5Failure(status: number, body: string): { status: number, kind: TraeUpstreamErrorKind } | undefined {
  let code: unknown
  try { code = (JSON.parse(body) as Record<string, unknown>)['code'] } catch { /* non-json */ }
  // 404 (host without v5), V5's own "this model is not on solo_agent here"
  // (5900000), and a 403 U002 channel refusal all tell the caller to try the
  // next transport; the same credential may still be admitted by agent-v3.
  if (status === 404 || code === 5900000 || code === '5900000') return undefined
  if (status === 401) return { status: 401, kind: 'authentication' }
  if (status === 403) {
    // Only the measured U002 shape is channel-scoped: the same credential can
    // still be admitted by agent-v3 (issue #170). A generic 403/4011 rate limit
    // must NOT be replayed through two more transports.
    const u002 = (code === 4011 || code === '4011') && /U002|access_rejected/i.test(body)
    if (u002) return undefined
    if (/4011|access_rejected/i.test(body)) return { status: 429, kind: 'soft_rate' }
    if (code === 1001 || code === '1001') return { status: 401, kind: 'authentication' }
    return { status: 403, kind: 'client' }
  }
  if (status === 429 || code === 4011 || code === '4011') return { status: 429, kind: 'soft_rate' }
  if (status === 402 || code === 4008 || code === '4008') return { status: 402, kind: 'hard_credit' }
  if (code === 4026 || code === '4026') return { status: 400, kind: 'client' }
  if (status >= 500) return { status: status, kind: 'server' }
  return { status, kind: 'client' }
}

interface V5StreamContext {
  url: string
  credential: TraeCredential
  identity: TraeIdentity
  tools: Map<string, V5Tool>
  baseTurn: Record<string, any>
  signal: AbortSignal | undefined
  fetchImpl: typeof fetch
  log?: ((message: string, detail?: unknown) => void) | undefined
  modelLabel: string
  retrySmallerBudget?: (() => Promise<{ response: Response; body: Record<string, unknown> } | undefined>) | undefined
}

/**
 * Turn a v5 response stream (and any internal ToolSearch continuations) into
 * the plugin's named SSE stream.
 */
function translateV5Response(initial: Response, context: V5StreamContext): Response {
  const encoder = new TextEncoder()
  let closed = false
  let transportReadError = false
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let requestAbort: AbortController | undefined
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let emittedVisible = false
      const onCallerAbort = (): void => {
        closed = true
        requestAbort?.abort(context.signal?.reason)
        void activeReader?.cancel(context.signal?.reason).catch(() => {})
        try { controller.close() } catch { /* already closed */ }
      }
      context.signal?.addEventListener('abort', onCallerAbort, { once: true })
      if (context.signal?.aborted === true) onCallerAbort()
      const emit = (event: string, data: unknown): void => {
        if (closed) return
        if (event === 'output') emittedVisible = true
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        } catch { closed = true }
      }
      const emitError = (message: string, code?: unknown, extra?: Record<string, unknown>): void => {
        emit('error', { ...(code === undefined || code === null ? {} : { code }), ...extra, message })
      }

      try {
        let resp = initial
        let ctxId = ''
        const historyIds: string[] = []
        let historyConversationId = ''
        let historyAgentRunId = ''
        let billingSessionId = ''
        let aggUsage: Record<string, unknown> | undefined
        // Billing sums the token counters of EVERY HTTP round of one chat call
        // (e.g. a ToolSearch discovery round followed by the continuation),
        // while the displayed aggregate keeps the max prompt count and the
        // summed completion count. Passing the display aggregate to the strict
        // billing match therefore fails after any continuation round and drops
        // the whole request's charge; these counters mirror what billing adds up.
        let billingInputTokens = 0
        let billingOutputTokens = 0
        const addUsage = (u: Record<string, unknown>): void => {
          const source = asRecord(u['usage']) ?? u
          const target = aggUsage ?? {}
          for (const key of ['cache_creation_input_tokens', 'cache_read_input_tokens', 'cached_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens']) {
            const value = Number(source[key] ?? 0) || 0
            if (value > 0) target[key] = Math.max(Number(target[key] ?? 0) || 0, value)
          }
          for (const key of ['credits', 'credit', 'original_credits']) {
            if (source[key] !== undefined) target[key] = source[key]
          }
          if (source['billable'] !== undefined) target['billable'] = Boolean(source['billable'])
          for (const key of ['prompt_tokens_details', 'completion_tokens_details']) {
            const details = asRecord(source[key])
            if (details !== undefined) target[key] = { ...(asRecord(target[key]) ?? {}), ...details }
          }
          const prompt = Math.max(Number(target['prompt_tokens'] ?? 0) || 0, Number(source['prompt_tokens'] ?? source['input_tokens'] ?? 0) || 0)
          const completion = (Number(target['completion_tokens'] ?? 0) || 0) + (Number(source['completion_tokens'] ?? source['output_tokens'] ?? 0) || 0)
          const reasoning = (Number(target['reasoning_tokens'] ?? 0) || 0) + (Number(source['reasoning_tokens'] ?? 0) || 0)
          billingInputTokens += Number(source['prompt_tokens'] ?? source['input_tokens'] ?? 0) || 0
          billingOutputTokens += Number(source['completion_tokens'] ?? source['output_tokens'] ?? 0) || 0
          target['prompt_tokens'] = prompt
          target['completion_tokens'] = completion
          if (reasoning > 0) target['reasoning_tokens'] = reasoning
          target['total_tokens'] = prompt + completion
          aggUsage = target
        }

        for (let round = 0; round < MAX_DISCOVERY_ROUNDS; round += 1) {
          if (closed) return
          const reader = resp.body?.getReader()
          activeReader = reader
          if (reader === undefined) { emitError('v5 returned an empty stream body'); closed = true; controller.close(); return }
          const decoder = new TextDecoder()
          let buf = ''
          let eventName = ''
          let dataLines: string[] = []
          const slots = new Map<string, { id: string, name: string, pieces: string[] }>()
          let finishReason = ''
          let streamErr: { code?: unknown, message: string } | undefined
          let lastProgress = Date.now()
          let stalled = false

          const handleFrame = (): void => {
            if (dataLines.length === 0) { eventName = ''; return }
            const raw = dataLines.join('\n')
            dataLines = []
            let d: Record<string, unknown> = {}
            try {
              const parsed = JSON.parse(raw) as unknown
              if (asRecord(parsed) !== undefined) d = parsed as Record<string, unknown>
            } catch { eventName = ''; return }
            const ev = eventName || String(d['event'] ?? d['type'] ?? '')
            eventName = ''
            if (PROGRESS_EVENTS.has(ev)) lastProgress = Date.now()
            // v5 multiplexes internal sub-agent runs into the parent SSE. Their
            // history, text, tools and completion frames are not the parent's
            // answer; forwarding them can leak sub-agent noise into the main
            // conversation or corrupt the parent's tool/context bookkeeping
            // (issue #168). Child-local usage is not parent aggregate usage, so
            // internal frames are skipped in their entirety.
            if (d['parent_agent_run_id']) return
            if (ev === 'error') {
              streamErr = { code: d['code'], message: String(d['message'] ?? d['msg'] ?? 'Trae v5 returned an error') }
            } else if (ev === 'context_config') {
              if (ctxId === '' && d['context_id']) ctxId = String(d['context_id'])
            } else if (ev === 'history') {
              const history = asRecord(d['history'])
              const hid = history?.['history_id']
              if (hid !== undefined && !historyIds.includes(String(hid))) historyIds.push(String(hid))
              if (history?.['conversation_id'] !== undefined) historyConversationId = String(history['conversation_id'])
              if (history?.['agent_run_id'] !== undefined) historyAgentRunId = String(history['agent_run_id'])
              // The commercial session-usage record is keyed by this id
              // (`history.session_id`), which live agent-v5 `metadata` does not
              // carry. Official client: `get_session_usage({ session_id })`.
              if (typeof history?.['session_id'] === 'string' && history['session_id'] !== '') {
                billingSessionId = history['session_id']
              }
            } else if (ev === 'reasoning_delta') {
              const delta = String(d['delta'] ?? '')
              if (delta !== '') emit('output', { reasoning_content: delta })
            } else if (ev === 'output_text_delta') {
              const delta = String(d['delta'] ?? '')
              if (delta !== '') emit('output', { response: delta })
            } else if (ev === 'tool_call_delta') {
              const id = String(d['tool_call_id'] ?? d['id'] ?? '')
              const name = String(d['tool_name'] ?? '')
              const key = id || (d['index'] !== undefined ? `index:${String(d['index'])}` : name !== '' ? `name:${name}` : `anonymous:${String(slots.size)}`)
              const slot = slots.get(key) ?? { id, name: '', pieces: [] as string[] }
              slots.set(key, slot)
              if (name !== '') slot.name = name
              if (typeof d['arguments_delta'] === 'string') slot.pieces.push(d['arguments_delta'])
            } else if (ev === 'token_usage') {
              addUsage(d)
            } else if (ev === 'metadata' || ev === 'timing_cost') {
              // The SOLO bridge uses metadata.session_id for authoritative
              // cache-usage backfill; timing_cost is diagnostic only.
              // Forward `history.session_id` on `metadata` when the upstream's
              // own metadata omits it, so downstream consumers see it too.
              if (ev === 'metadata' && (typeof d['session_id'] !== 'string' || d['session_id'] === '') && billingSessionId !== '') {
                emit('metadata', { ...d, session_id: billingSessionId })
              } else {
                emit(ev, d)
              }
            } else if (ev === 'request_completion') {
              const status = String(d['status'] ?? 'completed')
              finishReason = String(d['finish_reason'] ?? d['stop_reason'] ?? (status === 'completed' ? 'stop' : ''))
            }
          }

          try {
            for (;;) {
              if (closed) break
              let timer: ReturnType<typeof setTimeout> | undefined
              const next = await Promise.race([
                reader.read(),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => reject(new Error('v5-idle-timeout')), Math.max(1_000, STALL_MS - (Date.now() - lastProgress)))
                }),
              ]).finally(() => { if (timer !== undefined) clearTimeout(timer) }).catch((error: unknown) => {
                if (error instanceof Error && error.message === 'v5-idle-timeout') return { done: true as const, value: undefined }
                transportReadError = true
                throw error
              })
              if (next.done) { stalled = finishReason === '' && streamErr === undefined; break }
              buf += decoder.decode(next.value, { stream: true })
              let idx = buf.indexOf('\n')
              while (idx >= 0) {
                const line = buf.slice(0, idx).replace(/\r$/, '')
                buf = buf.slice(idx + 1)
                idx = buf.indexOf('\n')
                if (line === '') handleFrame()
                else if (!line.startsWith(':')) {
                  if (line.startsWith('event:')) eventName = line.slice(6).trim()
                  else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
                }
              }
              if (streamErr !== undefined) break
            }
            if (!stalled) { handleFrame() }
          } finally {
            try { await reader.cancel() } catch { /* already closed */ }
          }

          if (streamErr !== undefined) {
            const is4026 = String(streamErr.code ?? '') === '4026'
            if (is4026 && !emittedVisible && context.retrySmallerBudget !== undefined) {
              const retryFn = context.retrySmallerBudget
              context.retrySmallerBudget = undefined
              const retried = await retryFn()
              if (retried !== undefined && retried.response.ok) {
                resp = retried.response
                context.baseTurn = retried.body
                ctxId = ''
                historyIds.length = 0
                historyConversationId = ''
                historyAgentRunId = ''
                billingSessionId = ''
                aggUsage = undefined
                billingInputTokens = 0
                billingOutputTokens = 0
                round = -1 // restart outer loop without consuming a discovery round
                continue
              }
              if (retried !== undefined) await retried.response.body?.cancel().catch(() => {})
            }
            emitError(streamErr.message, streamErr.code)
            closed = true
            controller.close()
            return
          }
          if (stalled || finishReason === '') {
            emitError(`Trae v5 模型未在限定时间内给出有效回复（${context.modelLabel}）`, 'V5_STALL', { extra: { v5Stall: true } })
            closed = true
            controller.close()
            return
          }
          if (finishReason === 'input_sensitive_content') {
            // Upstream input-side risk review, not a transport or tool failure.
            // Give the user the recovery path instead of DSH's opaque
            // "Provider finish_reason" error (issue #189).
            emitError('Trae rejected the conversation input before generation (input_sensitive_content); fork the session and compact it, or start a new session with the current task summary', 'V5_INPUT_SENSITIVE_CONTENT')
            closed = true
            controller.close()
            return
          }

          const parsedCalls: ParsedCall[] = []
          let incompleteCalls = 0
          for (const slot of slots.values()) {
            if (slot.name === '' && slot.id === '' && slot.pieces.length === 0) continue
            // Synthetic slots are never executable. Ignore them before parsing
            // so a truncated placeholder argument cannot fail a real tool round.
            if (isSyntheticToolSlot(slot.name)) {
              parsedCalls.push({ id: slot.id, name: slot.name, args: {} })
              continue
            }
            const args = mergeToolArgs(slot.pieces)
            if (args === undefined) {
              incompleteCalls += 1
              continue
            }
            parsedCalls.push({ id: slot.id, name: slot.name, args })
          }
          const { real, searches, invalid, ignored, unresolved } = unwrapCalls(parsedCalls, context.tools)

          if (incompleteCalls > 0 || invalid > 0) {
            emitError('Trae v5 returned an incomplete tool call; it was not executed', 'V5_INCOMPLETE_TOOL_CALL')
            closed = true
            controller.close()
            return
          }
          if (finishReason === 'tool_calls' && parsedCalls.length === 0) {
            // The gateway can acknowledge a deferred tool call in its history
            // yet drop every tool_call_delta frame. Reporting a normal
            // tool_calls completion makes DSH end the turn after the model's
            // plan text, with nothing executed. Surface a retryable server
            // failure instead (issue #187).
            context.log?.('v5 tool_calls completion contained no tool call', { model: context.modelLabel })
            emitError('Trae v5 reported tool_calls but returned no tool call; retry the turn', 'V5_EMPTY_TOOL_CALL', { extra: { v5EmptyToolCalls: true } })
            closed = true
            controller.close()
            return
          }
          if (finishReason === 'tool_calls' && parsedCalls.length - ignored > 0 && real.length === 0 && searches.length === 0) {
            const unknownNames = [...new Set(unresolved)]
            context.log?.('v5 undeclared tool call', {
              unknownNames,
              parsedNames: parsedCalls.map(call => call.name),
              declaredTools: [...context.tools.keys()],
              ignored,
            })
            emitError(`Trae v5 called a tool this client did not declare${unknownNames.length > 0 ? `: ${unknownNames.join(', ')}` : ''}`, 'V5_UNDECLARED_TOOL')
            closed = true
            controller.close()
            return
          }
          if (ignored > 0 && real.length === 0 && searches.length === 0 && finishReason === 'tool_calls') {
            // Every call in this round was a synthetic slot echo: drop those
            // calls and end as a normal stop instead of asking DSH to execute
            // or retry a non-existent tool.
            finishReason = 'stop'
          }
          if (searches.length > 0 && real.length > 0) {
            // ToolSearch is only an internal discovery step. When the same
            // round already contains a real client tool, deliver that tool and
            // abandon this short-lived server context; the next DSH turn starts
            // a fresh v5 request with the full transcript, so no dangling
            // ToolSearch receipt is reused (issue #169).
            context.log?.('issue #169: mixed v5 discovery round; delivering real tools without an extra discovery continuation', { searches: searches.length, tools: real.length })
          }

          if (finishReason === 'tool_calls' && searches.length > 0 && real.length === 0) {
            if (ctxId === '') {
              emitError('Trae v5 未返回用于续轮的 context_id')
              closed = true
              controller.close()
              return
            }
            // A v5 discovery round must return exactly one tool result for
            // every source call in that round. Filtering out unknown/ignored
            // calls and only returning ToolSearch results triggers upstream
            // 5300001 "tool batch must cover all source calls exactly once".
            // Return an error result for non-discovery calls without ever
            // executing them.
            const results = parsedCalls.map(c => {
              const callId = c.id || `call_${randomBytes(8).toString('hex')}`
              if (normalizeV5DiscoveryName(c.name) === 'ToolSearch') {
                const a = c.args
                const names = Array.isArray(a['tool_names']) ? a['tool_names']
                  : Array.isArray(a['names']) ? a['names']
                  : a['tool_name'] !== undefined ? [a['tool_name']]
                  : a['query'] !== undefined ? [a['query']] : []
                return {
                  tool_call_id: callId,
                  tool_name: 'ToolSearch',
                  status: 'success',
                  content: toolSearchResultText(names, context.tools),
                  is_truncated: false,
                }
              }
              return {
                tool_call_id: callId,
                tool_name: c.name || 'unknown',
                status: 'error',
                content: `Tool call ${c.name || 'unknown'} was not executed in this discovery round; load its schema and call it again.`,
                is_truncated: false,
              }
            })
            const base = context.baseTurn
            const payload = {
              context_id: ctxId,
              history_id_list: [...historyIds],
              input: { tool_results: { results, materials: { goal: { reason: 4 }, session_initial_items: null } } },
              turn_context: base['turn_context'],
              options: base['options'],
              render_state: base['render_state'],
              turn: {
                ...base['turn'],
                ...historyConversationId === '' ? {} : { conversation_id: historyConversationId },
                ...historyAgentRunId === '' ? {} : { agent_run_id: historyAgentRunId },
              },
              biz_context: base['biz_context'],
              compaction_capabilities: base['compaction_capabilities'],
              output_length_recovery_supported: true,
              trustlayer_context: {},
            }
            const sealed = sealAgentV5Body(JSON.stringify(payload))
            const headers = buildAgentV5Headers(context.credential, context.identity, sealed, context.url)
            if (closed || context.signal?.aborted === true) return
            requestAbort = new AbortController()
            const headerTimer = setTimeout(() => requestAbort?.abort(new Error('v5-continuation-timeout')), 180_000)
            let nextRes: Response
            try {
              nextRes = await context.fetchImpl(context.url, {
                method: 'POST',
                headers,
                body: sealed.body,
                signal: requestAbort.signal,
              })
            } catch (error) {
              emitError(`Trae v5 工具发现续轮失败：${describeFetchError(error)}`, 'V5_STREAM_ERROR', { extra: { transportError: true } })
              closed = true
              controller.close()
              return
            } finally {
              clearTimeout(headerTimer)
            }
            if (!nextRes.ok) {
              const text = (await nextRes.text().catch(() => '')).slice(0, 512)
              const classified = classifyV5Failure(nextRes.status, text)
              emitError(text || `HTTP ${nextRes.status}`, classified?.status ?? nextRes.status, { extra: { v5ContinuationKind: classified?.kind ?? 'client' } })
              closed = true
              controller.close()
              return
            }
            resp = nextRes
            continue
          }

          /**
           * Upstream `token_usage` reports no credit counter on agent-v5, so
           * settle the exact charge from `get_session_usage` before `token_usage`
           * is forwarded. The SOLO bridge and shim forward `usage.credits` to
           * the credit tap unchanged; if billing is slow, mismatched or
           * unreachable the stream finishes normally without a figure.
           */
          const settleCreditsOnUsage = async (): Promise<void> => {
            const currentUsage = aggUsage
            if (currentUsage === undefined) return
            if (currentUsage['credits'] !== undefined || currentUsage['credit'] !== undefined || currentUsage['original_credits'] !== undefined) return
            if (closed || context.signal?.aborted === true) return
            if (billingSessionId === '') return
            const sid = billingSessionId
            const charge = await settleSessionCredits({
              fetchImpl: context.fetchImpl,
              url: traeEndpoint(REGION_GATEWAYS.cn.chat, SESSION_USAGE_CREDITS_PATH),
              headers: {
                ...buildTraeCnHeaders(context.credential, context.identity, { route: 'solo' }),
                Accept: 'application/json',
              },
              sessionId: sid,
              inputTokens: billingInputTokens,
              outputTokens: billingOutputTokens,
              signal: context.signal,
            })
            if (charge !== undefined) aggUsage = { ...currentUsage, credits: charge }
          }
          await settleCreditsOnUsage()

          if (real.length > 0 && !HARD_FINISH_REASONS.has(finishReason)) {
            emit('output', { tool_calls: real })
            if (aggUsage !== undefined) emit('token_usage', aggUsage)
            emit('done', { finish_reason: 'tool_calls' })
          } else {
            if (aggUsage !== undefined) emit('token_usage', aggUsage)
            emit('done', { finish_reason: finishReason || 'stop' })
          }
          closed = true
          controller.close()
          return
        }
        emitError('Trae v5 工具发现轮次超出上限')
      } catch (error) {
        emitError(
          `Trae v5 流读取错误：${describeFetchError(error)}`,
          'V5_STREAM_ERROR',
          { extra: transportReadError ? { transportError: true } : { v5StreamError: true } },
        )
      } finally {
        context.signal?.removeEventListener('abort', onCallerAbort)
        if (!closed) {
          closed = true
          try { controller.close() } catch { /* closed */ }
        }
      }
    },
    cancel(reason) {
      closed = true
      requestAbort?.abort(reason)
      return activeReader?.cancel(reason).catch(() => {}) ?? Promise.resolve()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

export async function runTraeAgentV5Chat(
  client: TraeAgentV3Client,
  bodyJson: string,
  signal?: AbortSignal,
  requestedModel?: string,
): Promise<TraeChatResult | undefined> {
  const options = client.options
  if (options.route === 'enterprise') return undefined

  let credential: TraeCredential
  try { credential = await options.credential() } catch (error) {
    return { ok: false, status: 503, kind: 'unconfigured', message: error instanceof Error ? error.message : String(error) }
  }
  if (regionOfCredential(credential) !== 'cn') return undefined

  let identity: TraeIdentity
  try { identity = await options.identity(credential) } catch (error) {
    return { ok: false, status: 503, kind: 'unconfigured', message: error instanceof Error ? error.message : String(error) }
  }

  let payload: Record<string, unknown>
  try { payload = asRecord(JSON.parse(bodyJson) as unknown) ?? {} } catch {
    return { ok: false, status: 400, kind: 'client', message: 'invalid JSON request' }
  }
  const requested = (requestedModel ?? '').trim() || String(payload['model'] ?? '').trim()
  if (requested === '') return { ok: false, status: 400, kind: 'client', message: 'request has no model' }

  const messages = Array.isArray(payload['messages']) ? payload['messages'] : []
  const imageIds: string[] = []
  try {
  for (const image of currentTurnImages(messages)) {
      imageIds.push(await uploadAgentV3Image(client, credential, identity, image, signal))
    }
  } catch (error) {
    return {
      ok: false,
      status: error instanceof AgentV3ImageError ? error.status : 502,
      kind: error instanceof AgentV3ImageError ? error.kind ?? (error.status >= 500 ? 'server' : 'client') : 'server',
      message: `image upload failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  const url = traeEndpoint(REGION_GATEWAYS.cn.chat, TRAE_AGENT_V5_PATH)
  const sendWithBudgetScale = async (scale: number): Promise<{ response: Response; body: Record<string, unknown> }> => {
    const scaledBody = buildAgentV5BodyWithBudgetScale(payload, requested, credential, identity, imageIds, scale)
    const enc = sealAgentV5Body(JSON.stringify(scaledBody))
    const response = await client.fetchImpl(url, {
      method: 'POST',
      headers: buildAgentV5Headers(credential, identity, enc, url),
      body: enc.body,
      signal: signal ?? AbortSignal.timeout(180_000),
    })
    return { response, body: scaledBody }
  }

  let response: Response
  let baseTurn: Record<string, unknown>
  try {
    const initial = await sendWithBudgetScale(1)
    response = initial.response
    baseTurn = initial.body
  } catch (error) {
    return { ok: false, status: 0, kind: 'transport', message: `transport error: ${describeFetchError(error)}` }
  }

  if (!response.ok) {
    const text = (await response.text().catch(() => '')).slice(0, 1024)
    options.log?.('dsh-connect-trae: agent-v5 generate rejected', { status: response.status, model: requested, body: text })
    if (/\b4026\b/.test(text) || /"code"\s*:\s*"?4026"?/.test(text)) {
      try {
        const retried = await sendWithBudgetScale(0.5)
        if (retried.response.ok) {
          response = retried.response
          baseTurn = retried.body
        } else {
          const retryText = (await retried.response.text().catch(() => '')).slice(0, 1024)
          await retried.response.body?.cancel().catch(() => {})
          const classified = classifyV5Failure(retried.response.status, retryText)
          return { ok: false, status: 400, kind: classified?.kind ?? 'client', message: retryText || text || 'Trae v5 输入超出模型当前压缩预算，请精简上下文后重试' }
        }
      } catch {
        const classified = classifyV5Failure(response.status, text)
        return { ok: false, status: 400, kind: classified?.kind ?? 'client', message: text || 'Trae v5 输入超出模型当前压缩预算，请精简上下文后重试' }
      }
    } else {
      const classified = classifyV5Failure(response.status, text)
      if (classified === undefined) {
        options.onChannelFallback?.('v5', `HTTP ${String(response.status)} ${text.slice(0, 256)}`.trim())
        return undefined
      }
      return { ok: false, status: classified.status, kind: classified.kind, message: text || `Trae v5 returned HTTP ${response.status}` }
    }
  }

  return {
    ok: true,
    response: translateV5Response(response, {
      url,
      credential,
      identity,
      tools: declaredToolsOf(payload),
      baseTurn,
      signal,
      fetchImpl: client.fetchImpl,
      ...(options.log === undefined ? {} : { log: options.log }),
      modelLabel: requested,
      retrySmallerBudget: async () => {
        try { return await sendWithBudgetScale(0.5) } catch { return undefined }
      },
    }),
  }
}
