/**
 * Trae CN agent-v5 (`/api/agent/v5/generate`) transport.
 *
 * The official 3.4.44 client chats on v5 with a masticate AES-256-GCM sealed
 * body; the older v3 endpoints (`create_agent_task`, `llm_utils_chat`) answer
 * third-party clients with 403 + `4011 access_rejected [U002]` (measured
 * 2026-12-26..27, and live on this workspace's account while v5 answered 200
 * in 1.7s on the same token).
 *
 * Fixtures here use fake credentials only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildAgentV5Body,
  buildAgentV5Headers,
  runTraeAgentV5Chat,
  sealAgentV5Body,
  unsealAgentV5BodyForTest,
} from '../src/agent-v5.ts'
import type { TraeCredential } from '../src/auth.ts'
import type { TraeIdentity } from '../src/identity.ts'

const credential: TraeCredential = {
  accessToken: 'demo-access-token',
  refreshToken: 'demo-refresh-token',
  userId: '100000000000000001',
  host: 'https://api.trae.cn',
  userRegion: 'CN',
  expiresAtMs: Date.now() + 3_600_000,
  edition: 'cn',
  source: 'dsh',
}

const identity: TraeIdentity = {
  edition: 'cn',
  deviceId: '100000000000001',
  machineId: 'a'.repeat(64),
  platform: 'win32',
}

function sse(frames: string[]): Response {
  return new Response(frames.map(frame => `data: ${frame}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function agentV3ishEvent(name: string, data: unknown): string {
  return JSON.stringify({ event: name, ...(data as Record<string, unknown>) })
}

async function readSsePayload(response: Response): Promise<string> {
  return await response.text()
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('agent-v5 wire format', () => {
  it('seals and unseals AES-256-GCM bodies with x-request-pin and x-requested-at AAD', () => {
    const sealed = sealAgentV5Body('{"hello":"world"}')
    expect(sealed.pin).toMatch(/^[0-9a-f]{16}$/)
    expect(sealed.requestedAt).toMatch(/^\d+$/)
    expect(sealed.body).not.toContain('world')
    expect(unsealAgentV5BodyForTest(sealed.body, sealed.pin, sealed.requestedAt)).toBe('{"hello":"world"}')
  })

  it('sends official 3.4.44 client headers without legacy harness-only fields', () => {
    const headers = buildAgentV5Headers(credential, identity, { body: 'x', pin: '00'.repeat(8), requestedAt: '1700000000' })
    expect(headers['Authorization']).toBe('Cloud-IDE-JWT demo-access-token')
    expect(headers['x-app-version']).toBe('3.4.44')
    expect(headers['x-app-version-code']).toBe('20261222')
    expect(headers['x-ide-version-code']).toBe('20261222')
    expect(headers['x-device-id']).toBe(identity.deviceId)
    expect(headers['x-request-pin']).toBe('00'.repeat(8))
  })

  it('builds a solo_agent v5 body carrying the user prompt and client MCP tools', () => {
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Hello from demo' }],
      tools: [{ type: 'function', function: { name: 'read_file', description: 'Read', parameters: { type: 'object' } } }],
    }, 'deepseek-v4.1-flash', credential, identity, [])
    const rc = body['run_context'] as Record<string, unknown>
    const agent = rc['agent'] as Record<string, unknown>
    expect(agent['model_name']).toBe('deepseek-v4.1-flash')
    expect(agent['agent_type']).toBe('solo_agent')
    const cap = rc['capabilities'] as Record<string, unknown>
    expect(cap['available_tool_list']).toEqual(['ToolSearch', 'DeferExecuteTool'])
    const input = body['input'] as Record<string, unknown>
    const um = input['user_message'] as Record<string, unknown>
    const msgs = um['messages'] as Array<Record<string, unknown>>
    expect(JSON.stringify(msgs)).toContain('Hello from demo')
    // Every random id is filled, no PLACEHOLDER left.
    expect(JSON.stringify(body)).not.toContain('PLACEHOLDER')
  })

  it('trims an oversized conversation under the v5 compaction budget while keeping system, first task and latest tail', () => {
    const longBlock = '详细说明文本段落。'.repeat(2500) // ~10k CJK chars per message
    const messages = [
      { role: 'system', content: 'SYSTEM_RULE_MARKER' },
      { role: 'user', content: 'FIRST_TASK_MARKER ' + longBlock },
      ...Array.from({ length: 30 }, (_, i) => ({ role: 'user', content: `MSG_${i}_` + longBlock })),
      { role: 'user', content: 'LATEST_USER_MARKER' },
    ]
    const body = buildAgentV5Body({ model: 'kimi-k3.2-flash', messages }, 'kimi-k3.2-flash', credential, identity, [])
    const input = body['input'] as Record<string, unknown>
    const um = input['user_message'] as Record<string, unknown>
    const text = String((um['messages'] as Array<Record<string, unknown>>)[0]?.['text_content'] ?? '')
    // Well below the ~190k-token compaction cliff (~0.6 token per CJK char).
    expect(text.length).toBeLessThan(320_000)
    expect(text).toContain('SYSTEM_RULE_MARKER')
    expect(text).toContain('FIRST_TASK_MARKER')
    expect(text).toContain('LATEST_USER_MARKER')
    expect(text).toContain('Earlier messages were omitted')
  })
})

describe('runTraeAgentV5Chat', () => {
  function clientWithFetch(fetchImpl: typeof fetch) {
    return {
      fetchImpl,
      options: {
        credential: async () => credential,
        identity: async () => identity,
        route: 'solo' as const,
      },
    }
  }

  it('streams text and usage from v5 events translated to the plugin SSE format', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('output_text_delta', { delta: 'OK' }),
      agentV3ishEvent('token_usage', { prompt_tokens: 5, completion_tokens: 1 }),
      agentV3ishEvent('request_completion', { status: 'completed' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Reply OK' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"response":"OK"')
    expect(text).toContain('"finish_reason":"stop"')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const callUrl = String(vi.mocked(fetchImpl).mock.calls[0]?.[0])
    expect(callUrl).toBe('https://trae-api-cn.mchost.guru/api/agent/v5/generate')
  })

  it('unwraps DeferExecuteTool calls into declared client tool calls', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo ' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: 'hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Run echo hi' }],
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"name":"bash"')
    expect(text).toContain('echo hi')
    expect(text).not.toContain('DeferExecuteTool')
    expect(text).toContain('"finish_reason":"tool_calls"')
  })

  it('follows ToolSearch rounds internally and answers the next round with context_id', async () => {
    const calls: Array<{ url: string, body: string, headers: Record<string, string> }> = []
    const responses = [
      new Response([
        `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_demo_1' })}`,
        `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_1' } })}`,
        `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'ts1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
        `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
      ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      sse([
        agentV3ishEvent('output_text_delta', { delta: 'done' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
      ]),
    ]
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Use bash' }],
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"response":"done"')
    expect(calls).toHaveLength(2)
    const secondPlain = JSON.parse(unsealAgentV5BodyForTest(
      calls[1]!.body,
      calls[1]!.headers['x-request-pin'] ?? '',
      calls[1]!.headers['x-requested-at'] ?? '',
    )) as Record<string, unknown>
    expect(secondPlain['context_id']).toBe('ctx_demo_1')
    expect(secondPlain['history_id_list']).toEqual(['hist_1'])
    expect(JSON.stringify(secondPlain['input'])).toContain('bash')
  })

  it('returns soft_rate on 4011/4019/402 and never loops on an honest 429', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, kind: 'soft_rate' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('retries a stream-level 4026 compaction refusal once with a smaller budget before any output is emitted', async () => {
    const bodies: string[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''))
      if (bodies.length === 1) {
        return new Response(`event: error\ndata: ${JSON.stringify({ code: 4026, message: 'no consumed history prefix available for compaction' })}\n\n`, {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        })
      }
      return sse([
        agentV3ishEvent('output_text_delta', { delta: 'recovered' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
      ])
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Hello' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"response":"recovered"')
    expect(text).not.toContain('4026')
    expect(bodies).toHaveLength(2)
  })

  it('falls back (undefined) on 404 or v5-specific model 5900000 so callers can try legacy routes', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 5900000, message: 'V5 request failed' }), { status: 500 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'unknown-model',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toBeUndefined()
  })

  it('skips non-CN credentials and enterprise route', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const client = {
      fetchImpl,
      options: {
        credential: async () => ({ ...credential, edition: 'sg' as const, userRegion: 'SG' }),
        identity: async () => identity,
        route: 'solo' as const,
      },
    }
    expect(await runTraeAgentV5Chat(client, JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x' }] }))).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('CN chatStream route preference', () => {
  it('uses agent-v5 first for CN chat and does not touch v3 when v5 answers', async () => {
    const { TraeSoloUpstreamClient } = await import('../src/solo.ts')
    const urls: string[] = []
    const fetchImpl = (async (input: unknown) => {
      const url = String(input)
      urls.push(url)
      return new Response([
        `event: output_text_delta\ndata: ${JSON.stringify({ delta: 'v5-ok' })}`,
        `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'stop' })}`,
      ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    const result = await client.chatStream(JSON.stringify({ model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }] }))
    expect(result.ok).toBe(true)
    expect(urls).toEqual(['https://trae-api-cn.mchost.guru/api/agent/v5/generate'])
  })
})
