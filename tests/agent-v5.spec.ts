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
  estimateV5Tokens,
  runTraeAgentV5Chat,
  sealAgentV5Body,
  unsealAgentV5BodyForTest,
  V5_INPUT_TOKEN_BUDGET,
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
    const raw = buildAgentV5Headers(credential, identity, { body: 'x', pin: '00'.repeat(8), requestedAt: '1700000000' })
    const headers = new Headers(raw)
    expect(headers.get('Authorization')).toBe('Cloud-IDE-JWT demo-access-token')
    expect(headers.get('x-ide-token')).toBe('demo-access-token')
    expect(headers.get('x-app-version')).toBe('3.4.44')
    expect(headers.get('x-app-version-code')).toBe('20261222')
    expect(headers.get('x-ide-version-code')).toBe('20261222')
    expect(headers.get('x-device-id')).toBe(identity.deviceId)
    expect(headers.get('x-request-pin')).toBe('00'.repeat(8))
    expect(headers.has('x-plugin-channel')).toBe(false)
    expect(headers.has('x-cloudide-token')).toBe(false)
    expect(headers.has('request-traffic-type')).toBe(false)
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
    expect(cap['available_tool_list']).toEqual([
      'ToolSearch',
      'DeferExecuteTool',
      ...Array.from({ length: 8 }, (_, index) => `__trae_client_tool_slot_${index + 2}`),
    ])
    // Declared client tools stay in mcp_tools under their real names; v5
    // reaches them through ToolSearch -> DeferExecuteTool only.
    const deferredTools = ((cap['mcp_tools'] as Array<Record<string, any>>)[0]?.['tools'] ?? []) as Array<Record<string, unknown>>
    expect(deferredTools.map(tool => tool['name'])).toEqual(['read_file'])
    const input = body['input'] as Record<string, unknown>
    const um = input['user_message'] as Record<string, unknown>
    const msgs = um['messages'] as Array<Record<string, unknown>>
    expect(JSON.stringify(msgs)).toContain('Hello from demo')
    // Every random id is filled, no PLACEHOLDER left.
    expect(JSON.stringify(body)).not.toContain('PLACEHOLDER')
  })

  it('advertises only discovery tools and tells the model the two-step ToolSearch -> DeferExecuteTool rule', () => {
    // Captured from Trae CN v5 upstream metadata for deepseek-v4.1-flash-1214:
    //   allowed_tool_names: ["DeferExecuteTool", "ToolSearch"]
    //   allowed_deferred_tool_names: ["run_code"]
    // Listing client_run_code as directly callable makes the model emit a direct
    // run_code call the gateway silently drops, ending the turn with
    // finish_reason "tool_calls" and zero tool_call_delta frames.
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: 'List the files, then summarize.' }],
      tools: [{ type: 'function', function: { name: 'run_code', description: 'Execute TypeScript', parameters: { type: 'object', properties: { code: { type: 'string' } } } } }],
    }, 'deepseek-v4.1-flash-1214', credential, identity, [])
    const cap = (body['run_context'] as Record<string, any>)['capabilities']
    expect(cap['available_tool_list']).toEqual([
      'ToolSearch',
      'DeferExecuteTool',
      ...Array.from({ length: 8 }, (_, index) => `__trae_client_tool_slot_${index + 2}`),
    ])
    expect(cap['available_tool_list']).not.toContain('client_run_code')
    // The declared tools stay as deferred MCP tools under their real names.
    const deferredTools = cap['mcp_tools'][0].tools as Array<Record<string, unknown>>
    expect(deferredTools.map(tool => tool['name'])).toEqual(['run_code'])
    const input = body['input'] as Record<string, unknown>
    const um = input['user_message'] as Record<string, unknown>
    const prompt = String((um['messages'] as Array<Record<string, unknown>>)[0]?.['text_content'] ?? '')
    expect(prompt).toContain('ToolSearch')
    expect(prompt).toContain('DeferExecuteTool')
    expect(prompt).toContain('run_code')
  })

  it('keeps client tools deferred under real names and pads available_tool_list to 10 slots', () => {
    const names = ['read_file', 'write_file', 'bash', 'glob', 'grep', 'edit_file', 'web_search', 'subagent']
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Hello from demo' }],
      tools: [
        ...names.map(name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object' } } })),
        { type: 'function', function: { name: 'read_file', description: 'duplicate', parameters: { type: 'object' } } },
        { type: 'function', function: { name: '   ', description: 'blank', parameters: { type: 'object' } } },
      ],
    }, 'deepseek-v4.1-flash', credential, identity, [])
    const cap = (body['run_context'] as Record<string, any>)['capabilities']
    expect(cap['available_tool_list']).toEqual([
      'ToolSearch',
      'DeferExecuteTool',
      ...Array.from({ length: 8 }, (_, index) => `__trae_client_tool_slot_${index + 2}`),
    ])
    expect(cap['available_tool_list']).toHaveLength(10)
    const deferredTools = cap['mcp_tools'][0].tools as Array<Record<string, unknown>>
    expect(deferredTools.map(tool => tool['name'])).toEqual(names)
  })

  it('pads available_tool_list to 10 slots even when no client tools are declared', () => {
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Hello' }],
    }, 'deepseek-v4.1-flash', credential, identity, [])
    const cap = (body['run_context'] as Record<string, any>)['capabilities']
    expect(cap['available_tool_list']).toEqual([
      'ToolSearch',
      'DeferExecuteTool',
      ...Array.from({ length: 8 }, (_, index) => `__trae_client_tool_slot_${index + 2}`),
    ])
    expect(cap['available_tool_list']).toHaveLength(10)
  })

  it('normalizes draft-3 tool schemas before sending them to v5', () => {
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: {
        type: 'object', properties: { path: { type: 'string', required: true } },
      } } }],
    }, 'deepseek-v4.1-flash', credential, identity, [])
    const cap = (body['run_context'] as Record<string, any>)['capabilities']
    const schema = JSON.parse(cap['mcp_tools'][0].tools[0].input_schema) as Record<string, any>
    expect(schema['required']).toEqual(['path'])
    expect(schema['properties']['path']).not.toHaveProperty('required')
  })

  it('clears the reference home directory and numbers only current-turn images', () => {
    const image = { type: 'image_url', image_url: { url: 'https://example.com/demo.png' } }
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: [image] },
        { role: 'assistant', content: 'seen' },
        { role: 'user', content: [image] },
      ],
    }, 'deepseek-v4.1-flash', credential, identity, ['image-current'])
    const variables = JSON.parse((body['run_context'] as Record<string, any>)['base_render_context']['render_context']['variables']) as Record<string, unknown>
    const text = String((body['input'] as Record<string, any>)['user_message']['messages'][0].text_content)
    expect(variables['home_dir']).toBe('')
    expect(text).toContain('[历史图片]')
    expect(text).toContain('[Image #1]')
    expect(text).not.toContain('[Image #2]')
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

  it('tells the model to continue from tool outputs instead of replaying the call', () => {
    const body = buildAgentV5Body({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: 'Echo hello' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'demo_echo', arguments: '{"text":"hello"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', name: 'demo_echo', content: 'hello' },
      ],
    }, 'deepseek-v4.1-flash', credential, identity, [])
    const input = body['input'] as Record<string, unknown>
    const um = input['user_message'] as Record<string, unknown>
    const text = String((um['messages'] as Array<Record<string, unknown>>)[0]?.['text_content'] ?? '')
    expect(text).toContain('## Conversation Transcript')
    expect(text).toContain('Continue directly from the latest tool outputs above')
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

  it('reports a retryable error when tool_calls finishes without any tool call', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('output_text_delta', { delta: 'I will inspect the workspace first.' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: 'Inspect the workspace' }],
      tools: [{ type: 'function', function: { name: 'run_code', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_EMPTY_TOOL_CALL')
    expect(text).toContain('"v5EmptyToolCalls":true')
    expect(text).not.toContain('event: done')
    expect(text).not.toContain('"finish_reason":"tool_calls"')
  })

  it('turns input_sensitive_content into an actionable long-conversation error', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'input_sensitive_content' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: 'Continue the long task' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_INPUT_SENSITIVE_CONTENT')
    expect(text).toContain('fork')
    expect(text).toContain('compact')
    expect(text).toContain('new session')
    expect(text).not.toContain('event: done')
  })

  it('ignores internal sub-agent events until the parent run completes', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('history', { parent_agent_run_id: 'sub_1', history: { history_id: 'hist_sub' } }),
      agentV3ishEvent('output_text_delta', { parent_agent_run_id: 'sub_1', delta: 'SUBAGENT_NOISE' }),
      agentV3ishEvent('tool_call_delta', { parent_agent_run_id: 'sub_1', tool_call_id: 'sub_call', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
      agentV3ishEvent('token_usage', { parent_agent_run_id: 'sub_1', prompt_tokens: 999, completion_tokens: 999 }),
      agentV3ishEvent('request_completion', { parent_agent_run_id: 'sub_1', status: 'completed', finish_reason: 'stop' }),
      agentV3ishEvent('output_text_delta', { delta: 'parent answer' }),
      agentV3ishEvent('token_usage', { prompt_tokens: 5, completion_tokens: 1 }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('parent answer')
    expect(text).not.toContain('SUBAGENT_NOISE')
    expect(text).not.toContain('sub_call')
    expect(text).toContain('"finish_reason":"stop"')
    expect(text).toContain('"prompt_tokens":5')
    expect(text).not.toContain('999')
  })

  it('does not turn a child completion plus parent EOF into a successful stop', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('request_completion', { parent_agent_run_id: 'sub_1', status: 'completed', finish_reason: 'stop' }),
      agentV3ishEvent('output_text_delta', { delta: 'partial parent answer' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('partial parent answer')
    expect(text).toContain('V5_STALL')
    expect(text).not.toContain('"finish_reason":"stop"')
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

  it('merges v5 structured tool argument deltas inside nested arrays', async () => {
    const deltas = [
      '{"toolName":"ask_user_question"}',
      '{"params":{"questions":[{"id":""}]}}',
      '{"params":{"questions":[{"header":"First","id":"first_task"}]}}',
      '{"params":{"questions":[{"question":"What should the operator do first?"}]}}',
      '{"params":{"questions":[{"options":[{"label":""}]}]}}',
      '{"params":{"questions":[{"options":[{"label":"Read the handoff docs and"}]}]}}',
      '{"params":{"questions":[{"options":[{"description":"","label":" summarize current status"}]}]}}',
      '{"params":{"questions":[{"options":[{"description":"Operator starts by checking"}]}]}}',
      '{"params":{"questions":[{"options":[{"description":" the repo status and todos."}]}]}}',
      '{"params":{"questions":[{},{"header":"Scope","id":"forbidden_scope"}]}}',
      '{"params":{"questions":[{},{"question":"Which files must nobody touch?"}]}}',
      '{"params":{"questions":[{},{"options":[{"label":"Do not touch .git/ or secrets"}]}]}}',
    ]
    const fetchImpl = vi.fn(async () => sse([
      ...deltas.map(delta => agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: delta })),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Ask before creating the team' }],
      tools: [{ type: 'function', function: { name: 'ask_user_question', description: 'ask', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"name":"ask_user_question"')
    const output = text.split('\n\n')
      .map(block => block.match(/^event: output\ndata: (.*)$/s)?.[1])
      .filter((value): value is string => Boolean(value))
      .map(value => JSON.parse(value) as Record<string, any>)
      .find(payload => Array.isArray(payload['tool_calls']))
    expect(output).toBeDefined()
    const args = JSON.parse(output!['tool_calls'][0].function.arguments as string) as { questions: Array<Record<string, any>> }
    expect(args.questions).toHaveLength(2)
    expect(args.questions[0]).toMatchObject({
      id: 'first_task',
      header: 'First',
      question: 'What should the operator do first?',
      options: [{
        label: 'Read the handoff docs and summarize current status',
        description: 'Operator starts by checking the repo status and todos.',
      }],
    })
    expect(args.questions[1]).toMatchObject({
      id: 'forbidden_scope',
      header: 'Scope',
      question: 'Which files must nobody touch?',
      options: [{ label: 'Do not touch .git/ or secrets' }],
    })
  })

  it('replaces a shortened cumulative array snapshot instead of keeping its old tail', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"write_file","params":{"edits":["a","b"]}}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"write_file","params":{"edits":["a"]}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    const output = text.split('\n\n')
      .map(block => block.match(/^event: output\ndata: (.*)$/s)?.[1])
      .filter((value): value is string => Boolean(value))
      .map(value => JSON.parse(value) as Record<string, any>)
      .find(payload => Array.isArray(payload['tool_calls']))
    const args = JSON.parse(output!['tool_calls'][0].function.arguments as string) as { edits: string[] }
    expect(args.edits).toEqual(['a'])
  })

  it.each(['[]', 'null', '"foo"', '123', '{"__proto__":{"polluted":"yes"}}'])('rejects unsafe or non-object tool arguments: %s', async delta => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'bash', arguments_delta: delta }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_INCOMPLETE_TOOL_CALL')
    expect(text).not.toContain('"tool_calls"')
    expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('ignores namespaced and truncated synthetic slot calls before parsing arguments', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'client.__trae_client_tool_slot_2', arguments_delta: '{"x":' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c2', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"mcp__client____trae_client_tool_slot_3","params":{}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).not.toContain('V5_INCOMPLETE_TOOL_CALL')
    expect(text).not.toContain('V5_UNDECLARED_TOOL')
    expect(text).toContain('"finish_reason":"stop"')
  })

  it('resolves MCP server names that contain underscores', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'mcp__my_server__bash', arguments_delta: '{"command":"echo hi"}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"name":"bash"')
    expect(text).not.toContain('V5_UNDECLARED_TOOL')
  })

  it('covers every source call exactly once when continuing a ToolSearch discovery round', async () => {
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_discovery' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'unknown_1', tool_name: 'not_declared', arguments_delta: '{}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      sse([
        agentV3ishEvent('output_text_delta', { delta: 'recovered after discovery' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
      ]),
    ]
    const calls: Array<{ body: string, headers: Record<string, string> }> = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'Use bash' }],
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('recovered after discovery')
    expect(calls).toHaveLength(2)
    const secondPlain = JSON.parse(unsealAgentV5BodyForTest(
      calls[1]!.body,
      calls[1]!.headers['x-request-pin'] ?? '',
      calls[1]!.headers['x-requested-at'] ?? '',
    )) as Record<string, any>
    const results = secondPlain['input'].tool_results.results as Array<Record<string, unknown>>
    expect(results.map(item => item['tool_call_id'])).toEqual(['ts1', 'unknown_1'])
    expect(results[0]).toMatchObject({ tool_call_id: 'ts1', tool_name: 'ToolSearch', status: 'success' })
    expect(results[1]).toMatchObject({ tool_call_id: 'unknown_1', tool_name: 'not_declared', status: 'error' })
    expect(String(results[0]!['content'])).toContain('bash')
  })

  it('covers a source call with no tool name in a discovery continuation', async () => {
    const calls: Array<{ body: string, headers: Record<string, string> }> = []
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_orphan' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'orphan', arguments_delta: '{}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      sse([agentV3ishEvent('output_text_delta', { delta: 'done' }), agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' })]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    expect(await readSsePayload(result.response)).toContain('done')
    const second = JSON.parse(unsealAgentV5BodyForTest(calls[1]!.body, calls[1]!.headers['x-request-pin'] ?? '', calls[1]!.headers['x-requested-at'] ?? '')) as Record<string, any>
    expect(second['input']['tool_results']['results'].map((item: Record<string, unknown>) => item['tool_call_id'])).toEqual(['ts1', 'orphan'])
  })

  it('follows ToolSearch rounds internally and answers the next round with context_id', async () => {
    const calls: Array<{ url: string, body: string, headers: Record<string, string> }> = []
    const responses = [
      new Response([
        `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_demo_1' })}`,
        `event: history\ndata: ${JSON.stringify({ history: {
          history_id: 'hist_1',
          conversation_id: 'server-conversation-1',
          agent_run_id: 'arun_server_1',
        } })}`,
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
    )) as Record<string, any>
    expect(secondPlain['context_id']).toBe('ctx_demo_1')
    expect(secondPlain['history_id_list']).toEqual(['hist_1'])
    expect(JSON.stringify(secondPlain['input'])).toContain('bash')
    const firstPlain = JSON.parse(unsealAgentV5BodyForTest(
      calls[0]!.body,
      calls[0]!.headers['x-request-pin'] ?? '',
      calls[0]!.headers['x-requested-at'] ?? '',
    )) as Record<string, any>
    expect(secondPlain['turn']['user_message_id']).toBe(firstPlain['turn']['user_message_id'])
    // The gateway binds the context to the ids it created, not the random ids
    // from the initial request. Reusing the latter fails with 5100013
    // "context scope does not match the request" on the ToolSearch continuation.
    expect(secondPlain['turn']).toMatchObject({
      conversation_id: 'server-conversation-1',
      agent_run_id: 'arun_server_1',
    })
  })

  it('returns soft_rate on 4011/4019/402 and never loops on an honest 429', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 429 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, kind: 'soft_rate' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('returns undefined on a 403 U002 refusal so the caller can try agent-v3', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 4011, message: 'access_rejected [U002]' }), { status: 403 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('keeps a generic 403/4011 rate limit final instead of replaying other transports', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code: 4011, message: 'rate limited' }), { status: 403 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 429, kind: 'soft_rate' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each(['tool_calls', 'stop'] as const)('delivers real tools from a mixed discovery round ending in %s', async finishReason => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'search_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: finishReason }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"name":"bash"')
    expect(text).toContain('"finish_reason":"tool_calls"')
    expect(text).not.toContain('V5_MIXED_TOOL_CALL')
    expect(text).not.toContain('search_1')
    expect(text).not.toContain('ToolSearch')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('keeps a hard finish reason for a mixed discovery round without executing tools', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'search_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'network_error' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"finish_reason":"network_error"')
    expect(text).not.toContain('"tool_calls"')
  })

  it('starts a fresh v5 context on the next DSH turn after a mixed tool round', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_mixed' }),
        agentV3ishEvent('history', { history: { history_id: 'hist_mixed', conversation_id: 'conv_mixed', agent_run_id: 'arun_mixed' } }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'search_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'call_1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      sse([agentV3ishEvent('output_text_delta', { delta: 'done' }), agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' })]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const client = clientWithFetch(fetchImpl)
    const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }]
    const first = await runTraeAgentV5Chat(client, JSON.stringify({ model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }], tools }))
    expect(first?.ok).toBe(true)
    if (first === undefined || !first.ok) return
    expect(await readSsePayload(first.response)).toContain('"name":"bash"')
    const second = await runTraeAgentV5Chat(client, JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"echo hi"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', name: 'bash', content: 'hi' },
      ],
      tools,
    }))
    expect(second?.ok).toBe(true)
    if (second === undefined || !second.ok) return
    expect(await readSsePayload(second.response)).toContain('done')
    const decrypt = (index: number): Record<string, any> => JSON.parse(unsealAgentV5BodyForTest(
      calls[index]!.body, calls[index]!.headers['x-request-pin'] ?? '', calls[index]!.headers['x-requested-at'] ?? '',
    ))
    const firstBody = decrypt(0)
    const secondBody = decrypt(1)
    expect(secondBody['history_id_list']).toEqual([])
    expect(secondBody).not.toHaveProperty('context_id')
    expect(secondBody['turn']['conversation_id']).not.toBe(firstBody['turn']['conversation_id'])
  })

  it('maps client_-prefixed tool calls to declared tools and drops synthetic slot calls', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'client_bash', arguments_delta: '{"command":"echo hi"}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c2', tool_name: '__trae_client_tool_slot_2', arguments_delta: '{}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c3', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"client___trae_client_tool_slot_3","params":{}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"tool_calls"')
    expect(text).toContain('"name":"bash"')
    expect(text).not.toContain('__trae_client_tool_slot')
    expect(text).not.toContain('client_bash')
    expect(text).not.toContain('V5_UNDECLARED_TOOL')
  })

  it('maps MCP and client namespace variants to declared v5 tools', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'mcp__client__bash', arguments_delta: '{"command":"echo direct"}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c2', tool_name: 'mcp__client__DeferExecuteTool', arguments_delta: '{"toolName":"mcp__client__read_file","params":{"path":"a.txt"}}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c3', tool_name: 'client.Read_file', arguments_delta: '{"path":"b.txt"}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', function: { name: 'bash', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
      ],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"name":"bash"')
    expect(text).toContain('"name":"read_file"')
    expect(text).not.toContain('mcp__client__')
    expect(text).not.toContain('client.Read_file')
    expect(text).not.toContain('V5_UNDECLARED_TOOL')
  })

  it('drops a round that only calls synthetic slots instead of raising an undeclared-tool error', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: '__trae_client_tool_slot_1', arguments_delta: '{}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).not.toContain('"tool_calls"')
    expect(text).not.toContain('__trae_client_tool_slot')
    expect(text).not.toContain('V5_UNDECLARED_TOOL')
    expect(text).toContain('"finish_reason":"stop"')
  })

  it('never forwards a tool call that the client did not declare', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }], tool_choice: 'none',
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_UNDECLARED_TOOL')
    expect(text).toContain('did not declare: bash')
    expect(text).not.toContain('"tool_calls"')
  })

  it('names an unknown v5 tool and does not fuzzy-match a declared neighbor', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'read_something', arguments_delta: '{"path":"secret"}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_UNDECLARED_TOOL')
    expect(text).toContain('did not declare: read_something')
    expect(text).not.toContain('"tool_calls"')
  })

  it('accepts a namespaced ToolSearch in the internal discovery continuation', async () => {
    const calls: Array<{ body: string, headers: Record<string, string> }> = []
    const responses = [
      sse([
        agentV3ishEvent('context_config', { context_id: 'ctx_ns' }),
        agentV3ishEvent('history', { history: { history_id: 'hist_ns', conversation_id: 'conv_ns', agent_run_id: 'arun_ns' } }),
        agentV3ishEvent('tool_call_delta', { tool_call_id: 'ts_ns', tool_name: 'mcp__client__ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
        agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
      ]),
      sse([agentV3ishEvent('output_text_delta', { delta: 'namespaced done' }), agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' })]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Use bash' }],
      tools: [{ type: 'function', function: { name: 'bash', description: 'run', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    expect(await readSsePayload(result.response)).toContain('namespaced done')
    expect(calls).toHaveLength(2)
    const secondPlain = JSON.parse(unsealAgentV5BodyForTest(
      calls[1]!.body, calls[1]!.headers['x-request-pin'] ?? '', calls[1]!.headers['x-requested-at'] ?? '',
    )) as Record<string, any>
    const results = secondPlain['input'].tool_results.results as Array<Record<string, unknown>>
    expect(results[0]).toMatchObject({ tool_call_id: 'ts_ns', tool_name: 'ToolSearch', status: 'success' })
    expect(String(results[0]!['content'])).toContain('bash')
  })

  it('drops a truncated tool argument stream instead of executing an empty object', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_INCOMPLETE_TOOL_CALL')
    expect(text).not.toContain('"tool_calls"')
  })

  it('rejects malformed DeferExecuteTool params instead of executing a wrapped string', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":"not-json"}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_INCOMPLETE_TOOL_CALL')
    expect(text).not.toContain('"tool_calls"')
  })

  it('fails the whole batch when one of several tool calls is incomplete', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo ok"}}' }),
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c2', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('V5_INCOMPLETE_TOOL_CALL')
    expect(text).not.toContain('"tool_calls"')
  })

  it('classifies a local image validation failure as a client error', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,not-base64' } }] }],
    }))
    expect(result).toMatchObject({ ok: false, status: 400, kind: 'client' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('preserves a hard finish reason instead of upgrading a partial call to tool_calls', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('tool_call_delta', { tool_call_id: 'c1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"echo hi"}}' }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'network_error' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('"finish_reason":"network_error"')
    expect(text).not.toContain('"tool_calls"')
  })

  it('maps a bare HTTP 401 to authentication', async () => {
    const fetchImpl = vi.fn(async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 401, kind: 'authentication' })
  })

  it('forwards metadata and cache usage fields needed by billing backfill', async () => {
    const fetchImpl = vi.fn(async () => sse([
      agentV3ishEvent('metadata', { session_id: 'session_demo' }),
      agentV3ishEvent('token_usage', { prompt_tokens: 10, completion_tokens: 2, cache_read_input_tokens: 7, prompt_tokens_details: { cached_tokens: 7 } }),
      agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' }),
    ])) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('event: metadata')
    expect(text).toContain('session_demo')
    expect(text).toContain('cache_read_input_tokens')
    expect(text).toContain('cached_tokens')
  })

  it('cancels the upstream reader when the consumer cancels the translated stream', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_cancel' })}\n\n`))
      },
      cancel() { cancelled = true },
    })
    const fetchImpl = vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    await result.response.body?.cancel()
    expect(cancelled).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each([
    [401, 'unauthorized', 'authentication'],
    [429, JSON.stringify({ code: 4011, message: 'rate limited' }), 'soft_rate'],
    [500, 'boom', 'server'],
  ] as const)('preserves a continuation HTTP %i failure through the bridge', async (status, body, kind) => {
    const { TraeSoloUpstreamClient } = await import('../src/solo.ts')
    const { TraeSoloBridge } = await import('../src/solo-bridge.ts')
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      if (call === 1) {
        return new Response([
          `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_status' })}`,
          `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_status', conversation_id: 'conv_status', agent_run_id: 'arun_status' } })}`,
          `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'search_status', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
          `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
        ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(body, { status })
    }) as unknown as typeof fetch
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    const result = await new TraeSoloBridge(client).chatStream(JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result).toMatchObject({ ok: false, kind })
    expect(call).toBe(2)
  })

  it('classifies a continuation fetch rejection as transport through the bridge', async () => {
    const { TraeSoloUpstreamClient } = await import('../src/solo.ts')
    const { TraeSoloBridge } = await import('../src/solo-bridge.ts')
    const network = new TypeError('fetch failed')
    Object.defineProperty(network, 'cause', { value: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      if (call === 1) {
        return new Response([
          `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_transport' })}`,
          `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_transport', conversation_id: 'conv_transport', agent_run_id: 'arun_transport' } })}`,
          `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'search_transport', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
          `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
        ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw network
    }) as unknown as typeof fetch
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    const result = await new TraeSoloBridge(client).chatStream(JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result).toMatchObject({ ok: false, status: 502, kind: 'transport' })
    expect(result.ok === false && result.message).toContain('[ECONNRESET]')
  })

  it('classifies a v5 stream read rejection as transport through the bridge', async () => {
    const { TraeSoloUpstreamClient } = await import('../src/solo.ts')
    const { TraeSoloBridge } = await import('../src/solo-bridge.ts')
    const network = new TypeError('fetch failed')
    Object.defineProperty(network, 'cause', { value: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(network) } })
    const fetchImpl = vi.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    const result = await new TraeSoloBridge(client).chatStream(JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 502, kind: 'transport' })
    expect(result.ok === false && result.message).toContain('[ECONNRESET]')
  })

  it('maps a v5 stall to a retryable server failure through the bridge', async () => {
    const { TraeSoloUpstreamClient } = await import('../src/solo.ts')
    const { TraeSoloBridge } = await import('../src/solo-bridge.ts')
    const fetchImpl = vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    const result = await new TraeSoloBridge(client).chatStream(JSON.stringify({
      model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(result).toMatchObject({ ok: false, status: 502, kind: 'server' })
  })

  it('aborts a continuation body when the caller aborts after response headers', async () => {
    const controller = new AbortController()
    let secondCall = 0
    let cancelled = false
    let markReading: (() => void) | undefined
    const reading = new Promise<void>(resolve => { markReading = resolve })
    const fetchImpl = vi.fn(async () => {
      secondCall += 1
      if (secondCall === 1) {
        return new Response([
          `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_abort' })}`,
          `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_abort', conversation_id: 'conv_abort', agent_run_id: 'arun_abort' } })}`,
          `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'search_abort', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
          `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
        ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      const body = new ReadableStream<Uint8Array>({
        pull() { markReading?.(); return new Promise<void>(() => {}) },
        cancel() { cancelled = true },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }), controller.signal)
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    await reading
    controller.abort()
    await result.response.text()
    expect(cancelled).toBe(true)
    expect(secondCall).toBe(2)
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

  it('keeps the deferred tool rule inside the reduced 4026 retry budget', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      if (calls.length === 1) {
        return new Response(`event: error\ndata: ${JSON.stringify({ code: 4026, message: 'no consumed history prefix available for compaction' })}\n\n`, {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        })
      }
      return sse([agentV3ishEvent('output_text_delta', { delta: 'recovered' }), agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' })])
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'x'.repeat(1_000_000) }],
      tools: [{ type: 'function', function: { name: 'run_code', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    await result.response.text()
    expect(calls).toHaveLength(2)
    const retried = JSON.parse(unsealAgentV5BodyForTest(
      calls[1]!.body,
      calls[1]!.headers['x-request-pin'] ?? '',
      calls[1]!.headers['x-requested-at'] ?? '',
    )) as Record<string, any>
    const text = String(retried['input']['user_message']['messages'][0].text_content)
    expect(text).toContain('[Tool use in this session]')
    expect(estimateV5Tokens(text)).toBeLessThanOrEqual(Math.round(V5_INPUT_TOKEN_BUDGET / 2))
  })

  it('drops context, history and usage from a 4026-failed stream before retrying', async () => {
    const calls: Array<{ body: string; headers: Record<string, string> }> = []
    const responses = [
      new Response([
        `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_old' })}`,
        `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_old', conversation_id: 'conv_old', agent_run_id: 'arun_old' } })}`,
        `event: token_usage\ndata: ${JSON.stringify({ prompt_tokens: 100, completion_tokens: 5 })}`,
        `event: error\ndata: ${JSON.stringify({ code: 4026, message: 'no consumed history prefix available for compaction' })}`,
      ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      new Response([
        `event: context_config\ndata: ${JSON.stringify({ context_id: 'ctx_new' })}`,
        `event: history\ndata: ${JSON.stringify({ history: { history_id: 'hist_new', conversation_id: 'conv_new', agent_run_id: 'arun_new' } })}`,
        `event: tool_call_delta\ndata: ${JSON.stringify({ tool_call_id: 'search_new', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' })}`,
        `event: token_usage\ndata: ${JSON.stringify({ prompt_tokens: 200, completion_tokens: 1 })}`,
        `event: request_completion\ndata: ${JSON.stringify({ status: 'completed', finish_reason: 'tool_calls' })}`,
      ].join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      sse([agentV3ishEvent('output_text_delta', { delta: 'recovered' }), agentV3ishEvent('request_completion', { status: 'completed', finish_reason: 'stop' })]),
    ]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push({ body: String(init?.body ?? ''), headers: (init?.headers ?? {}) as Record<string, string> })
      return responses.shift() ?? new Response('empty', { status: 500 })
    }) as unknown as typeof fetch
    const result = await runTraeAgentV5Chat(clientWithFetch(fetchImpl), JSON.stringify({
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (result === undefined || !result.ok) return
    const text = await readSsePayload(result.response)
    expect(text).toContain('recovered')
    expect(text).not.toContain('4026')
    expect(calls).toHaveLength(3)
    const third = JSON.parse(unsealAgentV5BodyForTest(
      calls[2]!.body,
      calls[2]!.headers['x-request-pin'] ?? '',
      calls[2]!.headers['x-requested-at'] ?? '',
    )) as Record<string, any>
    expect(third['context_id']).toBe('ctx_new')
    expect(third['history_id_list']).toEqual(['hist_new'])
    expect(third['turn']).toMatchObject({ conversation_id: 'conv_new', agent_run_id: 'arun_new' })
    expect(text).toContain('"prompt_tokens":200')
    expect(text).toContain('"completion_tokens":1')
    expect(text).not.toContain('"prompt_tokens":100')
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
