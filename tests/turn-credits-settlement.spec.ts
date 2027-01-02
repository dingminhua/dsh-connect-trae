/**
 * Per-turn Trae credits from Trae's commercial session-usage record.
 *
 * WHY THIS FILE EXISTS. Live capture on the CN account (agent-v5
 * `/api/agent/v5/generate`) proved that upstream `token_usage` carries ONLY
 * token counters (`prompt_tokens`, `completion_tokens`, cache/reasoning
 * fields) and never `credits`, and no `fee_usage` event arrives either. The
 * authoritative per-turn charge lives in
 * `POST /api/v1/commercial/get_session_usage` keyed by `history.session_id`,
 * which the official IDE also renders under each reply.
 *
 * Live fixtures mirrored here (synthetic numbers, demo ids):
 * - `token_usage`: `{ prompt_tokens: 3047, completion_tokens: 202, ... }`
 * - billing record: `credits_float: 0.04` (2-decimal rounded display value)
 *   and `usage_group_details[0].credits_by_source: { trae: "0.03880" }` (exact
 *   charge, verified equal to the account's `consumedCredits` delta 0.038800).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createTraeShim, type TraeShim } from '../src/shim.ts'
import { createTraeAdapter, TRAE_PROVIDER } from '../src/adapter.ts'
import { TraeCatalog } from '../src/catalog.ts'
import { TraeSoloUpstreamClient } from '../src/solo.ts'
import { TraeSoloBridge } from '../src/solo-bridge.ts'
import { runTraeAgentV5Chat } from '../src/agent-v5.ts'
import { parseSessionUsageCredits, settleSessionCredits } from '../src/session-credits.ts'
import type { TraeCredential } from '../src/auth.ts'
import type { TraeIdentity } from '../src/identity.ts'

const MODEL_ID = 'deepseek-v4.1-flash'
const BILLING_SESSION_ID = '111111111111111111111111'

const credential: TraeCredential = {
  accessToken: 'demo-access-token',
  refreshToken: 'demo-refresh-token',
  userId: '100000000000000001',
  host: 'https://trae-api-cn.mchost.guru',
  userRegion: 'CN',
  expiresAtMs: Date.now() + 3_600_000,
  edition: 'cn',
  source: 'desktop',
} as TraeCredential

const identity: TraeIdentity = {
  edition: 'cn',
  deviceId: '100000000000001',
  machineId: 'a'.repeat(64),
  platform: 'win32',
} as TraeIdentity

function v5Frame(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

/** Upstream v5 stream shaped exactly like the live capture: no credits anywhere. */
function v5UpstreamStream(overrides: { inputTokens?: number, outputTokens?: number } = {}): string {
  const input = overrides.inputTokens ?? 3047
  const output = overrides.outputTokens ?? 202
  return [
    v5Frame('history', {
      history: {
        history_id: '6b389d7b1f06fcae70cfee73',
        session_id: BILLING_SESSION_ID,
        conversation_id: 'df3f529afe7e4ef7acdfd20d8550d3af',
        agent_run_id: 'arun_4f8092e7c45ccc373807',
      },
    }),
    v5Frame('metadata', { model: 'deepseek-v4.1-flash__dev', allowed_tool_names: ['DeferExecuteTool'] }),
    v5Frame('output_text_delta', { delta: 'ok' }),
    v5Frame('token_usage', {
      prompt_tokens: input,
      completion_tokens: output,
      total_tokens: input + output,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_tokens: 0,
    }),
    v5Frame('request_completion', { status: 'completed', finish_reason: 'stop' }),
  ].join('')
}

function billingPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    user_usage_group_by_session: {
      session_id: BILLING_SESSION_ID,
      credits_float: 0.04,
      amount_float: 0.04,
      model_name: 'DeepSeek-V4.1-Flash',
      extra_info: { input_token: 3047, output_token: 202, cache_read_token: 0, cache_write_token: 0 },
      usage_group_details: [
        { group_key: 'default', credits_float: 0.04, credits_by_source: { trae: '0.03880' } },
      ],
      ...overrides,
    },
  }
}

