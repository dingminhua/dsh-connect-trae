import { describe, expect, it } from 'vitest'
import { bridgeTraeSoloStreamOrFail, looksLikeDsmlResidue, TraeSoloBridge } from '../src/solo-bridge.ts'
import type { TraeUpstreamClient } from '../src/upstream.ts'

/**
 * Issue #118: a turn whose entire assistant text is DeepSeek's own tool-call
 * markup (`</｜｜DSML｜｜ invoke>`, `</｜｜DSML｜｜ calls>`) reaches the client as a
 * plain `finish_reason: "stop"` with no `tool_calls` at all.
 *
 * Nothing downstream can tell that apart from a model that answered with an
 * empty message, so the turn is silently wasted: the agent loop sees an
 * assistant message with nothing to do and ends, and the residue is written
 * into the history where it reinforces itself on the next turn.
 *
 * The bridge cannot repair the markup — the opening tags never arrived. What it
 * CAN do is recognise the residue, which is what these tests pin down: the
 * detector, the peek that has to look past the first delta to see it, and the
 * single transparent retry the bridge class performs.
 */

/** A Trae SSE body. */
function traeStream(events: string[]): Response {
  return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } })
}

/** The exact text issue #118 recorded, byte for byte. */
const RESIDUE = '\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'

/** A Trae SSE body that arrives in SEPARATE network chunks. */
function traeStreamChunks(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

/** One `event: output` frame carrying assistant text. */
function outputFrame(text: string): string {
  return `event: output\ndata: ${JSON.stringify({ response: text })}\n\n`
}

const DONE_FRAME = 'event: done\ndata: {"finish_reason":"stop"}\n\n'

/** A stream whose whole answer is the residue, split the way Trae sent it. */
function residueStream(): Response {
  return traeStream([
    'event: metadata\ndata: {"name":"trae"}\n\n',
    outputFrame('\n</｜｜DSML｜｜ invoke'),
    outputFrame('>\n'),
    outputFrame('</｜｜DSML｜｜'),
    outputFrame(' calls'),
    outputFrame('>'),
    DONE_FRAME,
  ])
}

/** The same shape, but the model actually answered. */
function healthyStream(): Response {
  return traeStream([outputFrame('好的，我先看一下这个文件。'), DONE_FRAME])
}

/**
 * The residue the way a real stream delivers it: one delta per network chunk.
 *
 * This is not a variant for its own sake. Every other fixture here joins the
 * deltas into one `Response` body, so the whole residue is folded in a single
 * chunk and `done` arrives in that same chunk. A first version of the peek
 * therefore passed every test while failing on the wire: its "is this still
 * markup?" test rejected a COMPLETE tag, so the first `</｜｜DSML｜｜ invoke>` read
 * as a real answer, the peek released before `done`, and `residueOnly` was false
 * for every stream that split the residue across chunks.
 */
function residueStreamPerChunk(): Response {
  return traeStreamChunks([
    'event: metadata\ndata: {"name":"trae"}\n\n',
    outputFrame('\n</｜｜DSML｜｜ invoke'),
    outputFrame('>\n'),
    outputFrame('</｜｜DSML｜｜'),
    outputFrame(' calls'),
    outputFrame('>'),
    DONE_FRAME,
  ])
}

describe('issue #118: looksLikeDsmlResidue', () => {
  it('recognises the exact residue issue #118 recorded', () => {
    expect(looksLikeDsmlResidue(RESIDUE)).toBe(true)
  })

  it('recognises the residue with no leading newline', () => {
    expect(looksLikeDsmlResidue('</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>')).toBe(true)
  })

  it('recognises a lone closing tag', () => {
    expect(looksLikeDsmlResidue('</｜｜DSML｜｜ parameter>')).toBe(true)
  })

  it('recognises an opening tag too, because the shape is the same markup', () => {
    expect(looksLikeDsmlResidue('<｜｜DSML｜｜tool_calls>')).toBe(true)
  })

  it('recognises ASCII bars, which some gateways re-spell', () => {
    expect(looksLikeDsmlResidue('</||DSML|| invoke>\n</||DSML|| calls>')).toBe(true)
  })

  it('accepts a trailing partial tag, because the answer may be cut mid-tag', () => {
    expect(looksLikeDsmlResidue('</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ cal')).toBe(true)
  })

  it('rejects ordinary prose', () => {
    expect(looksLikeDsmlResidue('好的，我先看一下这个文件。')).toBe(false)
  })

  it('rejects an empty answer', () => {
    expect(looksLikeDsmlResidue('')).toBe(false)
    expect(looksLikeDsmlResidue('   \n  ')).toBe(false)
  })

  it('rejects markup followed by real prose', () => {
    // Issue #118's second occurrence: the residue opened the message and the
    // model then went on to answer. That turn was NOT wasted, so retrying it
    // would duplicate work.
    expect(looksLikeDsmlResidue(`</｜｜DSML｜｜ parameter>\n我来看看这个文件。`)).toBe(false)
  })

  it('rejects prose followed by markup', () => {
    expect(looksLikeDsmlResidue(`先说明一下：\n</｜｜DSML｜｜ calls>`)).toBe(false)
  })

  it('rejects HTML, which also starts with a tag', () => {
    expect(looksLikeDsmlResidue('<div class="x">hi</div>')).toBe(false)
  })

  it('rejects a lone angle bracket only when nothing else was there', () => {
    // A single `<` with no tag is not evidence of markup; a turn that answered
    // `<` alone is a model glitch, not this defect.
    expect(looksLikeDsmlResidue('<')).toBe(false)
  })

  it('rejects a real tool call, which carries the name and the arguments', () => {
    // Review on PR #134: `</｜｜DSML｜｜ invoke>` holds nothing, but
    // `<｜｜DSML｜｜ invoke name="read" args="{}">` holds the whole call. The
    // second is a tool call the bridge must not discard and retry — the retry
    // would re-run it, or lose it entirely if the second answer is prose.
    expect(looksLikeDsmlResidue('<｜｜DSML｜｜ invoke name="read" args="{}">')).toBe(false)
    expect(looksLikeDsmlResidue('<｜｜DSML｜｜ invoke name="read">')).toBe(false)
    expect(looksLikeDsmlResidue('<｜｜DSML｜｜tool_calls> <｜｜DSML｜｜ invoke name="read" args="{}">')).toBe(false)
  })

  it('rejects a half-written tool call, which already has its name', () => {
    expect(looksLikeDsmlResidue('<｜｜DSML｜｜ invoke name="read" args="{\\"pa')).toBe(false)
  })

  it('still accepts a nameless wrapper tag, which is what #118 actually saw', () => {
    expect(looksLikeDsmlResidue('<｜｜DSML｜｜tool_calls>')).toBe(true)
    expect(looksLikeDsmlResidue('<｜｜DSML｜｜ invoke>')).toBe(true)
  })
})

describe('issue #118: the peek must look past the first delta', () => {
  it('reports residueOnly for a stream whose whole answer is the residue', async () => {
    const result = await bridgeTraeSoloStreamOrFail(residueStream(), 'deepseek-v4.1-flash')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(true)
  })

  it('reports residueOnly when each delta arrives in its own chunk', async () => {
    // The shape that actually reaches the wire. See residueStreamPerChunk.
    const result = await bridgeTraeSoloStreamOrFail(residueStreamPerChunk(), 'deepseek-v4.1-flash')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(true)
    await result.response.body?.cancel().catch(() => {})
  })

  it('reports residueOnly when usage arrives before done, one chunk per delta', async () => {
    // Issue #118's own stream sent `token_usage` BEFORE `done`; requiring its
    // absence would have missed the exact case this exists for.
    const result = await bridgeTraeSoloStreamOrFail(traeStreamChunks([
      outputFrame('\n</｜｜DSML｜｜ invoke'),
      outputFrame('>\n'),
      outputFrame('</｜｜DSML｜｜'),
      outputFrame(' calls'),
      outputFrame('>'),
      'event: usage\ndata: {"token_usage":{"prompt_tokens":132585,"completion_tokens":42}}\n\n',
      DONE_FRAME,
    ]), 'deepseek-v4.1-flash')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(true)
    await result.response.body?.cancel().catch(() => {})
  })

  it('reports residueOnly when a real tool call is written across chunks', async () => {
    // The reverse direction: a call that carries its name must never be
    // retried, and splitting it across chunks must not turn it into residue.
    const result = await bridgeTraeSoloStreamOrFail(traeStreamChunks([
      outputFrame('<｜｜DSML｜｜ invoke'),
      outputFrame(' name="read"'),
      outputFrame(' args="{}">'),
      DONE_FRAME,
    ]), 'deepseek-v4.1-flash')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
    await result.response.text()
  })

  it('does not hold a healthy answer that arrives one delta per chunk', async () => {
    // The per-chunk shape must not cost latency for a real answer either.
    const result = await Promise.race([
      bridgeTraeSoloStreamOrFail(traeStreamChunks([
        outputFrame('好的'),
        outputFrame('，我先看'),
        outputFrame('一下这个文件。'),
        DONE_FRAME,
      ]), 'm'),
      new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), 1_000) }),
    ])
    expect(result).not.toBe('timeout')
    if (result === 'timeout') return
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
    await result.response.text()
  })

  it('still replays the residue verbatim, so a caller that does not retry sees today’s bytes', async () => {
    const result = await bridgeTraeSoloStreamOrFail(residueStream(), 'deepseek-v4.1-flash')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    // The upstream sends the residue as several deltas, so it is not contiguous
    // in the bridged output; the pieces are what has to survive untouched.
    expect(text).toContain('</｜｜DSML｜｜ invoke')
    expect(text).toContain(' calls')
    expect(text).toContain('"finish_reason":"stop"')
    expect(text).toContain('data: [DONE]')
  })

  it('does not report residueOnly for a healthy answer', async () => {
    const result = await bridgeTraeSoloStreamOrFail(healthyStream(), 'deepseek-v4.1-flash')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
    await result.response.text()
  })

  it('does not report residueOnly when the residue is followed by a real answer', async () => {
    const result = await bridgeTraeSoloStreamOrFail(traeStream([
      outputFrame('</｜｜DSML｜｜ parameter>\n'),
      outputFrame('我来看看这个文件。'),
      DONE_FRAME,
    ]), 'deepseek-v4.1-flash')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
    await result.response.text()
  })

  it('does not report residueOnly when a tool call arrived alongside the text', async () => {
    const result = await bridgeTraeSoloStreamOrFail(traeStream([
      outputFrame(RESIDUE),
      'event: output\ndata: {"response":"","tool_calls":[{"index":0,"id":"call-1","type":"function","function_call":{"name":"read","arguments":"{}"}}]}\n\n',
      DONE_FRAME,
    ]), 'deepseek-v4.1-flash')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
    await result.response.text()
  })

  it('releases the peek on a tool-call-only delta, without waiting for done', async () => {
    // Review on PR #134: a delta that carries `tool_calls` and no text is an
    // answer. Before this, only text released the peek, so a tool call held the
    // response headers until `done`/usage/settle — the old rule released here
    // and that behaviour has to survive. The stream never sends `done`.
    const encoder = new TextEncoder()
    const stalling = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          'event: output\ndata: {"response":"","tool_calls":[{"index":0,"id":"call-1","type":"function","function_call":{"name":"read","arguments":"{}"}}]}\n\n',
        ))
      },
    })
    const result = await Promise.race([
      bridgeTraeSoloStreamOrFail(new Response(stalling, { headers: { 'content-type': 'text/event-stream' } }), 'm'),
      new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), 1_000) }),
    ])
    expect(result).not.toBe('timeout')
    if (result === 'timeout') return
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
    // The stream never ends, so reading it would block; releasing the peek is
    // the whole claim, and cancelling keeps the reader from leaking.
    await result.response.body?.cancel().catch(() => {})
  })

  it('does not hold a reasoning-only stream waiting for done', async () => {
    // A thinking model emits reasoning before its first visible token, with
    // `response: ""`. The old rule ("any delta is an answer") released here; the
    // text-only rule did not, so the headers were held for the whole thinking
    // phase. Measured >1s on a stream whose first visible token never came.
    const encoder = new TextEncoder()
    const stalling = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          `event: output\ndata: ${JSON.stringify({ response: '', reasoning_content: '让我想想…' })}\n\n`,
        ))
      },
    })
    const result = await Promise.race([
      bridgeTraeSoloStreamOrFail(new Response(stalling, { headers: { 'content-type': 'text/event-stream' } }), 'm'),
      new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), 1_000) }),
    ])
    expect(result).not.toBe('timeout')
    if (result === 'timeout') return
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
    await result.response.body?.cancel().catch(() => {})
  })

  it('does not hold a healthy answer waiting for the stream to end', async () => {
    // The whole point of the author's objection in #118 is that buffering every
    // request would cost first-byte latency. A prose delta must end the peek
    // immediately, so this stream never sends `done` at all.
    const encoder = new TextEncoder()
    const stalling = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(outputFrame('正在读取文件…')))
      },
    })
    const result = await Promise.race([
      bridgeTraeSoloStreamOrFail(new Response(stalling, { headers: { 'content-type': 'text/event-stream' } }), 'm'),
      new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), 1_000) }),
    ])
    expect(result).not.toBe('timeout')
    if (result === 'timeout') return
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
  })

  it('does not hold an answer that merely starts with an angle bracket', async () => {
    const result = await Promise.race([
      bridgeTraeSoloStreamOrFail(traeStreamChunks([
        outputFrame('<div>'),
        outputFrame('hello</div>'),
      ]), 'm'),
      new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), 1_000) }),
    ])
    expect(result).not.toBe('timeout')
    if (result === 'timeout') return
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.residueOnly).toBe(false)
    await result.response.text()
  })
})

