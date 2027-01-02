/**
 * Trae CN agent-v3 transport.
 *
 * The installed plugin's SOLO chat path posts to the lightweight
 * `llm_utils_chat` helper. On some CN accounts that helper answers `4011`
 * (soft_rate) while the official client's main conversation still works; the
 * official client uses `POST /api/agent/v3/create_agent_task` for that
 * conversation. This module carries the validated agent-v3 wire:
 *
 *  - AES-256-GCM request-body encryption (`x-request-pin` / `x-requested-at`);
 *  - OpenAI messages/tools -> agent-v3 `user_input` / `mcp_tool_list`;
 *  - agent-v3 SSE (`thought`, `tool_call`, `token_usage`, `turn_completion`)
 *    back to the older `output` / `token_usage` / `done` / `error` SSE that
 *    TraeSoloBridge already consumes.
 *
 * Current-turn images use the official IDE resource upload pipeline; historical
 * images stay text-only so older turns are not re-uploaded.
 * The historical-image placeholder is the same one the reference transport
 * uses: earlier turns are text-only.
 *
 * Wire details come from the public trae2api-hub issue #35 and its MIT-licensed
 * Python protocol implementation
 * (https://github.com/shuishuipingan/trae2api-hub). This module is a TypeScript
 * adaptation; the upstream copyright and MIT notice are reproduced in
 * THIRD_PARTY_NOTICES.md.
 */
import { execFileSync } from 'node:child_process'
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { cpus } from 'node:os'
import { traeAccountId, type TraeCredential } from './auth.ts'
import type { TraeIdentity } from './identity.ts'
import { buildTraeHeaders, traeEndpoint, TRAE_CN_AGENT_TASK_PATH } from './protocol.ts'
import { normalizeTraeToolSchema } from './raw-chat.ts'
import { describeFetchError } from './fetch-error.ts'
import { regionOfCredential } from './region.ts'
import type { TraeChatResult, TraeUpstreamErrorKind } from './upstream.ts'

const TRAE_AGENT_V3_ORIGIN = 'https://api5-normal.mchost.guru'
const TRAE_AGENT_V3_UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url'
const TRAE_AGENT_V3_UPLOAD_COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result'
/**
 * Protocol constant published in the agent-v3 reference implementation, not a
 * user credential. Keep an environment override because the official client
 * rotates this value with its harness configuration; a bad override must fail
 * loudly instead of silently sending an unreadable request body.
 */
const TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const TRAE_AGENT_V3_FALLBACK_VERSION = '3.4.38'
const HISTORICAL_IMAGE_PLACEHOLDER = '[历史图片（早前轮次已发过，本轮未重新附上）]'
const AVAILABLE_TERMINAL_TEXT = '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>'
/** Trae CN 2026-12-26 rejects short available_tool_list values with 4011. */
const AGENT_V3_AVAILABLE_TOOL_SLOTS = 16

/**
 * Trae CN agent-v3 `create_agent_task` refuses a task whose `user_input` JSON
 * exceeds 256 KiB (262144 UTF-8 bytes) with HTTP 403 `4011 access_rejected
 * [U002]`. That is a size guard, not a rate limit: retrying the same body never
 * gets through (magpie 0.2.115 measured 262143 bytes passing, 262147 rejected).
 * `user_input` carries the prompt twice (`messages[0].text_content` and
 * `query`), so a flattened transcript of roughly 120 KiB is already over it.
 */
const AGENT_V3_USER_INPUT_MAX_BYTES = 256 * 1024
/** UTF-16 code units kept in the duplicated copies once `user_input` overflows. */
const AGENT_V3_SHORT_TAIL_CHARS = 1000

function agentV3UserInputBytes(userInput: unknown): number {
  return Buffer.byteLength(JSON.stringify(userInput), 'utf8')
}

/** Last N code units of the prompt, never starting on a lone low surrogate. */
function shortOfAgentV3Prompt(prompt: string): string {
  return prompt.slice(-AGENT_V3_SHORT_TAIL_CHARS).replace(/^[\udc00-\udfff]/, '')
}

/** The `query` string, shared by the top-level field and `user_input.query`. */
function agentV3Query(text: string, imageIds: readonly string[]): string {
  return JSON.stringify([
    { type: 'text', data: { content: text } },
    ...imageIds.map(imageId => ({ type: 'image', data: { image_id: imageId } })),
  ])
}

const SYSTEM_ROLES = new Set(['system', 'developer'])
const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text'])
const IMAGE_PART_TYPES = new Set(['image_url', 'image', 'input_image'])

export class AgentV3ImageError extends Error {
  override name = 'AgentV3ImageError'
  constructor(message: string, readonly status = 502, readonly kind?: TraeUpstreamErrorKind) {
    super(message)
  }
}

export interface AgentV3ImageSource {
  bytes?: Uint8Array
  mime: string
}

const agentV3ImageCache = new Map<string, string>()
const AGENT_V3_IMAGE_CACHE_MAX = 2048
const AGENT_V3_IMAGE_MAX_BYTES = 8 * 1024 * 1024
const AGENT_V3_IMAGES_MAX_BYTES = 20 * 1024 * 1024
const IMAGE_MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

interface AgentV3ToolSpec {
  name: string
  label: string
  full_label: string
  description: string
  input_schema: string
}

interface AgentV3ToolServer {
  server_name: string
  server_label: string
  defer_loading: boolean
  defer_loading_server_name: string
  tools: AgentV3ToolSpec[]
}

/** The tool declarations plus the names used to unwrap `run_mcp` calls. */
export interface AgentV3ToolInfo {
  servers: AgentV3ToolServer[]
  names: Record<string, string[]>
  allowed: Set<string>
  available: string[]
}

interface AgentV3Flattened {
  prompt: string
  systemPrompt: string
}

interface AgentV3RenderContext {
  currentImageIndex: number
}

interface AgentV3ToolSlot {
  id: string
  name: string
  fragments: unknown[]
}

export interface AgentV3ClientOptions {
  credential(): Promise<TraeCredential>
  identity(credential?: TraeCredential): Promise<TraeIdentity>
  route?: 'solo' | 'enterprise'
  log?: (message: string, detail?: unknown) => void
  /** Record a channel-level refusal that is about to fall back to another transport. */
  onChannelFallback?: (transport: string, detail: string) => void
}

/** The slice of TraeSoloUpstreamClient this transport needs. */
export interface TraeAgentV3Client {
  options: AgentV3ClientOptions
  fetchImpl: typeof fetch
}

function agentV3BaseKey(): Buffer {
  const raw = process.env['TRAE_AGENT_V3_BASE_KEY'] ?? process.env['TRAE_BASE_KEY'] ?? TRAE_AGENT_V3_DEFAULT_BASE_KEY_HEX
  if (!/^[a-f0-9]{64}$/i.test(raw.trim())) {
    throw new Error('TRAE_AGENT_V3_BASE_KEY must be a 32-byte hex key')
  }
  return Buffer.from(raw.trim(), 'hex')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function textValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map(part => {
      if (typeof part === 'string') return part
      const record = asRecord(part)
      return record === undefined ? '' : asString(record['text'])
    }).join('')
  }
  return typeof value === 'string' ? value : ''
}

