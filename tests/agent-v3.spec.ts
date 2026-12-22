/**
 * Issue #142: CN accounts can get `4011 soft_rate` from the `llm_utils_chat`
 * helper while the official client's main conversation still works. The
 * official client uses `/api/agent/v3/create_agent_task`; these tests pin the
 * request body, encryption, SSE translation and the bridge hand-off without
 * contacting Trae.
 */
import { createDecipheriv } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  AgentV3UnsupportedImageError,
  buildAgentV3TaskBody,
  encryptAgentV3Body,
  runTraeAgentV3Chat,
} from '../src/agent-v3.ts'
import type { TraeAgentV3Client } from '../src/agent-v3.ts'
import type { TraeCredential } from '../src/auth.ts'
import type { TraeIdentity } from '../src/identity.ts'
import { TraeSoloUpstreamClient } from '../src/solo.ts'
import { TraeSoloBridge } from '../src/solo-bridge.ts'

const credential: TraeCredential = {
  accessToken: 'demo-access-token',
  refreshToken: 'demo-refresh-token',
  userId: '1234567890123456',
  accountName: 'Demo User',
  host: 'https://api.trae.cn',
  userRegion: 'CN',
  expiresAtMs: 1_893_456_000_000,
  edition: 'cn',
  source: 'desktop',
}

const identity: TraeIdentity = {
  edition: 'cn',
  machineId: 'a'.repeat(64),
  deviceId: '1234567890123456',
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

const imagePayload: Record<string, unknown> = {
  model: 'deepseek-v4.1-flash',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ],
  }],
}

interface CapturedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

function recordingFetch(makeResponse: () => Response): { fetchImpl: typeof fetch, requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = []
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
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
    expect(body['available_tool_list']).toEqual(['client_echo'])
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
    const result = await bridgeWith(fetchImpl).chatStream(JSON.stringify({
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
    const result = await bridgeWith(fetchImpl).chatStream(JSON.stringify({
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

  it('keeps the upstream 4011 classification across the bridge', async () => {
    const { fetchImpl } = recordingFetch(() => agentV3Response([
      agentV3Event('error', { code: 4011, message: 'rate limited' }),
    ]))
    const result = await bridgeWith(fetchImpl).chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
  })
})

describe('agent-v3 fallbacks and errors', () => {
  it('falls back when the current turn carries an image', async () => {
    expect(() => buildAgentV3TaskBody(imagePayload, 'deepseek-v4.1-flash', credential, identity))
      .toThrow(AgentV3UnsupportedImageError)
    const { fetchImpl, requests } = recordingFetch(() => agentV3Response([]))
    const client: TraeAgentV3Client = {
      options: { credential: async () => credential, identity: async () => identity, route: 'solo' },
      fetchImpl,
    }
    const result = await runTraeAgentV3Chat(client, JSON.stringify(imagePayload), undefined, 'deepseek-v4.1-flash')
    expect(result).toBeUndefined()
    expect(requests).toHaveLength(0)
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
})
