// @vitest-environment jsdom
/**
 * Rendering Trae credits in a Turn shared with another channel.
 *
 * Each plugin's footer only reads the key its own adapter writes (`traeCredits`)
 * and sums it across every request of the owning Turn; the host's
 * `conversation.chat.assistant-actions` list seat mounts each registrant side by
 * side with the closing message's `messageId`. These cases pin that Trae still
 * finds its own figure on every node shape the host publishes, without summing
 * another plugin's counter and without depending on which channel closed the Turn.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { TraeTurnCredits, turnCreditsForMessage } from '../src/client/TurnCredits.tsx'
import type { ChatSnapshotLike, UseChatLike } from '../src/client/TurnCredits.tsx'
import { zh } from '../src/client/locales.ts'
import type { TraeSettingsKey } from '../src/client/locales.ts'

const t = (key: TraeSettingsKey, params?: Record<string, unknown>): string =>
  zh[key].replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

/** Real `AssistantMessageNode` flat shape: `turn` / `usage` on the node itself, no `data`. */
function flatAssistant(messageId: string, turn: number, usage?: Record<string, unknown>, interrupted?: boolean) {
  return {
    kind: 'assistant',
    messageId,
    turn,
    step: 1,
    blocks: [{ kind: 'text', text: 'reply' }],
    time: 0,
    ...(usage === undefined ? {} : { usage }),
    ...(interrupted === true ? { interrupted: true } : {}),
  }
}

function stepNode(messageId: string, turn: number, usage?: Record<string, unknown>, status = 'settled') {
  return {
    kind: 'assistant-step',
    data: {
      status,
      turn,
      ...(usage === undefined ? {} : { usage }),
      ...(messageId === '' ? {} : { finalNode: { kind: 'assistant', messageId, usage } }),
    },
  }
}

function readout(messageId: string, nodes: readonly unknown[]): string | undefined {
  const container: ChatSnapshotLike = { legacy: { nodes } }
  const useChat: UseChatLike = selector => selector(container)
  const { container: host, unmount } = render(
    <TraeTurnCredits messageId={messageId} useChat={useChat} t={t} />,
  )
  const text = host.querySelector('.dsm-trae-turn-footer-credits')?.textContent ?? undefined
  unmount()
  return text
}

function readoutStore(messageId: string, nodes: readonly unknown[]): string | undefined {
  const snapshot = { nodes: { values: () => nodes, get: () => undefined } }
  const useChat = ((selector: (s: typeof snapshot) => string | undefined) => selector(snapshot)) as unknown as UseChatLike
  const { container: host, unmount } = render(
    <TraeTurnCredits messageId={messageId} useChat={useChat} t={t} />,
  )
  const text = host.querySelector('.dsm-trae-turn-footer-credits')?.textContent ?? undefined
  unmount()
  return text
}

afterEach(() => { cleanup() })

describe('Trae credits when two channels are used in one Turn', () => {
  it('renders flat AssistantMessageNode records that carry turn and usage on the node root', () => {
    const nodes = [
      flatAssistant('wb-1', 1, { workbuddyCredits: 2.25 }),
      flatAssistant('trae-1', 1, { traeCredits: 0.25 }),
      flatAssistant('wb-2', 1, { workbuddyCredits: 3.75 }),
      flatAssistant('trae-2', 1, { traeCredits: 0.5 }),
    ]
    expect(readout('trae-2', nodes)).toBe('Trae · 本轮消耗 0.75 积分')
    expect(readout('trae-1', nodes)).toBe('Trae · 本轮消耗 0.75 积分')
  })

  it('renders Trae sum on the Turn tail whichever channel owns the closing messageId', () => {
    const nodes = [
      stepNode('wb-1', 1, { workbuddyCredits: 2.5 }),
      stepNode('trae-1', 1, { traeCredits: 0.125 }),
      stepNode('wb-closing', 1, { workbuddyCredits: 4.5 }),
    ]
    const snapshot = { legacy: { nodes } }
    expect(readout('wb-closing', snapshot.legacy.nodes)).toBe('Trae · 本轮消耗 0.125 积分')
    expect(turnCreditsForMessage(nodes, 'wb-closing')).toBe(turnCreditsForMessage(nodes, 'trae-1'))
    // Also through the real store.values() collection the live Chat view hands over.
    expect(readoutStore('wb-closing', nodes)).toBe('Trae · 本轮消耗 0.125 积分')
  })

  it('keeps channel totals separate across turns that switch providers', () => {
    const nodes = [
      stepNode('t1-wb', 1, { workbuddyCredits: 12 }),
      stepNode('t2-trae-a', 2, { traeCredits: 0.2 }),
      stepNode('t2-trae-b', 2, { traeCredits: 0.3 }),
    ]
    expect(readout('t1-wb', nodes)).toBeUndefined()
    expect(readout('t2-trae-b', nodes)).toBe('Trae · 本轮消耗 0.5 积分')
  })

  it('still reads a wrapped assistant node and finalNode.turn fallback without summing workbuddyCredits', () => {
    const wrapped = [
      { kind: 'assistant', messageId: 'w1', data: { status: 'settled', turn: 3, usage: { traeCredits: 1.5 } } },
      { kind: 'assistant', messageId: 'w2', data: { status: 'settled', turn: 3, usage: { workbuddyCredits: 88 } } },
      { kind: 'assistant-step', data: { status: 'settled', finalNode: { kind: 'assistant', messageId: 's3', turn: 3, usage: { traeCredits: 0.5 } } } },
    ]
    expect(readout('w1', wrapped)).toBe('Trae · 本轮消耗 2 积分')
  })

  it('marks an interrupted Trae step partial even when it carried no traeCredits key', () => {
    const nodes = [
      stepNode('ok', 1, { traeCredits: 2 }),
      stepNode('cut', 1, { inputTokens: 10 }, 'interrupted'),
    ]
    expect(readout('ok', nodes)).toBe('Trae · 本轮已报 2 积分')
  })
})