function readWindowsRegistryValue(key: string, name: string): string | undefined {
  try {
    const output = execFileSync('reg', ['query', key, '/v', name], { encoding: 'utf8', windowsHide: true })
    const line = output.split(/\r?\n/).find(entry => entry.includes('REG_SZ'))
    return line?.split('REG_SZ')[1]?.trim() || undefined
  } catch {
    return undefined
  }
}

let cachedDeviceBrand: string | undefined
function deviceBrandOf(identity: TraeIdentity): string {
  if (identity.deviceBrand !== undefined) return identity.deviceBrand
  if (cachedDeviceBrand !== undefined) return cachedDeviceBrand
  if (process.platform !== 'win32') return (cachedDeviceBrand = 'All Series')
  const maker = readWindowsRegistryValue('HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', 'SystemManufacturer')
  const model = readWindowsRegistryValue('HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', 'SystemProductName')
  cachedDeviceBrand = [maker, model].filter(Boolean).join(' ') || 'All Series'
  return cachedDeviceBrand
}

function deviceCpuOf(identity: TraeIdentity): string {
  const model = cpus()[0]?.model ?? ''
  if (/intel/i.test(model)) return 'Intel'
  if (/amd/i.test(model)) return 'AMD'
  return identity.deviceCpu || 'Intel'
}

let cachedOsVersion: string | undefined
function osVersionOf(identity: TraeIdentity): string {
  if (identity.platform !== 'win32') {
    return identity.osVersion ?? (identity.platform === 'darwin' ? 'macOS' : 'Linux')
  }
  if (cachedOsVersion !== undefined) return cachedOsVersion
  const product = readWindowsRegistryValue('HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', 'ProductName')
  cachedOsVersion = product ?? identity.osVersion ?? 'Windows 11 Pro'
  return cachedOsVersion
}

function contentPartsOf(content: unknown): unknown[] {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (Array.isArray(content)) return content
  if (typeof content === 'object') return [content]
  return [{ type: 'text', text: String(content) }]
}

function textOfPart(part: unknown): string {
  if (typeof part === 'string') return part
  const record = asRecord(part)
  if (record === undefined) return ''
  const type = asString(record['type']).toLowerCase()
  if (TEXT_PART_TYPES.has(type)) {
    const value = record['text'] ?? record['content']
    return value === null || value === undefined ? '' : String(value)
  }
  if (type === '' && 'text' in record) return asString(record['text'])
  return ''
}

function imageUrlOfPart(part: unknown): string | undefined {
  const record = asRecord(part)
  if (record === undefined) return undefined
  const image = record['image_url']
  if (typeof image === 'string') return image
  const imageRecord = asRecord(image)
  if (imageRecord !== undefined && typeof imageRecord['url'] === 'string') return imageRecord['url']
  const type = asString(record['type']).toLowerCase()
  if (IMAGE_PART_TYPES.has(type) || 'image_url' in record) {
    for (const key of ['url', 'image', 'data']) {
      const value = record[key]
      if (typeof value === 'string' && value !== '') return value
      const nested = asRecord(value)
      if (nested !== undefined && typeof nested['url'] === 'string') return nested['url']
    }
  }
  return undefined
}

function imageSourceOf(url: string): AgentV3ImageSource {
  const data = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/iu.exec(url)
  if (data !== null) {
    const mime = data[1]!.toLowerCase()
    if (data[2]!.length > Math.ceil(AGENT_V3_IMAGE_MAX_BYTES / 3) * 4) {
      throw new AgentV3ImageError('image exceeds the 8 MiB per-image limit', 413)
    }
    const bytes = Buffer.from(data[2]!, 'base64')
    if (bytes.length === 0) throw new AgentV3ImageError('image data is empty', 400)
    if (bytes.length > AGENT_V3_IMAGE_MAX_BYTES) throw new AgentV3ImageError('image exceeds the 8 MiB per-image limit', 413)
    if (sniffImageMime(bytes) !== mime) throw new AgentV3ImageError('image MIME type does not match its bytes', 400)
    return { bytes, mime }
  }
  throw new AgentV3ImageError('unsupported image reference; expected a base64 data URL', 400)
}

function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP') return 'image/webp'
  if (bytes.length >= 6 && Buffer.from(bytes.subarray(0, 6)).toString('ascii') === 'GIF8') return 'image/gif'
  return undefined
}

/** Only the trailing consecutive user-message segment belongs to this turn. */
export function currentTurnImages(messages: readonly unknown[]): AgentV3ImageSource[] {
  let turnStart = messages.length
  const last = asRecord(messages[messages.length - 1])
  if (last !== undefined && asString(last['role']).trim().toLowerCase() === 'user') {
    turnStart = messages.length - 1
    while (turnStart > 0) {
      const previous = asRecord(messages[turnStart - 1])
      if (previous !== undefined && asString(previous['role']).trim().toLowerCase() === 'user') turnStart -= 1
      else break
    }
  }
  const images: AgentV3ImageSource[] = []
  let totalBytes = 0
  for (let index = turnStart; index < messages.length; index += 1) {
    const message = asRecord(messages[index])
    if (message === undefined || asString(message['role']).trim().toLowerCase() !== 'user') continue
    for (const part of contentPartsOf(message['content'])) {
      const url = imageUrlOfPart(part)
      if (url !== undefined) {
        const image = imageSourceOf(url)
        totalBytes += image.bytes?.length ?? 0
        if (totalBytes > AGENT_V3_IMAGES_MAX_BYTES) throw new AgentV3ImageError('images exceed the 20 MiB request limit', 413)
        images.push(image)
      }
    }
  }
  return images
}

export function crc32Hex(bytes: Uint8Array): string {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

function imageHttpError(prefix: string, status: number, detail: string): AgentV3ImageError {
  if (status === 401) return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 401, 'authentication')
  if (status === 403) return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 403, 'client')
  if (status === 429) return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 429, 'soft_rate')
  if (status >= 500) return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, status, 'server')
  return new AgentV3ImageError(`${prefix}: HTTP ${status} ${detail}`, 400, 'client')
}

function unwrapUploadEnvelope(value: unknown): Record<string, unknown> {
  let current = value
  for (const key of ['Result', 'result', 'data', 'Data']) {
    const record = asRecord(current)
    const inner = record?.[key]
    if (asRecord(inner) !== undefined) current = inner
  }
  return asRecord(current) ?? {}
}

function firstUploadHost(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    for (const entry of value) {
      const host = firstUploadHost(entry)
      if (host !== '') return host
    }
  }
  const record = asRecord(value)
  if (record !== undefined) {
    for (const key of ['host', 'url', 'upload_host', 'domain']) {
      const host = asString(record[key]).trim()
      if (host !== '') return host
    }
  }
  return ''
}

