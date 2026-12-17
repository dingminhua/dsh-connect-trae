import { describe, expect, it, vi } from 'vitest'
import { Config, cacheUsageBackfillEnabled } from '../src/index.ts'
import { TraeSoloUpstreamClient } from '../src/solo.ts'
import { TraeSoloBridge, bridgeTraeSoloStreamOrFail } from '../src/solo-bridge.ts'
import type { TraeCredential } from '../src/auth.ts'
import type { TraeIdentity } from '../src/identity.ts'
import { unwrapVolatileDeep } from '../src/status-paths.ts'
import type { TraeChatResult, TraeSessionUsage, TraeUpstreamClient } from '../src/upstream.ts'

type Lookup = (sessionId: string, signal?: AbortSignal) => Promise<TraeSessionUsage | undefined>

function event(name: string, data: object): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

function traeStream(events: string[]): Response {
  return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } })
}

function usageOf(output: string): Record<string, unknown> {
  const line = output.split('\n').find(item => item.startsWith('data: {') && item.includes('"usage"'))
  expect(line, 'expected a usage chunk').toBeDefined()
  return (JSON.parse(line!.slice(6)) as { usage: Record<string, unknown> }).usage
}

const METADATA = event('metadata', { model: '', session_id: 'sid-1', prompt_cache_pool_record: null })
const ZERO_CACHE_USAGE = {
  prompt_tokens: 100,
  completion_tokens: 5,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}
const REPLY = event('output', { response: 'ok' })
const DONE = event('done', { finish_reason: 'stop' })