describe('issue #118: one transparent retry', () => {
  /** A bridge over a fake upstream that answers with the given bodies in order. */
  function bridgeOver(bodies: Array<() => Response>): { bridge: TraeSoloBridge, calls: string[] } {
    const calls: string[] = []
    const upstream: TraeUpstreamClient = {
      async chatStream(bodyJson) {
        calls.push(bodyJson)
        const next = bodies[Math.min(calls.length - 1, bodies.length - 1)]
        return { ok: true, response: next!() }
      },
    }
    return { bridge: new TraeSoloBridge(upstream), calls }
  }

  const withTools = JSON.stringify({
    model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'read the file' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }],
  })

  it('retries the turn once and returns the second answer', async () => {
    const { bridge, calls } = bridgeOver([residueStream, healthyStream])
    const result = await bridge.chatStream(withTools)
    expect(calls).toHaveLength(2)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    expect(text).toContain('好的')
    expect(text).not.toContain('DSML')
  })

  it('does not retry a healthy turn', async () => {
    const { bridge, calls } = bridgeOver([healthyStream])
    const result = await bridge.chatStream(withTools)
    expect(calls).toHaveLength(1)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    await result.response.text()
  })

  it('gives up after one retry, handing over the second residue unchanged', async () => {
    // Two residues in a row means this is not a transient glitch. The bridge
    // must not loop, and it must not invent a failure kind the account pool
    // would act on — the caller sees exactly what it sees today.
    const { bridge, calls } = bridgeOver([residueStream, residueStream])
    const result = await bridge.chatStream(withTools)
    expect(calls).toHaveLength(2)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const text = await result.response.text()
    // Split across deltas upstream, so assert the pieces, not one contiguous run.
    expect(text).toContain('</｜｜DSML｜｜')
    expect(text).toContain(' calls')
    expect(text).toContain('"finish_reason":"stop"')
  })

  it('does not retry a turn that declared no tools', async () => {
    // Without a declared tool the model cannot have been trying to call one, so
    // the markup is a model glitch and a second request would only cost tokens.
    const { bridge, calls } = bridgeOver([residueStream, healthyStream])
    const result = await bridge.chatStream(JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'hello' }],
    }))
    expect(calls).toHaveLength(1)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    await result.response.text()
  })

  it('does not retry when the caller already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const { bridge, calls } = bridgeOver([residueStream, healthyStream])
    const result = await bridge.chatStream(withTools, controller.signal)
    expect(calls).toHaveLength(1)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    await result.response.text()
  })

  it('retries with the same prepared body, not the raw one', async () => {
    // The retry must replay exactly the request the first attempt sent: a
    // second pass through the model-id mapping could rewrite the casing again.
    const { bridge, calls } = bridgeOver([residueStream, healthyStream])
    await bridge.chatStream(withTools)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toBe(calls[0])
  })

  it('logs the retry so a wasted turn is visible afterwards', async () => {
    const logs: Array<{ message: string, detail: unknown }> = []
    const upstream: TraeUpstreamClient = {
      async chatStream() {
        return { ok: true, response: logs.length === 0 ? residueStream() : healthyStream() }
      },
    }
    const bridge = new TraeSoloBridge(upstream, undefined, undefined, (message, detail) => { logs.push({ message, detail }) })
    const result = await bridge.chatStream(withTools)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    await result.response.text()
    expect(logs.some(entry => entry.message.includes('DSML'))).toBe(true)
  })

  it('passes an upstream failure through without a retry of its own', async () => {
    // A real refusal already has its own account-pool handling; the residue
    // retry must not stand in front of it.
    const calls: string[] = []
    const upstream: TraeUpstreamClient = {
      async chatStream(bodyJson) {
        calls.push(bodyJson)
        return { ok: false, status: 429, kind: 'soft_rate', message: 'shared queue full' }
      },
    }
    const bridge = new TraeSoloBridge(upstream)
    const result = await bridge.chatStream(withTools)
    expect(calls).toHaveLength(1)
    expect(result.ok).toBe(false)
  })
})