function overrideResourceId(value: unknown): string {
  const record = asRecord(value)
  if (record !== undefined) {
    for (const key of ['override_resource_id', 'overrideResourceId']) {
      const id = asString(record[key]).trim()
      if (id !== '') return id
    }
    for (const entry of Object.values(record)) {
      const id = overrideResourceId(entry)
      if (id !== '') return id
    }
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      const id = overrideResourceId(entry)
      if (id !== '') return id
    }
  }
  return ''
}

export async function uploadAgentV3Image(
  client: TraeAgentV3Client,
  credential: TraeCredential,
  identity: TraeIdentity,
  image: AgentV3ImageSource,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = image.bytes
  const mime = image.mime
  if (bytes === undefined || bytes.length === 0) throw new AgentV3ImageError('image data is empty', 400)
  if (IMAGE_MIME_EXT[mime] === undefined) throw new AgentV3ImageError(`unsupported image MIME type: ${mime}`, 400)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const cacheKey = `${traeAccountId(credential)}\0${digest}`
  const cached = agentV3ImageCache.get(cacheKey)
  if (cached !== undefined) {
    agentV3ImageCache.delete(cacheKey)
    agentV3ImageCache.set(cacheKey, cached)
    return cached
  }

  const headers = { ...buildTraeHeaders(credential, identity, { route: 'solo', profile: 'model-detail' }), Accept: 'application/json' }
  const filename = `${randomUUID()}.${IMAGE_MIME_EXT[mime]}`
  const fetchUpload = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await client.fetchImpl(url, init)
    } catch (error) {
      throw new AgentV3ImageError(`image upload transport error: ${describeFetchError(error)}`, 502, 'transport')
    }
  }
  const uploadHttpError = async (response: Response, label: string): Promise<AgentV3ImageError> => {
    let text = ''
    try {
      text = (await response.text()).slice(0, 300)
    } catch (error) {
      throw new AgentV3ImageError(`image upload transport error: ${describeFetchError(error)}`, 502, 'transport')
    }
    return imageHttpError(label, response.status, text)
  }
  const metaResponse = await fetchUpload(traeEndpoint(TRAE_AGENT_V3_ORIGIN, TRAE_AGENT_V3_UPLOAD_URL_PATH), {
    method: 'POST', headers, body: JSON.stringify({ targets: [filename], biz_type: 'image' }), signal: signal ?? AbortSignal.timeout(60_000),
  })
  if (!metaResponse.ok) throw await uploadHttpError(metaResponse, 'image upload URL request failed')
  let metaJson: unknown
  try {
    metaJson = await metaResponse.json()
  } catch (error) {
    if (error instanceof SyntaxError) throw new AgentV3ImageError('image upload URL response was not valid JSON', 502, 'server')
    throw new AgentV3ImageError(`image upload transport error: ${describeFetchError(error)}`, 502, 'transport')
  }
  const info = unwrapUploadEnvelope(metaJson)
  const stores = Array.isArray(info['store_infos']) ? info['store_infos'] : []
  const store = asRecord(stores[0]) ?? {}
  const storeUri = asString(store['store_uri'] ?? store['storeUri']).trim()
  const auth = asString(store['auth'] ?? store['Authorization']).trim()
  const sessionKey = asString(info['session_key'] ?? info['sessionKey']).trim()
  const override = asString(store['override_resource_id'] ?? store['overrideResourceId']).trim() || overrideResourceId(info)
  if (storeUri === '') throw new AgentV3ImageError('image upload URL response has no store_uri')
  let putUrl = storeUri
  if (!/^https?:\/\//iu.test(putUrl)) {
    const host = firstUploadHost(info['upload_hosts'] ?? info['uploadHosts'])
    if (host === '') throw new AgentV3ImageError('image upload URL response has no upload_hosts')
    const base = host.includes('://') ? host : `https://${host}`
    putUrl = `${base.replace(/\/+$/, '')}/${storeUri.replace(/^\/+/, '')}`
  }
  const putResponse = await fetchUpload(putUrl, {
    method: 'PUT',
    headers: { Authorization: auth, 'Content-CRC32': crc32Hex(bytes), 'Content-Type': mime },
    body: Uint8Array.from(bytes).buffer,
    signal: signal ?? AbortSignal.timeout(60_000),
  })
  if (!putResponse.ok) throw await uploadHttpError(putResponse, 'image upload failed')
  try {
    await putResponse.arrayBuffer()
  } catch (error) {
    throw new AgentV3ImageError(`image upload transport error: ${describeFetchError(error)}`, 502, 'transport')
  }
  let imageId = override || storeUri
  try {
    const commit = await client.fetchImpl(traeEndpoint(TRAE_AGENT_V3_ORIGIN, TRAE_AGENT_V3_UPLOAD_COMMIT_PATH), {
      method: 'POST', headers, body: JSON.stringify({ oids: [storeUri], success_oids: [storeUri], session_key: sessionKey, biz_type: 'image' }),
      signal: signal ?? AbortSignal.timeout(60_000),
    })
    if (commit.ok) imageId = overrideResourceId(await commit.json()) || imageId
  } catch {
    // Commit is advisory; a successful PUT already produced a usable image id.
  }
  if (agentV3ImageCache.has(cacheKey)) agentV3ImageCache.delete(cacheKey)
  if (agentV3ImageCache.size >= AGENT_V3_IMAGE_CACHE_MAX) {
    const oldest = agentV3ImageCache.keys().next().value
    if (oldest !== undefined) agentV3ImageCache.delete(oldest)
  }
  agentV3ImageCache.set(cacheKey, imageId)
  return imageId
}

/** Render text and image placeholders; current image ids travel separately. */
function renderContent(content: unknown, current: boolean, context: AgentV3RenderContext): string {
  const pieces: string[] = []
  for (const part of contentPartsOf(content)) {
    if (imageUrlOfPart(part) !== undefined) {
      if (current) {
        context.currentImageIndex += 1
        pieces.push(`[Image #${context.currentImageIndex}]`)
      } else {
        pieces.push(HISTORICAL_IMAGE_PLACEHOLDER)
      }
      continue
    }
    const text = textOfPart(part)
    if (text !== '') pieces.push(text)
  }
  return pieces.join('\n').trim()
}

function callNameMapOf(messages: readonly unknown[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    const calls = message['tool_calls']
    if (!Array.isArray(calls)) continue
    for (const rawCall of calls) {
      const call = asRecord(rawCall)
      const fn = call === undefined ? undefined : asRecord(call['function'])
      if (call === undefined || fn === undefined) continue
      const id = asString(call['id'])
      const name = asString(fn['name'])
      if (id !== '' && name !== '') names.set(id, name)
    }
  }
  return names
}

