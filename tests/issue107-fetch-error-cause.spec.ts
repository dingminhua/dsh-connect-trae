/**
 * ISSUE #107 — Node's `fetch` throws the same `TypeError: fetch failed` for
 * every network failure; the real reason lives in `error.cause`. The transport
 * message must append the short cause code so DNS / refused / reset / proxy-cut
 * are distinguishable in the card, the pool record, and issue reports.
 *
 * Constraint: the appended text must come AFTER `fetch failed`, so the
 * `/transport error:.*fetch failed/iu` discrimination keeps matching.
 */
import { describe, expect, it, vi } from 'vitest'
import type { TraeCredential } from '../src/auth.ts'
import type { TraeIdentity } from '../src/identity.ts'
import { describeFetchError } from '../src/fetch-error.ts'
import { TraeRawChatUpstreamClient } from '../src/raw-upstream.ts'
import { TraeSoloUpstreamClient } from '../src/solo.ts'
import { bridgeTraeSoloStreamOrFail } from '../src/solo-bridge.ts'

const credential: TraeCredential = { accessToken: 'at', userId: 'uid', host: 'https://host', expiresAtMs: Date.now() + 1000, edition: 'cn', source: 'desktop' }
const identity: TraeIdentity = { edition: 'cn', machineId: 'machine', deviceId: 'device', platform: 'darwin' }
const config = { model: 'glm-5.2', configName: 'glm-5.2', promptSet: 'chat_completion', passBackReasoning: true }
const NETWORK = /transport error:.*fetch failed/iu

function fetchError(code: string): TypeError {
  const error = new TypeError('fetch failed')
  Object.defineProperty(error, 'cause', { value: Object.assign(new Error(code), { code }) })
  return error
}

describe('describeFetchError (#107)', () => {
  it('appends the cause code after `fetch failed`', () => {
    const described = describeFetchError(fetchError('ENOTFOUND'))
    expect(described).toBe('TypeError: fetch failed [ENOTFOUND]')
    expect(`transport error: ${described}`).toMatch(NETWORK)
  })

  it('covers refused / reset / timeout codes the same way', () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT']) {
      const described = describeFetchError(fetchError(code))
      expect(described, code).toBe(`TypeError: fetch failed [${code}]`)
      expect(`transport error: ${described}`, code).toMatch(NETWORK)
    }
  })

  it('uses the cause constructor name when there is no code', () => {
    const error = new TypeError('fetch failed')
    Object.defineProperty(error, 'cause', { value: new RangeError('weird socket state') })
    expect(describeFetchError(error)).toBe('TypeError: fetch failed [RangeError]')
  })

  it('leaves a cause-less error untouched (cancel / timeout self-describe)', () => {
    expect(describeFetchError(new TypeError('fetch failed'))).toBe('TypeError: fetch failed')
    expect(describeFetchError(new Error('no response within 30000ms'))).toBe('Error: no response within 30000ms')
    const abort = new Error('This operation was aborted')
    abort.name = 'AbortError'
    expect(describeFetchError(abort)).toBe('AbortError: This operation was aborted')
  })
})

describe('transport error wiring (#107)', () => {
  it('SOLO chatStream carries the cause code in its 502 message', async () => {
    const client = new TraeSoloUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      fetchImpl: vi.fn(async () => { throw fetchError('ECONNRESET') }) as unknown as typeof fetch,
    })
    const result = await client.chatStream(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }))
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected a transport failure')
    expect(result.status).toBe(0)
    expect(result.kind).toBe('server')
    expect(result.message).toContain('[ECONNRESET]')
  })

  it('Raw Chat v2 chatStream carries the cause code in its 502 message', async () => {
    const client = new TraeRawChatUpstreamClient({
      credential: async () => credential,
      identity: async () => identity,
      config,
      fetchImpl: vi.fn(async () => { throw fetchError('ENOTFOUND') }) as unknown as typeof fetch,
    })
    const result = await client.chatStream(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }))
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected a transport failure')
    expect(result.status).toBe(0)
    expect(result.kind).toBe('server')
    expect(result.message).toContain('[ENOTFOUND]')
  })

  it('SSE stream peek carries the cause code when the body reader throws', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(fetchError('ECONNREFUSED')) },
    })
    const result = await bridgeTraeSoloStreamOrFail(new Response(body, { status: 200 }), 'm')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected a transport failure')
    expect(result.status).toBe(0)
    expect(result.kind).toBe('server')
    expect(result.message).toContain('[ECONNREFUSED]')
  })
})
