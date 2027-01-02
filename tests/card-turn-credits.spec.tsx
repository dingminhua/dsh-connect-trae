// @vitest-environment jsdom
/**
 * The per-Turn credit reading under a finalized assistant message.
 *
 * The readout has no fetch and no Host store of its own: it is a pure function
 * of the chat nodes plus one selector hook. That is why these cases drive it
 * with plain objects — the risk they pin is the READING (summing one Turn's
 * requests, telling a hole from a zero, ignoring another plugin's usage), not the
 * plumbing that gets the snapshot here.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { TraeTurnCredits, chatNodesOf, turnCreditsForMessage } from '../src/client/TurnCredits.tsx'
import type { ChatSnapshotLike, UseChatLike } from '../src/client/TurnCredits.tsx'
import { zh } from '../src/client/locales.ts'
import type { TraeSettingsKey } from '../src/client/locales.ts'

/** The REAL Chinese copy with placeholders filled, so the assertions read like the screen. */
const t = (key: TraeSettingsKey, params?: Record<string, unknown>): string =>
  zh[key].replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

type Translate = (key: TraeSettingsKey, params?: Record<string, unknown>) => string

/**
 * A settled `assistant` node, the flat shape one Host line publishes.
 *
 * `usage` is left out entirely when the argument is `undefined`: "no usage at
 * all" and "usage with no charge key" are different inputs, and the component
 * must treat both as "nothing reported".
 */
function assistantNode(messageId: string, turn: number, usage?: Record<string, unknown>) {
  return {
    kind: 'assistant',
    messageId,
    data: {
      status: 'settled',
      turn,
      step: 0,
      blocks: [],
      time: 0,
      ...(usage === undefined ? {} : { usage }),
    },
  }
}

/** The nested shape: an `assistant-step` whose finalized reply carries the usage. */
function stepNode(messageId: string, turn: number, usage: Record<string, unknown>, status = 'settled') {
  return {
    kind: 'assistant-step',
    data: {
      status,
      turn,
      finalNode: { messageId, usage },
    },
  }
}

/** Charge `credits` on a flat node. */
function charged(messageId: string, turn: number, credits: number) {
  return assistantNode(messageId, turn, { traeCredits: credits })
}

/**
 * The selector hook the session slot injects, over one fixed node list.
 *
 * A new container object per call on purpose: the component caches its index per
 * nodes collection, and reusing one across cases would hand a later case the
 * previous case's sum.
 */
function useChatOver(nodes: readonly unknown[]): UseChatLike {
  const container: ChatSnapshotLike = { legacy: { nodes } }
  return selector => selector(container)
}

/** Render one message's reading and return the drawn text, if anything was drawn. */
function readout(messageId: string, nodes: readonly unknown[]): string | undefined {
  const { container, unmount } = render(
    <TraeTurnCredits messageId={messageId} useChat={useChatOver(nodes)} t={t as Translate} />,
  )
  const span = container.querySelector('.dsm-trae-turn-footer-credits')
  const text = span?.textContent ?? undefined
  unmount()
  return text
}

afterEach(() => { cleanup() })