/** The pre-agent-v3 flattening, kept for ordinary user turns. */
function flattenMessages(messages: readonly unknown[], context: AgentV3RenderContext): AgentV3Flattened {
  let turnStart = messages.length
  const last = asRecord(messages[messages.length - 1])
  if (last !== undefined && asString(last['role']).trim().toLowerCase() === 'user') {
    turnStart = messages.length - 1
    while (turnStart > 0) {
      const previous = asRecord(messages[turnStart - 1])
      if (previous !== undefined && asString(previous['role']).trim().toLowerCase() === 'user') turnStart -= 1
      else break
    }
  }

  const callNames = callNameMapOf(messages)
  const blocks: string[] = []
  const systemTexts: string[] = []
  let sawNonSystem = false

  for (let index = 0; index < messages.length; index += 1) {
    const message = asRecord(messages[index])
    if (message === undefined) continue
    const role = asString(message['role']).trim().toLowerCase()
    if (SYSTEM_ROLES.has(role)) {
      const text = renderContent(message['content'], false, context)
      if (text !== '') systemTexts.push(text)
      continue
    }
    sawNonSystem = true
    if (role === 'user') {
      blocks.push('User: ' + renderContent(message['content'], index >= turnStart, context))
    } else if (role === 'assistant') {
      const text = renderContent(message['content'], false, context)
      let block = 'Assistant: ' + text
      if (text === '' && message['tool_calls'] === undefined && message['function_call'] === undefined) block = 'Assistant:'
      const calls: unknown[] = []
      if (Array.isArray(message['tool_calls'])) calls.push(...message['tool_calls'])
      if (message['function_call'] !== undefined) calls.push({ id: message['tool_call_id'], function: message['function_call'] })
      for (const rawCall of calls) {
        const call = asRecord(rawCall)
        if (call === undefined) continue
        const fn = asRecord(call['function']) ?? {}
        const name = asString(fn['name'] ?? call['name']).trim()
        const rawArgs = fn['arguments'] ?? call['arguments']
        const args = rawArgs === null || rawArgs === undefined
          ? ''
          : typeof rawArgs === 'object' ? JSON.stringify(rawArgs) : String(rawArgs)
        const id = asString(call['id'] ?? call['call_id'])
        block += `\n[Assistant called tool ${name} (call_id=${id}) with arguments: ${args}]`
      }
      blocks.push(block)
    } else if (role === 'tool' || role === 'function') {
      const text = renderContent(message['content'], false, context)
      const id = asString(message['tool_call_id'] ?? message['call_id'])
      const name = asString(message['name'] ?? callNames.get(id)).trim()
      blocks.push(`Tool result (call_id=${id}${name === '' ? '' : `, name=${name}`}):\n${text}`)
    } else {
      blocks.push(`${role || 'user'}: ${renderContent(message['content'], false, context)}`)
    }
  }

  if (!sawNonSystem || blocks.length === 0) throw new Error('messages must contain a non-system message')
  return { prompt: blocks.join('\n\n'), systemPrompt: systemTexts.join('\n\n') }
}

/**
 * After a tool result the model must continue from that result instead of
 * calling the same tool again. The official-style transcript plus this
 * instruction is what made `deepseek-v4.1-flash` stop replaying the call.
 */
function flattenMessagesForAgentV3(messages: readonly unknown[]): AgentV3Flattened {
  const context: AgentV3RenderContext = { currentImageIndex: 0 }
  const systemTexts: string[] = []
  const turns: Record<string, unknown>[] = []
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    const role = asString(message['role']).trim().toLowerCase()
    if (SYSTEM_ROLES.has(role)) {
      const text = renderContent(message['content'], false, context)
      if (text !== '') systemTexts.push(text)
    } else {
      turns.push(message)
    }
  }
  if (turns.length === 0) throw new Error('messages must contain a non-system message')

  const roleOf = (message: Record<string, unknown>): string => asString(message['role'] ?? 'user').trim().toLowerCase()
  const last = turns[turns.length - 1]!
  const lastRole = roleOf(last)

  // DSH puts runtime context and system reminders into additional user
  // messages. Pointing the model at the "latest user message" can therefore
  // point at a reminder; ordinary user turns keep the simpler flattening.
  if (lastRole === 'user') return flattenMessages(messages, context)

  const formatted: string[] = []
  for (const message of turns) {
    const role = roleOf(message)
    const text = renderContent(message['content'], false, context)
    if (role === 'assistant') {
      const parts: string[] = []
      if (text !== '') parts.push('Assistant: ' + text)
      const calls: unknown[] = []
      if (Array.isArray(message['tool_calls'])) calls.push(...message['tool_calls'])
      if (message['function_call'] !== undefined) calls.push({ id: message['tool_call_id'], function: message['function_call'] })
      for (const rawCall of calls) {
        const call = asRecord(rawCall)
        if (call === undefined) continue
        const fn = asRecord(call['function']) ?? {}
        const name = asString(fn['name'] ?? call['name'] ?? 'tool')
        const rawArgs = fn['arguments'] ?? call['arguments']
        const args = rawArgs === null || rawArgs === undefined
          ? '{}'
          : typeof rawArgs === 'object' ? JSON.stringify(rawArgs) : String(rawArgs)
        const id = asString(call['id'] ?? call['call_id'])
        parts.push(`Assistant [tool_call ${name}(${id})]: ${args}`)
      }
      if (parts.length === 0) parts.push('Assistant:')
      formatted.push(parts.join('\n\n'))
    } else if (role === 'tool' || role === 'function') {
      const id = asString(message['tool_call_id'] ?? message['call_id'])
      formatted.push(`Tool(${id}): ${text}`)
    } else if (role === 'user') {
      formatted.push('User: ' + text)
    } else {
      formatted.push(`${role || 'user'}: ${text}`)
    }
  }

  const transcript = formatted.filter(part => part.length > 0).join('\n\n')
  const prompt = '## Conversation Transcript\n\n' + transcript
    + '\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.'
  return { prompt, systemPrompt: systemTexts.join('\n\n') }
}

/** Convert OpenAI tools into agent-v3's MCP tool declaration. */
function toolSpecsOf(payload: Record<string, unknown>): AgentV3ToolInfo {
  // Even with NO caller tools the body must carry >= 10 available_tool_list
  // entries; an empty list is refused with 4011 [U002] (measured).
  const empty = (): AgentV3ToolInfo => ({ servers: [], names: {}, allowed: new Set<string>(), available: [] })
  const tools = payload['tools']
  const choice = payload['tool_choice']
  let choiceName: string | undefined
  if (typeof choice === 'string') {
    const lower = choice.trim().toLowerCase()
    if (lower === 'none') return empty()
    if (!['', 'auto', 'required', 'any'].includes(lower)) choiceName = choice.trim()
  } else if (choice !== null && typeof choice === 'object' && !Array.isArray(choice)) {
    const choiceRecord = choice as Record<string, unknown>
    const fn = asRecord(choiceRecord['function']) ?? choiceRecord
    if (typeof fn['name'] === 'string' && fn['name'].trim() !== '') choiceName = fn['name'].trim()
  }

  const specs: AgentV3ToolSpec[] = []
  const names: string[] = []
  const seen = new Set<string>()
  if (Array.isArray(tools)) {
    for (const rawTool of tools) {
      const tool = asRecord(rawTool)
      if (tool === undefined) continue
      const fn = asRecord(tool['function']) ?? tool
      const name = asString(fn['name']).trim()
      if (name === '' || seen.has(name) || (choiceName !== undefined && name !== choiceName)) continue
      const description = asString(fn['description'])
      const rawParameters = fn['parameters']
      let parameters: Record<string, unknown> = { type: 'object', properties: {} }
      let schema = JSON.stringify(parameters)
      if (typeof rawParameters === 'string') {
        try {
          const parsed = JSON.parse(rawParameters) as unknown
          schema = JSON.stringify(normalizeTraeToolSchema(parsed))
        } catch {
          // Keep the empty schema for an unparseable schema string.
        }
      } else {
        const record = asRecord(rawParameters)
        if (record !== undefined) {
          parameters = record
          schema = JSON.stringify(normalizeTraeToolSchema(parameters))
        }
      }
      specs.push({ name, label: name, full_label: 'client_' + name, description, input_schema: schema })
      names.push(name)
      seen.add(name)
    }
  }
  if (specs.length === 0) return empty()
  return {
    servers: [{
      server_name: 'client',
      server_label: 'client',
      defer_loading: false,
      defer_loading_server_name: 'client',
      tools: specs,
    }],
    names: { client: names },
    allowed: new Set(names),
    // Real DSH tools are advertised here as client_<name>; the request builder
    // pads the list only when the updated CN gateway requires more slots.
    available: names.map(name => `client_${name}`),
  }
}