/** Route stub for both the v5 generate call and the billing lookup. */
function makeV5Fetch(options: {
  stream?: string
  billing?: (body: Record<string, unknown>) => Response | Promise<Response>
} = {}): { fetchImpl: typeof fetch, billingBodies: Record<string, unknown>[] } {
  const billingBodies: Record<string, unknown>[] = []
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    const target = String(url)
    if (target.includes('/api/agent/v5/generate')) {
      return new Response(options.stream ?? v5UpstreamStream(), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    if (target.endsWith('/api/v1/commercial/get_session_usage')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      billingBodies.push(body)
      if (options.billing !== undefined) return options.billing(body)
      return new Response(JSON.stringify(billingPayload()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('unexpected url', { status: 500 })
  }) as typeof fetch
  return { fetchImpl, billingBodies }
}

const liveShims: TraeShim[] = []
afterEach(async () => {
  for (const shim of liveShims.splice(0)) await shim.close()
})

describe('per-turn Trae credit settlement — end to end from v5 SSE to kernel usage', () => {
  it('settles credits from get_session_usage using history.session_id and surfaces traeCredits on the kernel usage chunk', async () => {
    const { fetchImpl, billingBodies } = makeV5Fetch()
    const upstream = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      route: 'solo',
      agentV3: true,
      fetchImpl,
    })
    // cacheUsageBackfill intentionally left OFF: credit settlement must not
    // depend on the user's opt-in cache backfill switch.
    const bridge = new TraeSoloBridge(upstream)
    const catalog = new TraeCatalog('cn')
    catalog.set([{ id: MODEL_ID, name: 'DeepSeek-V4.1-Flash', contextWindow: 200_000, maxContextWindow: 200_000 }])
    const shim = createTraeShim({ catalog, client: bridge })
    liveShims.push(shim)
    await shim.ready

    const built = createTraeAdapter({ shim, catalog, provider: TRAE_PROVIDER, displayName: 'Trae' })
    const options = {
      provider: TRAE_PROVIDER,
      model: MODEL_ID,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as unknown as GenerateOptions
    const chunks: StreamChunk[] = []
    for await (const chunk of built.adapter.stream(options)) chunks.push(chunk)

    const usage = (chunks.find(c => c.type === 'usage') as { usage?: Record<string, unknown> } | undefined)?.usage
    expect(usage).toMatchObject({ inputTokens: 3047, outputTokens: 202, traeCredits: 0.0388 })
    expect(billingBodies.length).toBeGreaterThanOrEqual(1)
    expect(billingBodies[0]).toEqual({ session_id: BILLING_SESSION_ID })
  })

  it('falls back to credits_float when credits_by_source is absent', async () => {
    const payload = billingPayload()
    delete (payload.user_usage_group_by_session as Record<string, unknown>).usage_group_details
    const { fetchImpl } = makeV5Fetch({
      billing: async () => new Response(JSON.stringify(payload), { status: 200 }),
    })
    const result = await runTraeAgentV5Chat({
      options: { credential: async () => credential, identity: async () => identity, route: 'solo', fetchImpl } as never,
      fetchImpl,
    }, JSON.stringify({ model: MODEL_ID, messages: [{ role: 'user', content: 'hi' }] }))
    expect(result?.ok).toBe(true)
    if (!result?.ok) return
    const text = await result.response.text()
    const usageLine = text.split('\n').find(l => l.startsWith('data:') && l.includes('"prompt_tokens"'))
    expect(usageLine).toBeDefined()
    const usage = (JSON.parse(usageLine!.slice(5)) as { credits?: number }).credits
    expect(usage).toBe(0.04)
  })

  it('matches the billing record across v5 ToolSearch continuation rounds, where billing sums every round', async () => {
    const round1Input = 1000
    const round1Output = 20
    const round2Input = 1150
    const round2Output = 30
    let v5Calls = 0
    const billingBodies: Record<string, unknown>[] = []
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      const target = String(url)
      if (target.includes('/api/agent/v5/generate')) {
        v5Calls += 1
        const frames = v5Calls === 1
          ? [
              v5Frame('context_config', { context_id: 'ctx_demo_round_1' }),
              v5Frame('history', {
                history: {
                  history_id: 'hist_demo_1',
                  session_id: BILLING_SESSION_ID,
                  conversation_id: 'conv_demo_1',
                  agent_run_id: 'arun_demo_1',
                },
              }),
              v5Frame('tool_call_delta', { tool_call_id: 'ts_demo_1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
              v5Frame('token_usage', { prompt_tokens: round1Input, completion_tokens: round1Output, total_tokens: round1Input + round1Output }),
              v5Frame('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
            ]
          : [
              v5Frame('output_text_delta', { delta: 'done' }),
              v5Frame('token_usage', { prompt_tokens: round2Input, completion_tokens: round2Output, total_tokens: round2Input + round2Output }),
              v5Frame('request_completion', { status: 'completed', finish_reason: 'stop' }),
            ]
        return new Response(frames.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (target.endsWith('/api/v1/commercial/get_session_usage')) {
        billingBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        const payload = billingPayload({
          extra_info: {
            input_token: round1Input + round2Input,
            output_token: round1Output + round2Output,
            cache_read_token: 0,
            cache_write_token: 0,
          },
        })
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('unexpected url', { status: 500 })
    }) as typeof fetch

    const result = await runTraeAgentV5Chat({
      options: { credential: async () => credential, identity: async () => identity, route: 'solo', fetchImpl } as never,
      fetchImpl,
    }, JSON.stringify({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'Use bash' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (!result?.ok) return
    const text = await result.response.text()
    const usageLine = text.split('\n').find(l => l.startsWith('data:') && l.includes('"prompt_tokens"'))
    expect(usageLine).toBeDefined()
    const usage = JSON.parse(usageLine!.slice(5)) as Record<string, unknown>
    expect(v5Calls).toBe(2)
    expect(billingBodies.length).toBeGreaterThanOrEqual(1)
    expect(billingBodies[0]).toEqual({ session_id: BILLING_SESSION_ID })
    // Display counters keep their aggregated shape (max input, summed completion),
    // while the settlement lookup matched the billing record's summed counters.
    expect(usage['prompt_tokens']).toBe(round2Input)
    expect(usage['completion_tokens']).toBe(round1Output + round2Output)
    expect(usage['credits']).toBe(0.0388)
  })

  it('restarts the billing token totals when a 4026 budget retry discards an earlier attempt', async () => {
    let v5Calls = 0
    const fetchImpl = (async (url: unknown, _init?: RequestInit) => {
      const target = String(url)
      if (target.includes('/api/agent/v5/generate')) {
        v5Calls += 1
        const frames = v5Calls === 1
          ? [
              v5Frame('context_config', { context_id: 'ctx_demo_old' }),
              v5Frame('history', {
                history: {
                  history_id: 'hist_demo_old',
                  session_id: BILLING_SESSION_ID,
                  conversation_id: 'conv_demo_old',
                  agent_run_id: 'arun_demo_old',
                },
              }),
              v5Frame('token_usage', { prompt_tokens: 100, completion_tokens: 5 }),
              v5Frame('error', { code: 4026, message: 'context budget exceeded' }),
            ]
          : v5Calls === 2
            ? [
                v5Frame('context_config', { context_id: 'ctx_demo_new' }),
                v5Frame('history', {
                  history: {
                    history_id: 'hist_demo_new',
                    session_id: BILLING_SESSION_ID,
                    conversation_id: 'conv_demo_new',
                    agent_run_id: 'arun_demo_new',
                  },
                }),
                v5Frame('tool_call_delta', { tool_call_id: 'ts_demo_new', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }),
                v5Frame('token_usage', { prompt_tokens: 200, completion_tokens: 1 }),
                v5Frame('request_completion', { status: 'completed', finish_reason: 'tool_calls' }),
              ]
            : [
                v5Frame('output_text_delta', { delta: 'recovered' }),
                v5Frame('token_usage', { prompt_tokens: 220, completion_tokens: 2 }),
                v5Frame('request_completion', { status: 'completed', finish_reason: 'stop' }),
              ]
        return new Response(frames.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (target.endsWith('/api/v1/commercial/get_session_usage')) {
        const payload = billingPayload({
          extra_info: { input_token: 420, output_token: 3, cache_read_token: 0, cache_write_token: 0 },
        })
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('unexpected url', { status: 500 })
    }) as typeof fetch

    const result = await runTraeAgentV5Chat({
      options: { credential: async () => credential, identity: async () => identity, route: 'solo', fetchImpl } as never,
      fetchImpl,
    }, JSON.stringify({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    }))
    expect(result?.ok).toBe(true)
    if (!result?.ok) return
    const text = await result.response.text()
    const usageLine = text.split('\n').find(l => l.startsWith('data:') && l.includes('"prompt_tokens"'))
    expect(usageLine).toBeDefined()
    const usage = JSON.parse(usageLine!.slice(5)) as Record<string, unknown>
    expect(v5Calls).toBe(3)
    expect(usage['prompt_tokens']).toBe(220)
    expect(usage['completion_tokens']).toBe(3)
    expect(usage['credits']).toBe(0.0388)
  })

  it('never attributes a billing record belonging to another session or different token counts', async () => {
    for (const bad of [
      billingPayload({ session_id: 'another-session' }),
      { user_usage_group_by_session: { ...billingPayload()['user_usage_group_by_session'] as Record<string, unknown>, extra_info: { input_token: 9999, output_token: 1 } } },
    ]) {
      expect(parseSessionUsageCredits(bad, BILLING_SESSION_ID, 3047, 202)).toBeUndefined()
    }
  })

  it('fails open when billing stays unreachable and never blocks the answer indefinitely', async () => {
    const fetchMock = vi.fn(async () => new Response('boom', { status: 500 }))
    const fetchImpl = fetchMock as unknown as typeof fetch
    let now = 0
    const started = Date.now()
    const value = await settleSessionCredits({
      fetchImpl,
      url: 'https://trae-api-cn.mchost.guru/api/v1/commercial/get_session_usage',
      headers: {},
      sessionId: BILLING_SESSION_ID,
      inputTokens: 3047,
      outputTokens: 202,
      budgetMs: 2_000,
      retryDelayMs: 300,
      sleepImpl: async (ms: number) => { now += ms },
      nowImpl: () => started + now,
    })
    expect(value).toBeUndefined()
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(5)
  })

  it('abandons a hung billing request at the budget deadline', async () => {
    const fetchImpl = (() => new Promise<Response>(() => {})) as unknown as typeof fetch
    const t0 = Date.now()
    const value = await settleSessionCredits({
      fetchImpl,
      url: 'https://trae-api-cn.mchost.guru/api/v1/commercial/get_session_usage',
      headers: {},
      sessionId: BILLING_SESSION_ID,
      inputTokens: 3047,
      outputTokens: 202,
      budgetMs: 60,
      retryDelayMs: 20,
    })
    expect(value).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(500)
  })
})