describe('cache usage backfill (issue #136)', () => {
  it('fills a zero SSE cache counter from a matching billing record', async () => {
    const lookup = vi.fn<Lookup>(async () => ({
      inputTokens: 100,
      outputTokens: 5,
      cacheReadTokens: 80,
      cacheWriteTokens: 0,
    }))
    const result = await bridgeTraeSoloStreamOrFail(
      traeStream([METADATA, REPLY, event('token_usage', ZERO_CACHE_USAGE), DONE]),
      'm',
      undefined,
      lookup,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const usage = usageOf(await result.response.text())
    expect(usage['prompt_tokens_details']).toEqual({ cached_tokens: 80, cache_write_tokens: 0 })
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup.mock.calls[0]![0]).toBe('sid-1')
    expect(lookup.mock.calls[0]![1]).toBeInstanceOf(AbortSignal)
  })

  it('never overwrites a nonzero SSE cache_read or cache_write', async () => {
    const lookup = vi.fn<Lookup>(async () => ({
      inputTokens: 100,
      outputTokens: 5,
      cacheReadTokens: 80,
      cacheWriteTokens: 7,
    }))
    const response = await bridgeTraeSoloStreamOrFail(
      traeStream([
        METADATA,
        REPLY,
        event('token_usage', { ...ZERO_CACHE_USAGE, cache_creation_input_tokens: 3 }),
        DONE,
      ]),
      'm',
      undefined,
      lookup,
    )
    expect(response.ok).toBe(true)
    if (!response.ok) return
    expect(usageOf(await response.response.text())['prompt_tokens_details'])
      .toEqual({ cached_tokens: 80, cache_write_tokens: 3 })

    const warm = await bridgeTraeSoloStreamOrFail(
      traeStream([METADATA, REPLY, event('token_usage', { ...ZERO_CACHE_USAGE, cache_read_input_tokens: 70 }), DONE]),
      'm',
      undefined,
      lookup,
    )
    expect(warm.ok).toBe(true)
    if (!warm.ok) return
    expect(usageOf(await warm.response.text())['prompt_tokens_details']).toEqual({ cached_tokens: 70, cache_write_tokens: 0 })
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('does nothing without metadata.session_id', async () => {
    const lookup = vi.fn<Lookup>(async () => ({ inputTokens: 100, outputTokens: 5, cacheReadTokens: 80 }))
    const result = await bridgeTraeSoloStreamOrFail(
      traeStream([REPLY, event('token_usage', ZERO_CACHE_USAGE), DONE]),
      'm',
      undefined,
      lookup,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const usage = usageOf(await result.response.text())
    expect(usage['prompt_tokens_details']).toEqual({ cached_tokens: 0, cache_write_tokens: 0 })
    expect(lookup).not.toHaveBeenCalled()
  })

  it('retries once when the billing record does not match the SSE token counts', async () => {
    const lookup = vi.fn<Lookup>()
      .mockResolvedValueOnce({ inputTokens: 99, outputTokens: 5, cacheReadTokens: 80 })
      .mockResolvedValueOnce({ inputTokens: 100, outputTokens: 5, cacheReadTokens: 80 })
    const result = await bridgeTraeSoloStreamOrFail(
      traeStream([METADATA, REPLY, event('token_usage', ZERO_CACHE_USAGE), DONE]),
      'm',
      undefined,
      lookup,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(usageOf(await result.response.text())['prompt_tokens_details']).toEqual({ cached_tokens: 80, cache_write_tokens: 0 })
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('fails open when the billing lookup rejects', async () => {
    const lookup = vi.fn<Lookup>(async () => { throw new Error('billing endpoint down') })
    const result = await bridgeTraeSoloStreamOrFail(
      traeStream([METADATA, REPLY, event('token_usage', ZERO_CACHE_USAGE), DONE]),
      'm',
      undefined,
      lookup,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const output = await result.response.text()
    expect(output).toContain('"finish_reason":"stop"')
    expect(usageOf(output)['prompt_tokens_details']).toEqual({ cached_tokens: 0, cache_write_tokens: 0 })
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('bounds a hanging billing lookup and keeps the stream usable', async () => {
    const lookup = vi.fn<Lookup>((_sessionId, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }))
    const result = await bridgeTraeSoloStreamOrFail(
      traeStream([METADATA, REPLY, event('token_usage', ZERO_CACHE_USAGE), DONE]),
      'm',
      undefined,
      lookup,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const output = await result.response.text()
    expect(output).toContain('"finish_reason":"stop"')
    expect(usageOf(output)['prompt_tokens_details']).toEqual({ cached_tokens: 0, cache_write_tokens: 0 })
  })

  it('only starts the lookup when the bridge is opted in', async () => {
    const sessionUsage = vi.fn<Lookup>(async () => ({ inputTokens: 100, outputTokens: 5, cacheReadTokens: 80 }))
    let enabled = false
    const upstream: TraeUpstreamClient = {
      async chatStream(): Promise<TraeChatResult> {
        return { ok: true, response: traeStream([METADATA, REPLY, event('token_usage', ZERO_CACHE_USAGE), DONE]) }
      },
      sessionUsage,
    }
    const bridge = new TraeSoloBridge(upstream, undefined, undefined, undefined, () => enabled)
    const off = await bridge.chatStream(JSON.stringify({ model: 'glm-5.2', messages: [] }))
    expect(off.ok).toBe(true)
    if (!off.ok) return
    await off.response.text()
    expect(sessionUsage).not.toHaveBeenCalled()

    enabled = true
    const on = await bridge.chatStream(JSON.stringify({ model: 'glm-5.2', messages: [] }))
    expect(on.ok).toBe(true)
    if (!on.ok) return
    expect(usageOf(await on.response.text())['prompt_tokens_details']).toEqual({ cached_tokens: 80, cache_write_tokens: 0 })
    expect(sessionUsage).toHaveBeenCalledTimes(1)
  })

  it('does not query billing for an answer discarded as DSML residue (issue #118)', async () => {
    const lookup = vi.fn<Lookup>(async () => ({ inputTokens: 100, outputTokens: 5, cacheReadTokens: 80 }))
    const result = await bridgeTraeSoloStreamOrFail(
      traeStream([
        METADATA,
        event('output', { response: '\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>' }),
        event('token_usage', ZERO_CACHE_USAGE),
        DONE,
      ]),
      'm',
      undefined,
      lookup,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(true)
    // The caller (#118) discards these bytes and retries; the billing lookup
    // must not be spent on a response that is never delivered.
    expect(await result.response.text()).toContain('</｜｜DSML｜｜ invoke')
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe('TraeSoloUpstreamClient.sessionUsage', () => {
  const credential = {
    accessToken: 'test-token-not-a-real-credential',
    userId: 'demo-user',
    host: 'https://trae-api-cn.mchost.guru',
    edition: 'solo',
    source: 'desktop',
    expiresAtMs: Date.now() + 1_000,
  } as TraeCredential
  const identity = {
    edition: 'solo',
    machineId: 'machine',
    deviceId: 'device',
    appVersion: '0.1.43',
    platform: 'darwin',
  } as TraeIdentity

  it('reads extra_info cache counters from the commercial session record', async () => {
    const calls: { url: string; body: unknown }[] = []
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as unknown })
        return new Response(JSON.stringify({
          user_usage_group_by_session: {
            session_id: 'sid-1',
            extra_info: { input_token: 5120, output_token: 8, cache_read_token: 4096, cache_write_token: 0 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    await expect(client.sessionUsage('sid-1')).resolves.toEqual({
      inputTokens: 5120,
      outputTokens: 8,
      cacheReadTokens: 4096,
      cacheWriteTokens: 0,
    })
    expect(calls).toEqual([{
      url: 'https://trae-api-cn.mchost.guru/api/v1/commercial/get_session_usage',
      body: { session_id: 'sid-1' },
    }])
  })

  it('rejects a record whose session_id or token counts do not fit', async () => {
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      fetchImpl: async () => new Response(JSON.stringify({
        user_usage_group_by_session: {
          session_id: 'another-session',
          extra_info: { input_token: 5120, output_token: 8, cache_read_token: 4096 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    await expect(client.sessionUsage('sid-1')).resolves.toBeUndefined()
  })

  it('is limited to the CN consumer route', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const client = new TraeSoloUpstreamClient({
      credential: async () => ({ ...credential, edition: 'sg', host: 'https://coresg-normal.trae.ai' }),
      identity: async () => identity,
      fetchImpl,
    })
    await expect(client.sessionUsage('sid-1')).resolves.toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('cacheUsageBackfill configuration switch', () => {
  it('is opt-in and reads volatile live references', () => {
    const parsed = unwrapVolatileDeep(Config({} as never)) as unknown as { cacheUsageBackfill?: unknown }
    expect(parsed.cacheUsageBackfill).toBe(false)
    expect(cacheUsageBackfillEnabled({} as never)).toBe(false)
    expect(cacheUsageBackfillEnabled({ cacheUsageBackfill: { get: () => true } } as never)).toBe(true)
    expect(cacheUsageBackfillEnabled({ cacheUsageBackfill: true } as never)).toBe(true)
  })
})