function availableToolListForUpstream(available: readonly string[]): string[] {
  const names = [...new Set(available.map(name => name.trim()).filter(name => name !== ''))]
  const length = Math.max(AGENT_V3_AVAILABLE_TOOL_SLOTS, names.length)
  return Array.from({ length }, (_, index) => names[index] ?? `__trae_client_tool_slot_${index}`)
}

function firstUserBasis(messages: readonly unknown[], scope: string): string {
  let first = ''
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    if (asString(message['role']).trim().toLowerCase() !== 'user') continue
    const content = message['content']
    if (typeof content === 'string' && content.trim() !== '') {
      first = content.trim()
      break
    }
    if (Array.isArray(content)) {
      const parts: string[] = []
      for (const part of content) {
        if (typeof part === 'string') {
          parts.push(part)
          continue
        }
        const text = textOfPart(part)
        if (text !== '') {
          parts.push(text)
          continue
        }
        const url = imageUrlOfPart(part)
        if (url !== undefined) parts.push(`[image:${createHash('sha256').update(url).digest('hex').slice(0, 16)}]`)
      }
      first = parts.join('\n').trim()
      if (first !== '') break
    } else if (content !== null && typeof content === 'object') {
      const text = textOfPart(content) || asString(asRecord(content)?.['content'])
      first = text.trim()
      if (first !== '') break
    }
  }
  if (first === '') {
    const head = messages.length > 0 ? messages.slice(0, 1) : messages
    first = JSON.stringify(head)
  }
  return `agent-v3-first|${scope}|${first}`
}

function deriveConversationId(messages: readonly unknown[], scope: string): string {
  const basis = firstUserBasis(messages, scope)
  const raw = Buffer.from(createHash('sha256').update(basis, 'utf8').digest().subarray(0, 16))
  raw[6] = ((raw[6] ?? 0) & 0x0f) | 0x40
  raw[8] = ((raw[8] ?? 0) & 0x3f) | 0x80
  const hex = raw.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function renderVariables(
  uid: string,
  deviceId: string,
  modelKey: string,
  prompt: string,
  systemPrompt: string,
  identity: TraeIdentity,
): Record<string, unknown> {
  const now = new Date()
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'long' }).format(now)
  const platform = identity.platform
  const systemType = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux'
  const osVersion = osVersionOf(identity)
  const shell = platform === 'win32' ? 'powershell7+' : platform === 'darwin' ? 'zsh' : 'bash'

  return {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: modelKey,
    date,
    current_time: date.replace(/-/g, '') + ' 00:00:00, ' + weekday,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: systemPrompt || null,
    system_type: systemType,
    locale: 'zh-cn',
    language_settings: 'zh-cn',
    environment_context: '',
    os_version: osVersion,
    available_commands: null,
    actived_environments: '',
    supported_environments: '',
    init_env_enabled: 'true',
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: AVAILABLE_TERMINAL_TEXT,
    terminal_shell_type: shell,
    memory_info: null,
    project_chat_memory_folder: '',
    chat_memory_folder: '',
    project_id_for_chat_memory: '',
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: '',
    brand: 'Trae',
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: '',
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: '',
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: '',
    unique_user_id: deviceId || uid,
    workspace_id: '',
    user_data_dir: '',
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: '',
    raw_input: prompt,
    input: prompt,
    user_input: prompt,
    doc_type: '',
    sandbox_mode_enabled: 'true',
    sandbox_filesystem_config: '',
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  }
}

/**
 * Build the create_agent_task body for one OpenAI chat turn. The 5th argument
 * is optional so tests can construct a body without parsing the tools twice.
 */
export function buildAgentV3TaskBody(
  payload: Record<string, unknown>,
  modelKey: string,
  credential: TraeCredential,
  identity: TraeIdentity,
  toolInfo: AgentV3ToolInfo = toolSpecsOf(payload),
  imageIds: readonly string[] = [],
): Record<string, unknown> {
  const messages = payload['messages']
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('messages must be a non-empty array')
  const { prompt, systemPrompt } = flattenMessagesForAgentV3(messages)
  const uid = String(credential.userId ?? '')
  const deviceId = String(identity.deviceId ?? '')
  if (uid === '') throw new Error('Trae credential has no userId')
  if (deviceId === '') throw new Error('Trae identity has no deviceId')

  const query = agentV3Query(prompt, imageIds)
  const variables = renderVariables(uid, deviceId, modelKey, prompt, systemPrompt, identity)
  const rawRules = systemPrompt === ''
    ? []
    : [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemPrompt, rule_type: 'always_apply' }]

  const body: Record<string, unknown> = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: deriveConversationId(messages, uid),
    session_id: randomBytes(12).toString('hex'),
    user_id: uid,
    device_id: deviceId,
    ide_version: identity.appVersion ?? TRAE_AGENT_V3_FALLBACK_VERSION,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: modelKey,
    model_name: modelKey,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: credential.accessToken, user_scope: 'marscode' },
    query,
    user_input: {
      id: randomBytes(12).toString('hex'),
      messages: [
        { type: 'text', text_content: prompt },
        ...imageIds.map(imageId => ({ type: 'image', image_id: imageId })),
      ],
      query,
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: availableToolListForUpstream(toolInfo.available),
    mcp_tool_list: toolInfo.servers,
    mcp_tool_name: toolInfo.names,
    render_context: {
      variables: JSON.stringify(variables),
      references: {},
    },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: rawRules,
  }
  // Only `user_input` is measured against the ceiling. Leave the body built
  // above untouched while it fits (the common case); when it overflows, keep
  // the whole prompt in `render_context.variables` (input / raw_input /
  // user_input), which the gateway renders the transcript from and which is
  // outside the guard, and replace only the duplicated transport copies the
  // guard counts: `user_input.messages[].text_content`, `user_input.query`
  // and the top-level `query`. `raw_rules` keeps the full system prompt too.
  if (agentV3UserInputBytes(body['user_input']) > AGENT_V3_USER_INPUT_MAX_BYTES) {
    const tail = shortOfAgentV3Prompt(prompt)
    const tailQuery = agentV3Query(tail, imageIds)
    body['query'] = tailQuery
    body['user_input'] = {
      id: randomBytes(12).toString('hex'),
      messages: [
        { type: 'text', text_content: tail },
        ...imageIds.map(imageId => ({ type: 'image', image_id: imageId })),
      ],
      query: tailQuery,
    }
    // Current-turn image entries are copied along; a turn carrying enough of
    // them can exceed the ceiling on its own. Fail loudly instead of sending
    // a request that is bound to come back as a mislabelled 429.
    if (agentV3UserInputBytes(body['user_input']) > AGENT_V3_USER_INPUT_MAX_BYTES) {
      throw new Error('agent-v3 user_input exceeds 256 KiB even with the short tail')
    }
  }
  if (typeof payload['reasoning_effort'] === 'string' && payload['reasoning_effort'] !== '') {
    body['reasoning_effort_level'] = payload['reasoning_effort']
  }
  return body
}

