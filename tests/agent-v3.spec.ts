/**
 * CN SOLO chat now uses the official agent-v3 create_agent_task transport.
 * These tests pin the encrypted request, SSE translation and fallback behaviour
 * without contacting Trae or using a real account/device identity.
 */
import { createDecipheriv } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  buildAgentV3TaskBody,
  crc32Hex,
  encryptAgentV3Body,
  runTraeAgentV3Chat,
  translateAgentV3Response,
} from '../src/agent-v3.ts'
import type { TraeAgentV3Client } from '../src/agent-v3.ts'
import type { TraeCredential } from '../src/auth.ts'
import type { TraeIdentity } from '../src/identity.ts'
import { classifyProbeError, classifyProbeResult } from '../src/model-probe.ts'
import { TraeSoloUpstreamClient } from '../src/solo.ts'
import { TraeSoloBridge } from '../src/solo-bridge.ts'

const credential: TraeCredential = {
  accessToken: 'demo-access-token',
  refreshToken: 'demo-refresh-token',
  userId: 'demo-user-id',
  accountName: 'demo-usr',
  host: 'https://api.trae.cn',
  userRegion: 'CN',
  expiresAtMs: 1_893_456_000_000,
  edition: 'cn',
  source: 'desktop',
}

const identity: TraeIdentity = {
  edition: 'cn',
  machineId: 'demo-machine-id',
  deviceId: 'demo-device-id',
  appVersion: '3.4.38',
  buildVersion: '2.3.122315',
  deviceBrand: 'Demo Brand',
  deviceCpu: 'Intel',
  osVersion: 'Windows 11 Pro',
  platform: 'linux',
}

