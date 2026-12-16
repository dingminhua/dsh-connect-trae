import { describe, expect, it } from 'vitest'
import { TraeSoloBridge } from '../src/solo-bridge.ts'
import type { TraeUpstreamClient } from '../src/upstream.ts'

function bridgeOver(captured: string[]): TraeSoloBridge {
  const upstream: TraeUpstreamClient = {
    async chatStream(body) {
      captured.push(body)
      return { ok: true, response: new Response('event: done\ndata: {"finish_reason":"stop"}\n\n', { headers: { 'content-type': 'text/event-stream' } }) }
    },
  }
  return new TraeSoloBridge(upstream)
}

function body(messages: unknown[]): string {
  return JSON.stringify({ model: 'deepseek-v4.1-flash', messages })
}

describe('historical reasoning mirror (#137)', () => {
  it('mirrors reasoning_content onto an absent reasoning field', async () => {
    const captured: string[] = []
    await bridgeOver(captured).chatStream(body([
      { role: 'assistant', content: 'COMMIT:40', reasoning_content: 'secret 73918264' },
      { role: 'tool', content: 'pong' },
    ]))
    const sent = JSON.parse(captured[0]!) as { messages: Array<Record<string, unknown>> }
    expect(sent.messages[0]?.['reasoning']).toBe('secret 73918264')
    expect(sent.messages[0]?.['reasoning_content']).toBe('secret 73918264')
  })

  it('never overwrites an existing reasoning value', async () => {
    const captured: string[] = []
    await bridgeOver(captured).chatStream(body([
      { role: 'assistant', content: 'a', reasoning_content: 'rc', reasoning: 'keep' },
      { role: 'assistant', content: 'b', reasoning_content: 'rc', reasoning: '' },
      { role: 'assistant', content: 'c', reasoning_content: 'rc', reasoning: null },
    ]))
    const sent = JSON.parse(captured[0]!) as { messages: Array<Record<string, unknown>> }
    expect(sent.messages.map(message => message['reasoning'])).toEqual(['keep', '', null])
  })

  it('ignores non-assistant messages and empty reasoning', async () => {
    const captured: string[] = []
    await bridgeOver(captured).chatStream(body([
      { role: 'user', content: 'u', reasoning_content: 'not-history' },
      { role: 'assistant', content: 'a', reasoning_content: '' },
    ]))
    const sent = JSON.parse(captured[0]!) as { messages: Array<Record<string, unknown>> }
    expect(sent.messages[0]).not.toHaveProperty('reasoning')
    expect(sent.messages[1]).not.toHaveProperty('reasoning')
  })
})