export function encryptAgentV3Body(plaintext: string): { body: string; pin: string; requestedAt: string } {
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const requestedAt = String(Math.floor(Date.now() / 1000))
  const key = agentV3BaseKey()
  for (let index = 0; index < 8; index += 1) key[index] = (key[index] ?? 0) ^ (salt[index] ?? 0)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const blob = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()])
  return { body: blob.toString('base64'), pin: salt.toString('hex'), requestedAt }
}

export function buildAgentV3Headers(
  credential: TraeCredential,
  identity: TraeIdentity,
  pin: string,
  requestedAt: string,
  nowMs = Date.now(),
): Record<string, string> {
  const requestId = randomUUID()
  const traceId = requestId.replaceAll('-', '').slice(0, 32)
  const version = identity.appVersion ?? TRAE_AGENT_V3_FALLBACK_VERSION
  const headers = buildTraeHeaders(credential, identity, { route: 'solo', requestId })
  return {
    ...headers,
    'Accept': 'text/event-stream',
    'User-Agent': 'TraeClient/TTNet',
    'x-plugin-channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'x-device-cpu': deviceCpuOf(identity),
    'x-device-brand': encodeURIComponent(deviceBrandOf(identity)),
    'x-os-version': encodeURIComponent(osVersionOf(identity)),
    'x-app-version': version,
    'x-ide-version': version,
    'App-Version': version,
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'Traceparent': `00-${traceId}-${traceId.slice(0, 16)}-01`,
    'X-Request-Pin': pin,
    'X-Requested-At': requestedAt,
    'X-Requested-At-Ms': String(nowMs),
    // Admission headers: since 2026-12-26 the CN agent-v3 gateway rejects
    // requests missing X-Helios or X-Medusa with 403 4011 access_rejected
    // [U002] (measured: both present -> HTTP 200; either missing -> 403).
    'X-Helios': '1',
    'X-Medusa': '1',
  }
}

function classifyAgentV3Failure(status: number, body: string): { status: number; kind: TraeUpstreamErrorKind } {
  let code: unknown
  try { code = (JSON.parse(body) as Record<string, unknown>)['code'] } catch { /* non-JSON refusal */ }
  if (code === 1001 || code === '1001') return { status: 401, kind: 'authentication' }
  // Issue #149: the new gateway answers HTTP 403 + 4011/access_rejected for a
  // policy/route refusal. It is not an expired login and must not permanently
  // exclude the account from the pool.
  if (status === 403 && (code === 4011 || code === '4011' || /access_rejected/i.test(body))) {
    return { status: 429, kind: 'soft_rate' }
  }
  if (status === 401) return { status, kind: 'authentication' }
  if (status === 403) return { status, kind: 'client' }
  if (status === 402) return { status, kind: 'hard_credit' }
  if (status === 429) return { status, kind: 'soft_rate' }
  if (status === 404) return { status, kind: 'not_found' }
  if (status >= 500) return { status, kind: 'server' }
  return { status, kind: 'client' }
}

function mergeToolArguments(fragments: readonly unknown[]): Record<string, unknown> {
  const acc = new Map<string, { string: string, raw: unknown, isString: boolean }>()
  const order: string[] = []
  for (const fragment of fragments) {
    let object: unknown = fragment
    if (typeof fragment === 'string') {
      try {
        object = JSON.parse(fragment) as unknown
      } catch {
        continue
      }
    }
    const record = asRecord(object)
    if (record === undefined) continue
    for (const [key, value] of Object.entries(record)) {
      if (!acc.has(key)) {
        acc.set(key, { string: '', raw: null, isString: false })
        order.push(key)
      }
      const slot = acc.get(key)!
      if (typeof value === 'string') {
        if (value === '') continue
        slot.isString = true
        if (slot.string !== '' && value.startsWith(slot.string)) slot.string = value
        else slot.string += value
      } else {
        slot.raw = value
      }
    }
  }
  if (order.length === 0) {
    for (let index = fragments.length - 1; index >= 0; index -= 1) {
      try {
        const fragment = fragments[index]
        const object = typeof fragment === 'string' ? JSON.parse(fragment) as unknown : fragment
        const record = asRecord(object)
        if (record !== undefined) return record
      } catch {
        // A fragment that is not complete JSON cannot be recovered here.
      }
    }
    return {}
  }
  const result: Record<string, unknown> = {}
  for (const key of order) {
    const slot = acc.get(key)!
    result[key] = slot.isString ? slot.string : slot.raw
  }
  return result
}

function unwrapToolCall(
  toolName: string,
  args: Record<string, unknown>,
  allowedNames: ReadonlySet<string>,
): { name: string, args: Record<string, unknown> } {
  let name = toolName.trim()
  if (name.startsWith('__trae_client_tool_slot_')) return { name: '', args }
  if (!allowedNames.has(name) && name.startsWith('client_') && allowedNames.has(name.slice(7))) {
    name = name.slice(7)
  }
  if (name === 'run_mcp') {
    const innerRaw = args['tool_name'] ?? args['name']
    if (typeof innerRaw === 'string' && innerRaw.trim() !== '') {
      let innerName = innerRaw.trim()
      if (!allowedNames.has(innerName) && innerName.startsWith('client_') && allowedNames.has(innerName.slice(7))) {
        innerName = innerName.slice(7)
      }
      let innerArgs: unknown = args['args'] ?? args['arguments']
      if (typeof innerArgs === 'string') {
        try {
          innerArgs = JSON.parse(innerArgs) as unknown
        } catch {
          innerArgs = { arguments: innerArgs }
        }
      }
      const innerRecord = asRecord(innerArgs) ?? {}
      return allowedNames.has(innerName) ? { name: innerName, args: innerRecord } : { name: '', args: innerRecord }
    }
  }
  return allowedNames.has(name) ? { name, args } : { name: '', args }
}

