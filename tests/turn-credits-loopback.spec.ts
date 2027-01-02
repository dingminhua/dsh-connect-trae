/**
 * Per-turn Trae credits through the REAL loopback pipeline.
 *
 * The unit stub in `turn-credits-adapter.spec.ts` only proves the adapter's
 * own bookkeeping. This file lets the real pi-ai HTTP client talk to the real
 * `createTraeShim`: the stub upstream client returns an OpenAI-shaped SSE
 * stream carrying a `credits` counter on its usage chunk, exactly as the
 * bridge does when the upstream reports one.
 *
 * What is exercised end to end:
 *   adapter.stream()
 *     → pi-ai openai-completions HTTP request (model.headers)
 *       → shim reads x-dsh-trae-credit-request and installs sseCreditTap
 *         → forwarded bytes are read for usage.credits
 *     → kernel usage chunk gains `traeCredits`
 *
 * If the correlation header is dropped anywhere, the shim forwards without a
 * tap, the registry stays empty, and the usage chunk carries no `traeCredits`.
 */

import { afterEach, describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createTraeShim, type TraeShim } from '../src/shim.ts'
import { createTraeAdapter, TRAE_PROVIDER } from '../src/adapter.ts'
import { TraeCatalog } from '../src/catalog.ts'
import type { TraeChatResult, TraeUpstreamClient } from '../src/upstream.ts'

const MODEL_ID = 'deepseek-v4.1-flash'
const CREDIT = 0.42

/** OpenAI-style SSE body; `usage` rides the final chunk before `[DONE]`. */
function sseBody(usage: Record<string, unknown> | undefined): string {
  const base = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 0, model: MODEL_ID }
  const frames = [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
    {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      ...usage === undefined ? {} : { usage },
    },
  ]
  return frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
}

/** An upstream that always answers a complete stream, whatever the request. */
function stubUpstream(usage: Record<string, unknown> | undefined): TraeUpstreamClient {
  return {
    async chatStream(): Promise<TraeChatResult> {
      return {
        ok: true,
        response: new Response(sseBody(usage), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      }
    },
  }
}

const live: TraeShim[] = []
afterEach(async () => {
  for (const shim of live.splice(0)) await shim.close()
})

async function runThroughRealShim(usage: Record<string, unknown> | undefined): Promise<StreamChunk[]> {
  const catalog = new TraeCatalog('cn')
  catalog.set([{ id: MODEL_ID, name: 'DeepSeek-V4.1-Flash', contextWindow: 200_000, maxContextWindow: 200_000 }])
  const shim = createTraeShim({ catalog, client: stubUpstream(usage) })
  live.push(shim)
  await shim.ready
  const built = createTraeAdapter({ shim, catalog, provider: TRAE_PROVIDER, displayName: 'Trae' })
  const options = {
    provider: TRAE_PROVIDER,
    model: MODEL_ID,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  } as unknown as GenerateOptions
  const chunks: StreamChunk[] = []
  for await (const chunk of built.adapter.stream(options)) chunks.push(chunk)
  return chunks
}

function usageOf(chunks: readonly StreamChunk[]): Record<string, unknown> | undefined {
  return (chunks.find(chunk => chunk.type === 'usage') as { usage?: Record<string, unknown> } | undefined)?.usage
}

describe('per-turn Trae credits — real shim + real pi-ai HTTP client', () => {
  it('reads the charge off the forwarded SSE usage frame and attaches it to the kernel usage chunk', async () => {
    const chunks = await runThroughRealShim({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, credits: CREDIT })
    expect(usageOf(chunks)).toMatchObject({ inputTokens: 3, outputTokens: 2, totalTokens: 5, traeCredits: CREDIT })
  })

  it('leaves usage untouched when the upstream usage carries no credit counter', async () => {
    const chunks = await runThroughRealShim({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 })
    const usage = usageOf(chunks)
    expect(usage).toMatchObject({ inputTokens: 3, outputTokens: 2, totalTokens: 5 })
    expect(usage).not.toHaveProperty('traeCredits')
  })
})