const echoTool = {
  type: 'function',
  function: {
    name: 'echo',
    description: 'Echo the given text',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
}

const DEMO_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='

const imagePayload: Record<string, unknown> = {
  model: 'deepseek-v4.1-flash',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${DEMO_PNG_BASE64}` } },
    ],
  }],
}

interface CapturedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

function recordingFetch(makeResponse: () => Response, skipV5 = false): { fetchImpl: typeof fetch, requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = []
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    // Tests of the v3 transport isolate it from the preferred v5 endpoint.
    if (skipV5 && url.includes('/api/agent/v5/generate')) {
      return new Response('not found', { status: 404 })
    }
    const headers = new Headers(init?.headers)
    requests.push({
      url,
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === 'string' ? init.body : '',
    })
    return makeResponse()
  }) as typeof fetch
  return { fetchImpl, requests }
}

function agentV3Event(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

function agentV3Response(events: readonly string[]): Response {
  return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } })
}

function agentV3Client(fetchImpl: typeof fetch): TraeSoloUpstreamClient {
  return new TraeSoloUpstreamClient({
    credential: async () => credential,
    identity: async () => identity,
    route: 'solo',
    agentV3: true,
    fetchImpl,
  })
}

function bridgeWith(fetchImpl: typeof fetch): TraeSoloBridge {
  return new TraeSoloBridge(agentV3Client(fetchImpl))
}

function bridgeWithV3Only(fetchImpl: typeof fetch): TraeSoloBridge {
  const wrapped = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/agent/v5/generate')) return new Response('not found', { status: 404 })
    return fetchImpl(input, init)
  }) as typeof fetch
  return new TraeSoloBridge(agentV3Client(wrapped))
}

function decryptAgentV3Body(body: string, pin: string, requestedAt: string): string {
  const baseKey = Buffer.from(
    '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955',
    'hex',
  )
  const blob = Buffer.from(body, 'base64')
  const nonce = blob.subarray(0, 12)
  const ciphertext = blob.subarray(12, blob.length - 16)
  const tag = blob.subarray(blob.length - 16)
  const salt = Buffer.from(pin, 'hex')
  for (let index = 0; index < 8; index += 1) baseKey[index] = (baseKey[index] ?? 0) ^ (salt[index] ?? 0)
  const decipher = createDecipheriv('aes-256-gcm', baseKey, nonce)
  decipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

describe('agent-v3 request body', () => {
  it('encodes the official solo_agent shape and tool declarations', () => {
    const payload: Record<string, unknown> = {
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'hi' },
      ],
      tools: [echoTool],
      reasoning_effort: 'high',
    }
    const body = buildAgentV3TaskBody(payload, 'deepseek-v4.1-flash', credential, identity)
    expect(body['agent_type']).toBe('solo_agent')
    expect(body['function']).toBe('solo_agent')
    expect(body['config_name']).toBe('deepseek-v4.1-flash')
    expect(body['model_name']).toBe('deepseek-v4.1-flash')
    expect(body['mode_type']).toBe(2)
    expect(body['is_solo_mode']).toBe(true)
    expect(body['permission_profile_id']).toBe('auto_approval')
    expect(body['reasoning_effort_level']).toBe('high')
    expect(body['ide_version']).toBe('3.4.38')
    expect(body['conversation_id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(body['session_id']).toMatch(/^[0-9a-f]{24}$/)
    expect(body['extra']).toMatchObject({ auth_token: 'demo-access-token', user_scope: 'marscode' })

    const userInput = body['user_input'] as { messages: Array<{ text_content: string }> }
    expect(userInput.messages).toEqual([{ type: 'text', text_content: 'User: hi' }])
    expect(body['query']).toContain('User: hi')

    const variables = JSON.parse((body['render_context'] as { variables: string }).variables) as Record<string, unknown>
    expect(variables['input']).toBe('User: hi')
    expect(variables['user_input']).toBe('User: hi')
    expect(variables['powered_by']).toBe('deepseek-v4.1-flash')
    expect(variables['custom_agent_prompt']).toBe('You are a helpful assistant.')

    const rawRules = body['raw_rules'] as Array<{ content: string }>
    expect(rawRules[0]?.content).toBe('You are a helpful assistant.')

    const servers = body['mcp_tool_list'] as Array<{ server_name: string, tools: Array<{ name: string, full_label: string }> }>
    expect(servers[0]?.server_name).toBe('client')
    expect(servers[0]?.tools[0]?.name).toBe('echo')
    expect(servers[0]?.tools[0]?.full_label).toBe('client_echo')
    expect(body['mcp_tool_name']).toEqual({ client: ['echo'] })
    expect(body['available_tool_list']).toEqual([
      'client_echo',
      ...Array.from({ length: 15 }, (_, index) => `__trae_client_tool_slot_${index + 1}`),
    ])
  })

  it('pads available_tool_list when no MCP tools are declared', () => {
    const body = buildAgentV3TaskBody({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }, 'deepseek-v4.1-flash', credential, identity)
    expect(body['available_tool_list']).toEqual(Array.from({ length: 16 }, (_, index) => `__trae_client_tool_slot_${index}`))
    expect(body['mcp_tool_list']).toEqual([])
    expect(body['mcp_tool_name']).toEqual({})
  })

  it('normalises draft-3 tool schemas before sending them to agent-v3', () => {
    const payload: Record<string, unknown> = {
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{
        type: 'function',
        function: {
          name: 'read',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', required: true },
              text: { type: 'string' },
            },
          },
        },
      }],
    }
    const body = buildAgentV3TaskBody(payload, 'deepseek-v4.1-flash', credential, identity)
    const servers = body['mcp_tool_list'] as Array<{ tools: Array<{ input_schema: string }> }>
    const schema = JSON.parse(servers[0]?.tools[0]?.input_schema ?? '{}') as Record<string, unknown>
    expect(schema['required']).toEqual(['path'])
    expect(schema['properties']).toMatchObject({
      path: { type: 'string' },
      text: { type: 'string' },
    })
  })

  it('continues from a tool result instead of replaying the call', () => {
    const payload: Record<string, unknown> = {
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Call echo.' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{"text":"hello"}' } }],
        },
        { role: 'tool', tool_call_id: 'call-1', content: 'hello' },
      ],
      tools: [echoTool],
    }
    const body = buildAgentV3TaskBody(payload, 'deepseek-v4.1-flash', credential, identity)
    const userInput = body['user_input'] as { messages: Array<{ text_content: string }> }
    const prompt = userInput.messages[0]?.text_content ?? ''
    expect(prompt).toContain('## Conversation Transcript')
    expect(prompt).toContain('Assistant [tool_call echo(call-1)]: {"text":"hello"}')
    expect(prompt).toContain('Tool(call-1): hello')
    expect(prompt).toContain('Continue directly from the latest tool outputs above.')
  })

  it('encrypts the body so only the request-pin holder can read it', () => {
    const encrypted = encryptAgentV3Body('{"hello":"world"}')
    expect(encrypted.pin).toMatch(/^[0-9a-f]{16}$/)
    expect(encrypted.requestedAt).toMatch(/^\d+$/)
    expect(encrypted.body).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
    expect(decryptAgentV3Body(encrypted.body, encrypted.pin, encrypted.requestedAt)).toBe('{"hello":"world"}')
  })

  it('matches the standard CRC32 vector used by the upload header', () => {
    expect(crc32Hex(Buffer.from('123456789'))).toBe('cbf43926')
  })

  it('numbers multiple current-turn images in upload order', () => {
    const payload: Record<string, unknown> = {
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'compare' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${DEMO_PNG_BASE64}` } },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${DEMO_PNG_BASE64}` } },
      ] }],
    }
    const body = buildAgentV3TaskBody(payload, 'deepseek-v4.1-flash', credential, identity, undefined, ['image-one', 'image-two'])
    const userInput = body['user_input'] as { messages: Array<{ type: string; text_content?: string; image_id?: string }> }
    expect(userInput.messages[0]?.text_content).toContain('[Image #1]')
    expect(userInput.messages[0]?.text_content).toContain('[Image #2]')
    expect(userInput.messages.slice(1)).toEqual([{ type: 'image', image_id: 'image-one' }, { type: 'image', image_id: 'image-two' }])
  })

  it('keeps a long transcript under the 256 KiB user_input ceiling, full text in variables', () => {
    // Trae CN create_agent_task answers HTTP 403 4011 access_rejected [U002] when
    // user_input's JSON exceeds 256 KiB. The transcript must still reach the
    // model through render_context.variables; only the duplicated copies in the
    // request fields user_input / query carry the short tail. The gateway takes
    // the prompt from raw_input / user_input as well as input, so all three
    // variables must stay whole (a trimmed pair drops the head of a long chat).
    const longContext = 'x'.repeat(200_000)
    const fullPrompt = 'User: ' + longContext
    const body = buildAgentV3TaskBody({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: longContext },
      ],
    }, 'deepseek-v4.1-flash', credential, identity)
    const userInput = body['user_input'] as { messages: Array<{ type: string; text_content: string }>; query: string }
    expect(Buffer.byteLength(JSON.stringify(userInput), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    expect(body['query']).toBe(userInput.query)

    const tail = userInput.messages[0]?.text_content ?? ''
    expect(tail).toBe(fullPrompt.slice(-1000))
    expect(userInput.messages[0]?.type).toBe('text')
    expect(JSON.parse(userInput.query)).toEqual([{ type: 'text', data: { content: tail } }])

    const variables = JSON.parse((body['render_context'] as { variables: string }).variables) as Record<string, unknown>
    expect(variables['input']).toBe(fullPrompt)
    expect(variables['raw_input']).toBe(fullPrompt)
    expect(variables['user_input']).toBe(fullPrompt)
    expect((body['raw_rules'] as Array<{ content: string }>)[0]?.content).toBe('You are a helpful assistant.')
  })

  it('does not shorten a transcript that already fits the 256 KiB user_input ceiling', () => {
    const shortContext = 'y'.repeat(130_000)
    const fullPrompt = 'User: ' + shortContext
    const body = buildAgentV3TaskBody({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: shortContext }],
    }, 'deepseek-v4.1-flash', credential, identity)
    const userInput = body['user_input'] as { messages: Array<{ text_content: string }>; query: string }
    expect(Buffer.byteLength(JSON.stringify(userInput), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    expect(userInput.messages[0]?.text_content).toBe(fullPrompt)
    expect(JSON.parse(userInput.query)).toEqual([{ type: 'text', data: { content: fullPrompt } }])
    const variables = JSON.parse((body['render_context'] as { variables: string }).variables) as Record<string, unknown>
    expect(variables['input']).toBe(fullPrompt)
    expect(variables['raw_input']).toBe(fullPrompt)
  })

  it('cuts the short tail without splitting a surrogate pair', () => {
    // 999 code units after the emoji's low surrogate, so a naive slice(-1000)
    // of the 256 KiB overflow path would start on that lone low surrogate.
    const longContext = 'a'.repeat(140_000) + '\u{1F600}' + 'b'.repeat(999)
    const body = buildAgentV3TaskBody({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: longContext }],
    }, 'deepseek-v4.1-flash', credential, identity)
    const userInput = body['user_input'] as { messages: Array<{ text_content: string }> }
    expect(Buffer.byteLength(JSON.stringify(userInput), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    const tail = userInput.messages[0]?.text_content ?? ''
    expect(tail).toBe('b'.repeat(999))
  })

  it('keeps the tool-result transcript shape while shrinking over the ceiling', () => {
    const toolOutput = 'line of output\n'.repeat(20_000)
    const body = buildAgentV3TaskBody({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: 'Call echo.' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{"text":"hello"}' } }],
        },
        { role: 'tool', tool_call_id: 'call-1', content: toolOutput },
      ],
      tools: [echoTool],
    }, 'deepseek-v4.1-flash', credential, identity)
    const userInput = body['user_input'] as { messages: Array<{ text_content: string }>; query: string }
    expect(Buffer.byteLength(JSON.stringify(userInput), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    const variables = JSON.parse((body['render_context'] as { variables: string }).variables) as Record<string, unknown>
    const full = String(variables['input'] ?? '')
    expect(full).toContain('## Conversation Transcript')
    expect(full).toContain('Tool(call-1): line of output')
    expect(full).toContain('Continue directly from the latest tool outputs above.')
    expect(userInput.messages[0]?.text_content).toBe(full.slice(-1000))
    expect(variables['raw_input']).toBe(full)
    expect(variables['user_input']).toBe(full)
  })

  it('keeps current-turn images in upload order when an overflowing turn is trimmed', () => {
    const longContext = 'z'.repeat(200_000)
    const payload: Record<string, unknown> = {
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: longContext }],
    }
    const body = buildAgentV3TaskBody(payload, 'deepseek-v4.1-flash', credential, identity, undefined, ['image-one', 'image-two'])
    const userInput = body['user_input'] as {
      messages: Array<{ type: string; text_content?: string; image_id?: string }>
      query: string
    }
    expect(Buffer.byteLength(JSON.stringify(userInput), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    const fullPrompt = 'User: ' + longContext
    const tail = fullPrompt.slice(-1000)
    expect(userInput.messages).toEqual([
      { type: 'text', text_content: tail },
      { type: 'image', image_id: 'image-one' },
      { type: 'image', image_id: 'image-two' },
    ])
    expect(JSON.parse(userInput.query)).toEqual([
      { type: 'text', data: { content: tail } },
      { type: 'image', data: { image_id: 'image-one' } },
      { type: 'image', data: { image_id: 'image-two' } },
    ])
    expect(body['query']).toBe(userInput.query)
    const variables = JSON.parse((body['render_context'] as { variables: string }).variables) as Record<string, unknown>
    expect(variables['input']).toBe(fullPrompt)
    expect(variables['raw_input']).toBe(fullPrompt)
    expect(variables['user_input']).toBe(fullPrompt)
  })

  it('throws explicitly when current-turn image entries alone exceed the ceiling', () => {
    const manyImages = Array.from({ length: 4000 }, (_, index) => `image-${index}`)
    const payload: Record<string, unknown> = {
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'look' }],
    }
    expect(() => buildAgentV3TaskBody(payload, 'deepseek-v4.1-flash', credential, identity, undefined, manyImages))
      .toThrow('agent-v3 user_input exceeds 256 KiB even with the short tail')
  })

  it('leaves user_input untouched at exactly 256 KiB and trims once it is over', () => {
    const build = (length: number): Record<string, unknown> => buildAgentV3TaskBody({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'x'.repeat(length) }],
    }, 'deepseek-v4.1-flash', credential, identity)

    // One user message, no images: the serialized user_input is 152 + 2 * length
    // bytes (the prompt is stored once in text_content and once in query).
    // 130,996 x's therefore land on exactly 262,144 bytes, which must pass whole.
    const atLimitPrompt = 'User: ' + 'x'.repeat(130_996)
    const atLimit = build(130_996)
    const exactInput = atLimit['user_input'] as { messages: Array<{ text_content?: string }>; query: string }
    expect(Buffer.byteLength(JSON.stringify(exactInput), 'utf8')).toBe(256 * 1024)
    expect(exactInput.messages[0]?.text_content).toBe(atLimitPrompt)
    expect(JSON.parse(exactInput.query)).toEqual([{ type: 'text', data: { content: atLimitPrompt } }])

    // One more character is duplicated in both copies, so it lands on 262,146.
    const overPrompt = 'User: ' + 'x'.repeat(130_997)
    const over = build(130_997)
    const trimmedInput = over['user_input'] as { messages: Array<{ text_content?: string }>; query: string }
    expect(Buffer.byteLength(JSON.stringify(trimmedInput), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    expect(trimmedInput.messages[0]?.text_content).toBe(overPrompt.slice(-1000))
    expect(over['query']).toBe(trimmedInput.query)
    const variables = JSON.parse((over['render_context'] as { variables: string }).variables) as Record<string, unknown>
    expect(variables['input']).toBe(overPrompt)
    expect(variables['raw_input']).toBe(overPrompt)
    expect(variables['user_input']).toBe(overPrompt)
  })

  it('forwards metadata so session usage backfill keeps working', async () => {
    const response = translateAgentV3Response(agentV3Response([
      agentV3Event('metadata', { session_id: 'session-demo' }),
      agentV3Event('thought', { thought: 'pong' }),
      agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
    ]), new Set<string>())
    const text = await response.text()
    expect(text).toContain('event: metadata')
    expect(text).toContain('session-demo')
  })
})

describe('agent-v3 through TraeSoloBridge', () => {
  it('posts to create_agent_task and converts the answer to OpenAI SSE', async () => {
    const { fetchImpl, requests } = recordingFetch(() => agentV3Response([
      agentV3Event('agent_identity', { agent_type: 'solo_agent', agent_id: 'solo_agent', agent_name: 'SOLO', agent_run_id: 'run-demo' }),
      agentV3Event('task_created', { task_id: 'task-demo', agent_run_id: 'run-demo' }),
      agentV3Event('thought', { thought: 'pong' }),
      agentV3Event('token_usage', { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }),
      agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('"content":"pong"')
    expect(text).toContain('"finish_reason":"stop"')
    expect(text).toContain('data: [DONE]')

    const request = requests[0]
    expect(request?.url).toBe('https://api5-normal.mchost.guru/api/agent/v3/create_agent_task')
    expect(request?.headers['authorization']).toBe('Cloud-IDE-JWT demo-access-token')
    expect(request?.headers['x-plugin-channel']).toBe('stable_cn')
    expect(request?.headers['x-harness']).toBe('1')
    expect(request?.headers['x-app-version']).toBe('3.4.38')
    expect(request?.headers['x-app-version-code']).toBe('20261124')
    expect(request?.headers['user-agent']).toBe('TraeClient/TTNet')
    expect(request?.headers['x-request-pin']).toMatch(/^[0-9a-f]{16}$/)
    expect(request?.headers['x-requested-at']).toMatch(/^\d+$/)
    expect(request?.body).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
    const sent = JSON.parse(decryptAgentV3Body(
      request?.body ?? '',
      request?.headers['x-request-pin'] ?? '',
      request?.headers['x-requested-at'] ?? '',
    )) as Record<string, unknown>
    expect(sent['agent_type']).toBe('solo_agent')
    expect(sent['config_name']).toBe('deepseek-v4.1-flash')
  })

  it('unwraps run_mcp into the declared OpenAI tool call', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([
      agentV3Event('thought', { thought: '', reasoning_content: 'need the echo tool' }),
      agentV3Event('tool_call', {
        toolcall_id: 'call-demo',
        tool_name: 'run_mcp',
        arguments: '{"server_name":"client","tool_name":"client_echo","args":{"text":"hello"}}',
        require_local_execution: true,
      }),
      agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'echo hello' }],
      tools: [echoTool],
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('"name":"echo"')
    expect(text).toContain('"arguments":"{\\"text\\":\\"hello\\"}"')
    expect(text).toContain('"finish_reason":"tool_calls"')
  })

  it('drops placeholder and undeclared tool calls instead of executing them', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([
      agentV3Event('thought', { thought: 'pong' }),
      agentV3Event('tool_call', { toolcall_id: 'call-slot', tool_name: '__trae_client_tool_slot_0', arguments: '{}' }),
      agentV3Event('tool_call', { toolcall_id: 'call-unknown', tool_name: 'not_declared', arguments: '{}' }),
      agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }], tools: [echoTool],
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).not.toContain('tool_calls')
    expect(text).not.toContain('__trae_client_tool_slot')
    expect(text).not.toContain('not_declared')
  })

  it('keeps the upstream 4011 classification across the bridge', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([
      agentV3Event('error', { code: 4011, message: 'rate limited' }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
  })

  it('maps an SSE 1001 refusal to authentication', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([
      agentV3Event('error', { code: 1001, message: 'not able to authenticate you' }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 401, kind: 'authentication' })
  })

  it('merges cumulative tool-argument fragments without duplicating text', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([
      agentV3Event('tool_call', { toolcall_id: 'call-demo', tool_name: 'client_echo', arguments: { text: 'hel' } }),
      agentV3Event('tool_call', { toolcall_id: 'call-demo', tool_name: 'client_echo', arguments: { text: 'hello' } }),
      agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'echo hello' }], tools: [echoTool],
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('"arguments":"{\\"text\\":\\"hello\\"}"')
  })

  it('preserves a hard length finish reason even when tool calls were seen', async () => {
    const response = translateAgentV3Response(agentV3Response([
      agentV3Event('tool_call', { toolcall_id: 'call-demo', tool_name: 'client_echo', arguments: '{"text":"hel' }),
      agentV3Event('turn_completion', { finish_reason: 'length', task_completion: false }),
    ]), new Set(['echo']))
    const text = await response.text()
    expect(text).toContain('"finish_reason":"length"')
    expect(text).not.toContain('"finish_reason":"tool_calls"')
  })

  it('preserves a network_error finish reason', async () => {
    const response = translateAgentV3Response(agentV3Response([
      agentV3Event('thought', { thought: 'partial' }),
      agentV3Event('turn_completion', { finish_reason: 'network_error', task_completion: false }),
    ]), new Set<string>())
    const text = await response.text()
    expect(text).toContain('"finish_reason":"network_error"')
  })

  it('reports an incomplete agent-v3 terminal as a retryable server failure', async () => {
    const { fetchImpl, requests } = recordingFetch(() => agentV3Response([
      agentV3Event('turn_completion', { finish_reason: 'length', task_completion: false }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 502, kind: 'server' })
    expect(requests).toHaveLength(2)
    const wire = (index: number): Record<string, any> => JSON.parse(decryptAgentV3Body(
      requests[index]?.body ?? '', requests[index]?.headers['x-request-pin'] ?? '', requests[index]?.headers['x-requested-at'] ?? '',
    ))
    const firstWire = wire(0)
    const secondWire = wire(1)
    delete firstWire['session_id']
    delete secondWire['session_id']
    delete firstWire['user_input']['id']
    delete secondWire['user_input']['id']
    expect(secondWire).toEqual(firstWire)
    if (!result.ok) {
      expect(result.message).toContain('finish_reason=length')
      expect(result.message).toContain('task_completion=false')
      expect(result.message).toContain('Trae returned an incomplete response')
    }
  })

  it('silently retries one incomplete agent-v3 response with the exact same prepared body', async () => {
    const bodies: string[] = []
    const pins: string[] = []
    const times: string[] = []
    const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      bodies.push(String(init?.body ?? ''))
      pins.push(new Headers(init?.headers).get('x-request-pin') ?? '')
      times.push(new Headers(init?.headers).get('x-requested-at') ?? '')
      return bodies.length === 1
        ? agentV3Response([agentV3Event('turn_completion', { finish_reason: 'length', task_completion: false })])
        : agentV3Response([
          agentV3Event('thought', { thought: 'pong' }),
          agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
        ])
    }) as typeof fetch
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(await result.response.text()).toContain('pong')
    expect(bodies).toHaveLength(2)
    const firstWire = JSON.parse(decryptAgentV3Body(bodies[0]!, pins[0]!, times[0]!)) as Record<string, any>
    const secondWire = JSON.parse(decryptAgentV3Body(bodies[1]!, pins[1]!, times[1]!)) as Record<string, any>
    delete firstWire['session_id']
    delete secondWire['session_id']
    delete firstWire['user_input']['id']
    delete secondWire['user_input']['id']
    expect(secondWire).toEqual(firstWire)
  })

  it('does not retry an incomplete response a second time when the retry is rate-limited', async () => {
    const bodies: string[] = []
    const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      bodies.push(String(init?.body ?? ''))
      return bodies.length === 1
        ? agentV3Response([agentV3Event('turn_completion', { finish_reason: 'length', task_completion: false })])
        : new Response(JSON.stringify({ code: 4011, message: 'rate limited' }), { status: 429 })
    }) as typeof fetch
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
    expect(bodies).toHaveLength(2)
  })

  it('keeps the incomplete terminal details when reasoning already opened the stream', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([
      agentV3Event('thought', { thought: '', reasoning_content: 'planning the next step' }),
      agentV3Event('turn_completion', { finish_reason: 'length', task_completion: false }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const failure = await result.response.text().then(() => undefined, error => error)
    expect(failure).toMatchObject({
      name: 'TraeStreamFailure', kind: 'server', status: 502,
      message: expect.stringContaining('finish_reason=length'),
    })
    expect(failure).toMatchObject({ message: expect.stringContaining('task_completion=false') })
  })

  it('does not retry an empty content-filter terminal as a server failure', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([
      agentV3Event('turn_completion', { finish_reason: 'content_filter', task_completion: false }),
    ]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 400, kind: 'client' })
  })

  it('reports an empty stream without a terminal event as unknown', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([]))
    const result = await bridgeWithV3Only(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 502, kind: 'server', message: expect.stringContaining('finish_reason=unknown') })
  })
})

describe('agent-v3 fallbacks and errors', () => {
  it('uploads current-turn images and includes their image ids in the task body', async () => {
    const requests: CapturedRequest[] = []
    let stage = 0
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      requests.push({ url, method: init?.method ?? 'GET', headers: Object.fromEntries(headers.entries()), body: typeof init?.body === 'string' ? init.body : '' })
      stage += 1
      if (stage === 1) return new Response(JSON.stringify({ data: { session_key: 'session-demo', store_infos: [{ auth: 'upload-auth', store_uri: 'images/demo.png' }], upload_hosts: ['upload.example.com'] } }), { status: 200 })
      if (stage === 2) {
        const uploaded = new Uint8Array((init?.body as ArrayBuffer) ?? new ArrayBuffer(0))
        expect(Buffer.from(uploaded).equals(Buffer.from(DEMO_PNG_BASE64, 'base64'))).toBe(true)
        return new Response('', { status: 200 })
      }
      if (stage === 3) return new Response(JSON.stringify({ data: { override_resource_id: 'image-demo' } }), { status: 200 })
      return agentV3Response([agentV3Event('thought', { thought: 'pong' }), agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true })])
    }) as typeof fetch
    const client: TraeAgentV3Client = {
      options: { credential: async () => credential, identity: async () => identity, route: 'solo' },
      fetchImpl,
    }
    const result = await runTraeAgentV3Chat(client, JSON.stringify(imagePayload), undefined, 'deepseek-v4.1-flash')
    if (result === undefined) throw new Error('expected agent-v3 result')
    expect(result.ok).toBe(true)
    expect(requests.map(request => request.method)).toEqual(['POST', 'PUT', 'POST', 'POST'])
    expect(requests[0]?.url).toContain('/api/ide/v1/get_resource_upload_url')
    expect(requests[1]?.headers['content-crc32']).toMatch(/^[0-9a-f]{8}$/)
    expect(requests[2]?.url).toContain('/api/ide/v1/commit_resource_upload_result')
    const sent = JSON.parse(decryptAgentV3Body(
      requests[3]?.body ?? '',
      requests[3]?.headers['x-request-pin'] ?? '',
      requests[3]?.headers['x-requested-at'] ?? '',
    )) as { user_input: { messages: Array<{ type: string; image_id?: string }> }; query: string }
    expect(sent.user_input.messages).toContainEqual({ type: 'image', image_id: 'image-demo' })
    expect(sent.query).toContain('image-demo')
  })

  it('rejects a mislabelled image before making any network request', async () => {
    const { fetchImpl, requests } = recordingFetch(() => agentV3Response([]))
    const client: TraeAgentV3Client = { options: { credential: async () => credential, identity: async () => identity, route: 'solo' }, fetchImpl }
    const result = await runTraeAgentV3Chat(client, JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
    }))
    expect(result).toMatchObject({ ok: false, status: 400, kind: 'client' })
    expect(requests).toHaveLength(0)
  })

  it('does not re-upload historical images on a tool-result continuation', async () => {
    const { fetchImpl, requests } = recordingFetch(() => agentV3Response([
      agentV3Event('thought', { thought: 'pong' }), agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
    ]))
    const client: TraeAgentV3Client = { options: { credential: async () => credential, identity: async () => identity, route: 'solo' }, fetchImpl }
    const result = await runTraeAgentV3Chat(client, JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${DEMO_PNG_BASE64}` } }] },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call-demo', type: 'function', function: { name: 'echo', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call-demo', content: 'done' },
      ],
      tools: [echoTool],
    }))
    expect(result).toMatchObject({ ok: true })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toContain('/api/agent/v3/create_agent_task')
  })

  it('maps an upload 429 to a retryable soft-rate failure', async () => {
    let stage = 0
    const fetchImpl = (async (): Promise<Response> => {
      stage += 1
      if (stage === 1) return new Response(JSON.stringify({ data: { session_key: 's', store_infos: [{ auth: 'a', store_uri: 'images/demo.png' }], upload_hosts: ['upload.example.com'] } }), { status: 200 })
      return new Response('slow down', { status: 429 })
    }) as typeof fetch
    const rateCredential: TraeCredential = { ...credential, userId: 'rate-demo-user' }
    const client: TraeAgentV3Client = { options: { credential: async () => rateCredential, identity: async () => identity, route: 'solo' }, fetchImpl }
    const result = await runTraeAgentV3Chat(client, JSON.stringify(imagePayload))
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
  })

  it('caches uploaded images per canonical account identity', async () => {
    let uploadUrlCalls = 0
    let taskCalls = 0
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/ide/v1/get_resource_upload_url')) {
        uploadUrlCalls += 1
        return new Response(JSON.stringify({ data: { session_key: 's', store_infos: [{ auth: 'a', store_uri: 'images/demo.png' }], upload_hosts: ['upload.example.com'] } }), { status: 200 })
      }
      if (url.includes('/api/ide/v1/commit_resource_upload_result')) return new Response(JSON.stringify({ data: { override_resource_id: 'image-cache-demo' } }), { status: 200 })
      if (url.startsWith('https://upload.example.com/')) return new Response('', { status: 200 })
      taskCalls += 1
      return agentV3Response([agentV3Event('thought', { thought: 'pong' }), agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true })])
    }) as typeof fetch
    const cachedCredential: TraeCredential = { ...credential, userId: 'cache-demo-user' }
    const client: TraeAgentV3Client = { options: { credential: async () => cachedCredential, identity: async () => identity, route: 'solo' }, fetchImpl }
    await runTraeAgentV3Chat(client, JSON.stringify(imagePayload))
    await runTraeAgentV3Chat(client, JSON.stringify(imagePayload))
    expect(uploadUrlCalls).toBe(1)
    expect(taskCalls).toBe(2)
  })

  it('leaves non-CN credentials on the existing route', async () => {
    const foreign: TraeCredential = {
      ...credential,
      host: 'https://coresg-normal.trae.ai',
      userRegion: 'SG',
      edition: 'sg',
    }
    const { fetchImpl, requests } = recordingFetch(() => agentV3Response([]))
    const client: TraeAgentV3Client = {
      options: { credential: async () => foreign, identity: async () => identity, route: 'solo' },
      fetchImpl,
    }
    const result = await runTraeAgentV3Chat(
      client,
      JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
      undefined,
      'deepseek-v4.1-flash',
    )
    expect(result).toBeUndefined()
    expect(requests).toHaveLength(0)
  })

  it('maps an HTTP 429 to a soft-rate failure', async () => {
    const { fetchImpl } = recordingFetch(() => new Response('rate limited', { status: 429 }))
    const client: TraeAgentV3Client = {
      options: { credential: async () => credential, identity: async () => identity, route: 'solo' },
      fetchImpl,
    }
    const result = await runTraeAgentV3Chat(
      client,
      JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
      undefined,
      'deepseek-v4.1-flash',
    )
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
  })

  it('does not misclassify HTTP 403 access_rejected as a rejected login', async () => {
    const { fetchImpl } = recordingFetch(() => new Response(
      JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    ))
    const client: TraeAgentV3Client = {
      options: { credential: async () => credential, identity: async () => identity, route: 'solo' },
      fetchImpl,
    }
    const result = await runTraeAgentV3Chat(
      client,
      JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
      undefined,
      'deepseek-v4.1-flash',
    )
    // 403 + 4011/access_rejected [U002] is a route-level refusal: hand the
    // request back to the legacy SOLO transport instead of failing the turn.
    expect(result).toBeUndefined()
  })

  it('maps a non-2xx 1001 refusal to authentication', async () => {
    const { fetchImpl } = recordingFetch(() => new Response(
      JSON.stringify({ code: 1001, message: 'not able to authenticate you' }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    ))
    const client: TraeAgentV3Client = {
      options: { credential: async () => credential, identity: async () => identity, route: 'solo' },
      fetchImpl,
    }
    const result = await runTraeAgentV3Chat(
      client,
      JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
      undefined,
      'deepseek-v4.1-flash',
    )
    expect(result).toMatchObject({ ok: false, status: 401, kind: 'authentication' })
  })

  it('falls back through the legacy SOLO transport when agent-v3 rejects with 4011', async () => {
    const calls: string[] = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      if (url.includes('/api/agent/v5/generate')) {
        return new Response('not found', { status: 404 })
      }
      if (url.includes('/api/agent/v3/create_agent_task')) {
        return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), {
          status: 403, headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('event: output\ndata: {"response":"legacy-pong"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch
    const client = agentV3Client(fetchImpl)
    const result = await client.chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'ping' }],
    }))
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(3)
    expect(calls[0]).toContain('/api/agent/v5/generate')
    expect(calls[1]).toContain('/api/agent/v3/create_agent_task')
    expect(calls[2]).toContain('/api/agent/v3/llm_utils_chat')
  })

  it('falls back to agent-v3 when agent-v5 rejects the same credential with 403 U002', async () => {
    const calls: string[] = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      if (url.includes('/api/agent/v5/generate')) {
        return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
      }
      return agentV3Response([
        agentV3Event('thought', { thought: 'v3-pong' }),
        agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
      ])
    }) as typeof fetch
    const result = await new TraeSoloBridge(agentV3Client(fetchImpl)).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'ping' }],
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(await result.response.text()).toContain('v3-pong')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('/api/agent/v5/generate')
    expect(calls[1]).toContain('/api/agent/v3/create_agent_task')
  })

  it('reports soft_rate only after v5, v3 and legacy all reject with U002', async () => {
    const calls: string[] = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      return new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })
    }) as typeof fetch
    const result = await new TraeSoloBridge(agentV3Client(fetchImpl)).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'ping' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
    expect(calls).toHaveLength(3)
    expect(calls[0]).toContain('/api/agent/v5/generate')
    expect(calls[1]).toContain('/api/agent/v3/create_agent_task')
    expect(calls[2]).toContain('/api/agent/v3/llm_utils_chat')
  })

  it('does not replay an honest v5 429 through v3 or legacy', async () => {
    const calls: string[] = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      return new Response(JSON.stringify({ code: 4011, message: 'rate limited' }), { status: 429 })
    }) as typeof fetch
    const result = await new TraeSoloBridge(agentV3Client(fetchImpl)).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'ping' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('/api/agent/v5/generate')
  })

  it('sends X-Helios and X-Medusa and >= 10 available_tool_list entries for admission', async () => {
    const { fetchImpl, requests } = recordingFetch(() => agentV3Response([
      agentV3Event('thought', { thought: 'pong' }), agentV3Event('turn_completion', { finish_reason: 'stop', task_completion: true }),
    ]))
    const client: TraeAgentV3Client = { options: { credential: async () => credential, identity: async () => identity, route: 'solo' }, fetchImpl }
    const result = await runTraeAgentV3Chat(client, JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: true })
    const headers = requests[0]?.headers ?? {}
    expect(headers['x-helios']).toBe('1')
    expect(headers['x-medusa']).toBe('1')
    const sent = JSON.parse(decryptAgentV3Body(
      requests[0]?.body ?? '', requests[0]?.headers['x-request-pin'] ?? '', requests[0]?.headers['x-requested-at'] ?? '',
    )) as { available_tool_list: string[] }
    expect(Array.isArray(sent.available_tool_list)).toBe(true)
    expect(sent.available_tool_list.length).toBeGreaterThanOrEqual(10)
  })

  it('keeps an honest 429 rate limit as a failure result (no legacy replay)', async () => {
    const { fetchImpl } = recordingFetch(() => new Response(
      JSON.stringify({ code: 9999, message: 'rate limit exceeded' }),
      { status: 429, headers: { 'content-type': 'application/json' } },
    ))
    const client: TraeAgentV3Client = {
      options: { credential: async () => credential, identity: async () => identity, route: 'solo' },
      fetchImpl,
    }
    const result = await runTraeAgentV3Chat(
      client,
      JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    )
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
  })

  it('keeps a raw 403 access_rejected probe in the rate-limited bucket', () => {
    expect(classifyProbeResult({
      ok: false,
      status: 403,
      kind: 'client',
      message: '{"code":4011,"message":"access_rejected [U002]"}',
    }, false)).toMatchObject({ verdict: 'rate_limited' })
  })

  it('classifies a streamed 1001 probe as authentication', () => {
    expect(classifyProbeError('Trae refused the request · Trae code 1001 · upstream: not able to authenticate you'))
      .toMatchObject({ verdict: 'auth' })
  })
})