function mergeUsage(target: Record<string, unknown>, data: unknown): void {
  const input = asRecord(data)
  if (input === undefined) return
  const source = asRecord(input['usage']) ?? input
  const numericKeys = [
    'prompt_tokens', 'completion_tokens', 'total_tokens', 'reasoning_tokens',
    'cache_creation_input_tokens', 'cache_read_input_tokens', 'cached_tokens',
    'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
  ]
  for (const key of numericKeys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) target[key] = value
    else if (typeof value === 'string' && /^\d+$/.test(value)) target[key] = Number(value)
  }
  if (target['prompt_tokens'] === undefined && typeof source['input_tokens'] === 'number') {
    target['prompt_tokens'] = Math.max(0, source['input_tokens'])
  }
  if (target['completion_tokens'] === undefined && typeof source['output_tokens'] === 'number') {
    target['completion_tokens'] = Math.max(0, source['output_tokens'])
  }
  for (const key of ['credits', 'credit', 'original_credits']) {
    if (source[key] !== undefined) target[key] = source[key]
  }
  if (source['billable'] !== undefined) target['billable'] = Boolean(source['billable'])
  for (const key of ['prompt_tokens_details', 'completion_tokens_details']) {
    const details = asRecord(source[key])
    if (details !== undefined) target[key] = { ...(asRecord(target[key]) ?? {}), ...details }
  }
  if (target['total_tokens'] === undefined) {
    target['total_tokens'] = (Number(target['prompt_tokens']) || 0) + (Number(target['completion_tokens']) || 0)
  }
}

function mapFinishReason(reason: unknown): string {
  const value = asString(reason).trim().toLowerCase()
  if (value === 'end_turn') return 'stop'
  if (value === 'tool_use') return 'tool_calls'
  if (value === 'max_tokens') return 'length'
  if (['stop', 'length', 'tool_calls', 'content_filter', 'network_error'].includes(value)) return value
  return 'stop'
}

interface SseParser {
  push(text: string): void
  finish(): void
}

function createSseParser(onEvent: (name: string, data: string) => void): SseParser {
  let buffer = ''
  let eventName = ''
  let dataLines: string[] = []
  let sawSseField = false

  const dispatch = (): void => {
    if (dataLines.length === 0) {
      eventName = ''
      return
    }
    const data = dataLines.join('\n')
    const name = eventName
    eventName = ''
    dataLines = []
    onEvent(name, data)
  }

  const push = (text: string): void => {
    buffer += text
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline === -1) break
      let line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line === '') {
        dispatch()
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') {
        eventName = value
        sawSseField = true
      } else if (field === 'data') {
        dataLines.push(value)
        sawSseField = true
      } else if (field === 'id' || field === 'retry') {
        // Resumption metadata is not needed by this bridge.
      } else if (!sawSseField && line.trim().startsWith('{')) {
        // Some gateways answer HTTP 200 with a bare JSON error body.
        dataLines.push(line.trim())
      }
    }
  }

  return {
    push,
    finish() {
      if (buffer !== '') push(buffer + '\n')
      dispatch()
    },
  }
}

/**
 * Translate agent-v3 SSE into the older Trae named-event SSE. TraeSoloBridge
 * then turns that into the OpenAI-compatible stream DSH consumes.
 */
export function translateAgentV3Response(response: Response, allowedNames: ReadonlySet<string>): Response {
  const source = response.body
  if (source === null) return new Response(null, { status: 502 })
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader()
      let sawText = false
      let sawTerminal = false
      let taskCompletion: boolean | undefined
      let finishReason: string | undefined
      let errorSeen = false
      let finalized = false
      let closed = false
      const toolCalls = new Map<string, AgentV3ToolSlot>()
      const toolOrder: string[] = []
      const usage: Record<string, unknown> = {}

      const enqueue = (text: string): void => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          closed = true
        }
      }
      const emitOutput = (text: string, reasoning: string): void => {
        const delta: Record<string, string> = {}
        if (text !== '') {
          delta['response'] = text
          sawText = true
        }
        if (reasoning !== '') delta['reasoning_content'] = reasoning
        if (Object.keys(delta).length === 0) return
        enqueue(`event: output\ndata: ${JSON.stringify(delta)}\n\n`)
      }
      const emitError = (error: unknown): void => {
        const payload = asRecord(error) ?? { message: String(error ?? '') }
        enqueue(`event: error\ndata: ${JSON.stringify(payload)}\n\n`)
        errorSeen = true
      }
      const buildToolCalls = (): Record<string, unknown>[] => {
        const calls: Record<string, unknown>[] = []
        let index = 0
        for (const key of toolOrder) {
          const slot = toolCalls.get(key)
          if (slot === undefined) continue
          const rawArgs = mergeToolArguments(slot.fragments)
          const unwrapped = unwrapToolCall(slot.name, rawArgs, allowedNames)
          if (unwrapped.name === '') continue
          calls.push({
            index: index++,
            id: slot.id || `call_${randomBytes(12).toString('hex')}`,
            type: 'function',
            function: { name: unwrapped.name, arguments: JSON.stringify(unwrapped.args) },
          })
        }
        return calls
      }
      const flushUsage = (): void => {
        if (Object.keys(usage).length > 0) enqueue(`event: token_usage\ndata: ${JSON.stringify(usage)}\n\n`)
      }
      const finalize = (): void => {
        if (finalized || errorSeen) return
        finalized = true
        const calls = buildToolCalls()
        const terminalReason = finishReason ?? 'unknown'
        const hardStop = terminalReason === 'length' || terminalReason === 'content_filter' || terminalReason === 'network_error'
        if (calls.length > 0) {
          enqueue(`event: output\ndata: ${JSON.stringify({ tool_calls: calls })}\n\n`)
          flushUsage()
          enqueue(`event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? terminalReason : 'tool_calls' })}\n\n`)
          return
        }
        if (sawText) {
          flushUsage()
          enqueue(`event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? terminalReason : 'stop' })}\n\n`)
          return
        }
        emitError({
          message: `${taskCompletion === false ? 'agent-v3 ended with task_completion=false' : 'agent-v3 returned no content'}; finish_reason=${terminalReason}`,
          extra: {
            ...terminalReason === 'content_filter' ? {} : { agentV3Incomplete: true },
            finish_reason: terminalReason,
            task_completion: taskCompletion,
          },
        })
      }

      const handleEvent = (name: string, dataText: string): void => {
        if (errorSeen || sawTerminal) return
        let data: unknown
        try {
          data = JSON.parse(dataText) as unknown
        } catch {
          data = dataText
        }
        if (name === '') {
          const record = asRecord(data)
          if (record !== undefined && (record['code'] !== undefined || record['error'] !== undefined)) emitError(record)
          return
        }
        if (name === 'metadata' || name === 'timing_cost') {
          // The existing SOLO bridge reads metadata.session_id for billing
          // usage backfill and records timing_cost diagnostics. Forward both
          // unchanged instead of silently dropping that behaviour on agent-v3.
          enqueue(`event: ${name}\ndata: ${dataText}\n\n`)
          return
        }
        const record = asRecord(data)
        if (name === 'thought') {
          if (record === undefined) return
          emitOutput(textValue(record['thought']), textValue(record['reasoning_content']))
          return
        }
        if (name === 'output' || name === 'message') {
          if (record === undefined) return
          emitOutput(
            textValue(record['response'] ?? record['content'] ?? record['message']),
            textValue(record['reasoning_content'] ?? record['reasoning']),
          )
          return
        }
        if (name === 'tool_call') {
          if (record === undefined) return
          const id = asString(record['toolcall_id'] ?? record['tool_call_id'] ?? record['toolCallId']).trim()
          const toolName = asString(record['tool_name'] ?? record['name']).trim()
          if (id === '' && toolName === '') return
          const key = id || 'name:' + toolName
          let slot = toolCalls.get(key)
          if (slot === undefined) {
            slot = { id: id || `call_${randomBytes(12).toString('hex')}`, name: toolName, fragments: [] }
            toolCalls.set(key, slot)
            toolOrder.push(key)
          }
          if (toolName !== '') slot.name = toolName
          const args = record['arguments'] ?? record['args']
          if (args !== undefined && args !== null && args !== '') slot.fragments.push(args)
          return
        }
        if (name === 'token_usage') {
          mergeUsage(usage, record)
          return
        }
        if (name === 'turn_completion' || name === 'done' || name === 'chat_done') {
          sawTerminal = true
          if (record !== undefined) {
            if (name === 'turn_completion' && 'task_completion' in record) taskCompletion = Boolean(record['task_completion'])
            const reason = record['finish_reason'] ?? record['stop_reason'] ?? ''
            if (typeof reason === 'string' && reason !== '') finishReason = mapFinishReason(reason)
          }
          return
        }
        if (name === 'error') {
          emitError(record ?? { message: String(dataText ?? '') })
        }
        // agent_identity / task_created / model_config / agent_status /
        // context_usage / history / required_context / progress_notice are
        // bookkeeping for this bridge.
      }

      const parser = createSseParser(handleEvent)
      try {
        while (!errorSeen && !closed && !sawTerminal) {
          const next = await reader.read()
          if (next.done) break
          parser.push(decoder.decode(next.value, { stream: true }))
        }
        if (!errorSeen && !closed) {
          parser.push(decoder.decode())
          parser.finish()
          finalize()
        }
      } catch (error) {
        if (!errorSeen) emitError({ message: `agent-v3 stream error: ${describeFetchError(error)}`, extra: { transportError: true } })
      } finally {
        try {
          await reader.cancel()
        } catch {
          // The reader may already be closed.
        }
        if (!closed) {
          try {
            controller.close()
          } catch {
            // The consumer already cancelled the transformed stream.
          }
        }
      }
    },
    cancel(reason) {
      return source.cancel(reason).catch(() => {})
    },
  })

  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

