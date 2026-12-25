import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotChat, BotRequest, BotView } from '@shared/bots'
import { botIdleSummary, botRowLine } from '@renderer/features/sidebar/bot-row-line'

const bot = {
  id: 'b-1',
  handle: 'dev',
  description: '',
  roleMarkdown: '',
  collab: null,
  paused: false,
  status: 'idle',
  unread: false,
  needsYouCount: 0,
} as unknown as BotView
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

const NOW = new Date(2026, 11, 26, 12, 0, 0).getTime()

function req(over: Partial<BotRequest>): BotRequest {
  return {
    id: 'req-1',
    botId: 'b-1',
    title: 'Nightly job',
    status: 'failed',
    archivedAt: null,
    supersededBy: null,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
    endedAt: NOW - 30_000,
    ...over,
  } as unknown as BotRequest
}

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

describe("a Bot row's status line", () => {
  it('shows today unseen failures and clears them once seen', () => {
    const unseen = req({ id: 'r-fail', title: 'Build check', status: 'failed', failureSeen: false })
    expect(botRowLine(bot, [unseen], NOW)).toEqual({ kind: 'failed', title: 'Build check' })

    const seen = req({ id: 'r-fail', title: 'Build check', status: 'failed', failureSeen: true })
    expect(botRowLine(bot, [seen], NOW)).toEqual({ kind: 'idle' })
  })

  it('treats legacy failures without failureSeen as already seen per UnseenFailures', () => {
    const legacy = req({ id: 'r-legacy', title: 'Old failure', status: 'failed' })
    expect(botRowLine(bot, [legacy], NOW)).toEqual({ kind: 'idle' })
  })

  it('clears an unseen failure once a later task finishes, but keeps a newer failure', () => {
    const failedEarlier = req({
      id: 'r-fail',
      title: 'Broken build',
      status: 'failed',
      failureSeen: false,
      endedAt: NOW - 20_000,
      updatedAt: NOW - 20_000,
    })
    const deliveredLater = req({
      id: 'r-done',
      title: 'Fresh deploy',
      status: 'delivered',
      endedAt: NOW - 10_000,
      updatedAt: NOW - 10_000,
    })
    expect(botRowLine(bot, [failedEarlier, deliveredLater], NOW)).toEqual({ kind: 'idle' })
    expect(botRowLine({ ...bot, unread: true }, [failedEarlier, deliveredLater], NOW)).toEqual({
      kind: 'done',
      title: 'Fresh deploy',
    })

    const deliveredEarlier = req({
      id: 'r-done-old',
      title: 'Old deploy',
      status: 'delivered',
      endedAt: NOW - 40_000,
      updatedAt: NOW - 40_000,
    })
    expect(botRowLine(bot, [deliveredEarlier, failedEarlier], NOW)).toEqual({
      kind: 'failed',
      title: 'Broken build',
    })
  })

  it('keeps approval_timeout visible since it has no seen state', () => {
    const timedOut = req({
      id: 'r-timeout',
      title: 'Deploy prod',
      waitingTitle: 'Approve prod deploy',
      status: 'approval_timeout',
    })
    expect(botRowLine(bot, [timedOut], NOW)).toEqual({
      kind: 'failed',
      title: 'Approve prod deploy',
    })
  })
})
