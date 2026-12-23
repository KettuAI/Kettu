import { describe, expect, it } from 'vitest'
import { attentionSoundScenario } from '@shared/attention'
import { DEFAULT_NOTIFICATION_SOUNDS } from '@shared/notification-sounds'
import type { ThreadState } from '@shared/thread'
import { replySummary, shouldSuppressBotWorkAttention, turnEndedSoundScenario } from './attention'

describe('bot_work notification filtering and sound routing (#5503)', () => {
  it('routes bot_work finished-turn sound scenario to subtask (default muted) instead of bot', () => {
    expect(turnEndedSoundScenario('bot_work')).toBe('subtask')
    expect(turnEndedSoundScenario('bot_main')).toBe('bot')
    expect(turnEndedSoundScenario('subagent')).toBe('subtask')
    expect(turnEndedSoundScenario('task')).toBe('subtask')
    expect(turnEndedSoundScenario('user', 'parent-session')).toBe('subtask')
    expect(turnEndedSoundScenario('user')).toBeUndefined()

    expect(
      attentionSoundScenario({
        kind: 'turn-ended',
        sessionId: 'work-1',
        soundScenario: turnEndedSoundScenario('bot_work'),
        title: 'Work done',
        body: 'Finished',
      }),
    ).toBe('subtask')
    expect(DEFAULT_NOTIFICATION_SOUNDS.subtask).toBe('none')

    expect(
      attentionSoundScenario({
        kind: 'turn-ended',
        sessionId: 'main-1',
        soundScenario: turnEndedSoundScenario('bot_main'),
        title: 'Bot reply',
        body: 'Summary ready',
      }),
    ).toBe('bot')

    expect(
      attentionSoundScenario({
        kind: 'turn-ended',
        sessionId: 'user-1',
        soundScenario: turnEndedSoundScenario('user'),
        title: 'Turn done',
        body: 'All set',
      }),
    ).toBe('turnEnded')
  })

  it('suppresses bot_work turn-ended and error attention by default, restores on opt-in, and keeps permissions and non-work sessions untouched', () => {
    // Default off: bot_work turn-ended and error are suppressed; direct permissions still notify.
    expect(shouldSuppressBotWorkAttention('turn-ended', true, false)).toBe(true)
    expect(shouldSuppressBotWorkAttention('error', true, false)).toBe(true)
    expect(shouldSuppressBotWorkAttention('permission', true, false)).toBe(false)

    // Explicit opt-in: bot_work turn-ended and error are allowed through.
    expect(shouldSuppressBotWorkAttention('turn-ended', true, true)).toBe(false)
    expect(shouldSuppressBotWorkAttention('error', true, true)).toBe(false)
    expect(shouldSuppressBotWorkAttention('permission', true, true)).toBe(false)

    // Regular user sessions and bot_main chats are never suppressed by the bot_work toggle.
    expect(shouldSuppressBotWorkAttention('turn-ended', false, false)).toBe(false)
    expect(shouldSuppressBotWorkAttention('error', false, false)).toBe(false)
    expect(shouldSuppressBotWorkAttention('permission', false, false)).toBe(false)
  })
})

describe('replySummary', () => {
  const replied = (markdown: string) =>
    ({
      order: ['reply'],
      byId: { reply: { kind: 'agent', id: 'reply', markdown, attachments: [], streaming: false } },
    }) as unknown as ThreadState

  it('says the reply without its Markdown, and keeps the symbols its code holds', () => {
    expect(
      replySummary(replied('## Result\n\n**已完成 `@research` 的 `ROLE.md` 初始化**\n\nMore.')),
    ).toBe('已完成 @research 的 ROLE.md 初始化')
    expect(replySummary(replied('Formats `*.ts` and `*.js` with `snake_case` in 2 * 3 * 4'))).toBe(
      'Formats *.ts and *.js with snake_case in 2 * 3 * 4',
    )
  })
})