/**
 * Run one agent-v3 chat turn. Returning `undefined` tells the caller to keep
 * the existing llm_utils_chat path for non-CN/enterprise credentials.
 */
export async function runTraeAgentV3Chat(
  client: TraeAgentV3Client,
  bodyJson: string,
  signal?: AbortSignal,
  requestedModel?: string,
): Promise<TraeChatResult | undefined> {
  const options = client.options
  if (options.route === 'enterprise') return undefined

  let credential: TraeCredential
  try {
    credential = await options.credential()
  } catch (error) {
    return {
      ok: false,
      status: 503,
      kind: 'unconfigured',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  if (regionOfCredential(credential) !== 'cn') return undefined

  let identity: TraeIdentity
  try {
    identity = await options.identity(credential)
  } catch (error) {
    return {
      ok: false,
      status: 503,
      kind: 'unconfigured',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  let payload: Record<string, unknown>
  try {
    payload = asRecord(JSON.parse(bodyJson) as unknown) ?? {}
  } catch {
    return { ok: false, status: 400, kind: 'client', message: 'invalid JSON request' }
  }
  const requested = typeof requestedModel === 'string' && requestedModel.trim() !== ''
    ? requestedModel.trim()
    : asString(payload['model']).trim()
  if (requested === '') return { ok: false, status: 400, kind: 'client', message: 'request has no model' }

  const toolInfo = toolSpecsOf(payload)
  let body: Record<string, unknown>
  try {
    const imageIds: string[] = []
    if (Array.isArray(payload['messages'])) {
      for (const image of currentTurnImages(payload['messages'])) {
        try {
          imageIds.push(await uploadAgentV3Image(client, credential, identity, image, signal))
        } catch (error) {
          if (error instanceof AgentV3ImageError) throw error
          throw new AgentV3ImageError(`image upload failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    body = buildAgentV3TaskBody(payload, requested, credential, identity, toolInfo, imageIds)
  } catch (error) {
    if (error instanceof AgentV3ImageError) {
      return { ok: false, status: error.status, kind: error.kind ?? (error.status >= 500 ? 'server' : 'client'), message: error.message }
    }
    return {
      ok: false,
      status: 400,
      kind: 'client',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  const encrypted = encryptAgentV3Body(JSON.stringify(body))
  const headers = buildAgentV3Headers(credential, identity, encrypted.pin, encrypted.requestedAt)
  let response: Response
  try {
    response = await client.fetchImpl(traeEndpoint(TRAE_AGENT_V3_ORIGIN, TRAE_CN_AGENT_TASK_PATH), {
      method: 'POST',
      headers,
      body: encrypted.body,
      signal: signal ?? AbortSignal.timeout(180_000),
    })
  } catch (error) {
    return { ok: false, status: 0, kind: 'transport', message: `transport error: ${describeFetchError(error)}` }
  }

  if (!response.ok) {
    const text = (await response.text().catch(() => '')).slice(0, 1024)
    const classified = classifyAgentV3Failure(response.status, text)
    options.log?.('dsh-connect-trae: agent-v3 create_agent_task rejected', {
      status: response.status,
      model: requested,
      body: text,
    })
    // HTTP 403 + 4011/access_rejected [U002] is an account/route-level refusal
    // of the agent-v3 channel, not an expired login: on a live tenant CN
    // account, directory, credits, check-in and device-bound refresh all
    // succeed while create_agent_task AND llm_utils_chat both answer 403/4011
    // across header/body/version variants. Returning `undefined` hands the
    // request to the legacy SOLO transport in `TraeSoloUpstreamClient`, which
    // is the only remaining route this credential can use. A genuine 429/soft
    // rate remains a failure result (no replay).
    if (response.status === 403 && classified.kind === 'soft_rate' && /4011|access_rejected/i.test(text)) {
      options.onChannelFallback?.('v3', `HTTP ${String(response.status)} ${text.slice(0, 256)}`.trim())
      return undefined
    }
    return {
      ok: false,
      status: classified.status,
      kind: classified.kind,
      message: text || `Trae agent-v3 returned HTTP ${response.status}`,
    }
  }

  return { ok: true, response: translateAgentV3Response(response, toolInfo.allowed) }
}