describe('per-Turn Trae credit reading', () => {
  it('sums every request in the Turn, not just the one that ended it', () => {
    // A tool round trip re-enters the model, so one Turn can be billed twice.
    // Showing only the last request would print a fragment as the whole cost.
    const nodes = [charged('m1', 1, 1.5), charged('m2', 2, 9), charged('m3', 1, 0.25)]
    expect(readout('m1', nodes)).toBe('Trae · 本轮消耗 1.75 积分')
    expect(readout('m3', nodes)).toBe('Trae · 本轮消耗 1.75 积分')
  })

  it('keeps another Turn out of the sum', () => {
    const nodes = [charged('m1', 1, 1.5), charged('m2', 2, 9)]
    expect(readout('m2', nodes)).toBe('Trae · 本轮消耗 9 积分')
  })

  it('reads a Turn whose reply arrives as a settled assistant-step', () => {
    const nodes = [stepNode('m1', 1, { traeCredits: 2.5 })]
    expect(readout('m1', nodes)).toBe('Trae · 本轮消耗 2.5 积分')
  })

  it('draws nothing while the Step is still running', () => {
    // A running Step has not reported a charge and has no id to file one under.
    const nodes = [stepNode('m1', 1, { traeCredits: 2.5 }, 'running')]
    expect(readout('m1', nodes)).toBeUndefined()
  })

  it('switches to the "reported" wording when the Turn was interrupted', () => {
    const nodes = [assistantNode('m1', 1, { traeCredits: 1 }) , {
      kind: 'assistant',
      messageId: 'm2',
      data: { status: 'interrupted', turn: 1, step: 1, blocks: [], time: 0, usage: { traeCredits: 2 } },
    }]
    expect(readout('m1', nodes)).toBe('Trae · 本轮已报 3 积分')
  })

  it('treats a non-numeric charge as a hole rather than as zero', () => {
    const nodes = [charged('m1', 1, 1), assistantNode('m2', 1, { traeCredits: 'n/a' })]
    expect(readout('m1', nodes)).toBe('Trae · 本轮已报 1 积分')
  })

  it('names a reported zero as unconfirmed instead of free', () => {
    const nodes = [assistantNode('m1', 1, { traeCredits: 0 })]
    expect(readout('m1', nodes)).toBe('Trae · 上游报告 0 积分（实际扣费未确认）')
  })

  it('draws nothing for a Turn whose usage carries no charge at all', () => {
    // The whole point of the key test: only this plugin's adapter writes
    // `traeCredits`, so its absence means this Turn was not billed by Trae.
    const nodes = [assistantNode('m1', 1, { inputTokens: 10 }), assistantNode('m2', 1)]
    expect(readout('m1', nodes)).toBeUndefined()
  })

  it('draws nothing for a message in no known Turn', () => {
    expect(readout('nope', [charged('m1', 1, 1)])).toBeUndefined()
  })

  it('renders nothing on a Host that declares the seat without the Chat reader', () => {
    const { container } = render(<TraeTurnCredits messageId="m1" t={t as Translate} />)
    expect(container.querySelector('.dsm-trae-turn-footer-credits')).toBeNull()
  })

  it('prints sub-0.001 charges as a floor instead of as zero', () => {
    // A real charge that rounds to `0` would read as "free", which is a lie the
    // zero copy above already refuses to tell.
    expect(readout('m1', [charged('m1', 1, 0.0004)])).toBe('Trae · 本轮消耗 <0.001 积分')
  })
})

describe('chat snapshot shapes', () => {
  it('reads a legacy node array', () => {
    const nodes = [charged('m1', 1, 1)]
    expect(chatNodesOf({ legacy: { nodes } })).toBe(nodes)
  })

  it('reads a store exposing values()', () => {
    const nodes = [charged('m1', 1, 1)]
    expect([...(chatNodesOf({ nodes: { values: () => nodes } }) ?? [])]).toEqual(nodes)
  })

  it('reads an order list through the store', () => {
    const nodes = [charged('m1', 1, 1)]
    const snapshot = { nodes: { get: (key: unknown) => nodes[key as number] }, order: [0] }
    expect([...(chatNodesOf(snapshot) ?? [])]).toEqual(nodes)
  })

  it('reports an unloaded snapshot as undefined rather than as empty', () => {
    // "Not loaded yet" and "loaded and empty" must stay distinguishable, so the
    // component can tell a missing snapshot from a Turn with no charge.
    expect(chatNodesOf(undefined)).toBeUndefined()
    expect(chatNodesOf({})).toBeUndefined()
  })
})

describe('turnCreditsForMessage', () => {
  it('returns the same Turn accumulator for every message in it', () => {
    const nodes = [charged('m1', 1, 1), charged('m2', 1, 2)]
    const first = turnCreditsForMessage(nodes, 'm1')
    const second = turnCreditsForMessage(nodes, 'm2')
    expect(first?.amount).toBe(3)
    expect(second).toBe(first)
  })
})
