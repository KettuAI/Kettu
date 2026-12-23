import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotRequest, BotView } from '@shared/bots'
import { botIdleSummary } from '@renderer/features/sidebar/bot-row-line'

const bot = { handle: 'dev', description: '', roleMarkdown: '', collab: null } as unknown as BotView
const line = (
  over: Partial<BotView>,
  { reply, delivered }: { reply?: string; delivered?: string } = {},
) =>
  botIdleSummary(
    { ...bot, ...over },
    reply ? [{ id: 'chat', sessionId: 's', updatedAt: 1 } as BotChat] : [],
    { s: { updatedAt: 1, lastTurn: { endedAt: 1, summary: reply } } as unknown as SessionSummary },
    delivered
      ? [
          {
            archivedAt: null,
            status: 'delivered',
            updatedAt: 1,
            endedAt: 1,
            summary: delivered,
            title: 'Task',
          } as unknown as BotRequest,
        ]
      : [],
  )

describe("a Bot row's idle line", () => {
  it('shows no Markdown', () => {
    const plain = '已完成 @research 的 ROLE.md 初始化'
    const markdown = '**已完成 `@research` 的 `ROLE.md` 初始化**'
    expect(line({}, { delivered: markdown })).toEqual({ kind: 'preview', text: plain })
    expect(line({ description: markdown })).toEqual({ kind: 'role', text: plain })
    expect(line({ roleMarkdown: '# **Reviews `*_test` files. Then reports**\nMore' })).toEqual({
      kind: 'role',
      text: 'Reviews *_test files.',
    })
    // A summary kept from before still has the backticks inside what was emphasized.
    expect(line({}, { reply: '已完成 `@research` 的 `ROLE.md` 初始化' })).toEqual({
      kind: 'preview',
      text: plain,
    })
  })

  it("keeps the symbols of a reply's summary, which is plain already", () => {
    const text = 'Renames __init__ and *args*'
    expect(line({}, { reply: text })).toEqual({ kind: 'preview', text })
  })
})
