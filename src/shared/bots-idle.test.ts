import { describe, expect, it } from 'vitest'
import {
  BOT_IDLE_MS,
  botLastWorkAt,
  isBotCreatedBy,
  isBotIdleEligible,
  isBotProposerInfo,
  normalizeBotCreatedBy,
  type BotView,
} from './bots'

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)

function makeBot(
  overrides: Partial<BotView> = {},
): Pick<
  BotView,
  | 'id'
  | 'createdAt'
  | 'lastWorkAt'
  | 'lastActivityAt'
  | 'idleDismissedAt'
  | 'webhooks'
  | 'channels'
  | 'activeCount'
  | 'pendingHostCount'
  | 'status'
> {
  return {
    id: 'bot-1',
    createdAt: NOW - 45 * DAY_MS,
    lastWorkAt: NOW - 35 * DAY_MS,
    lastActivityAt: null,
    idleDismissedAt: undefined,
    webhooks: [],
    channels: {},
    activeCount: 0,
    pendingHostCount: 0,
    status: 'idle',
    ...overrides,
  }
}

describe('Bot idle reminder eligibility (30 days, no entry on)', () => {
  it('flags Bots idle for at least 30 days with no active work or entries', () => {
    expect(
      isBotIdleEligible(makeBot({ lastWorkAt: NOW - BOT_IDLE_MS }), {
        now: NOW,
        hasRoutine: false,
      }),
    ).toBe(true)
    expect(
      isBotIdleEligible(makeBot({ lastWorkAt: NOW - BOT_IDLE_MS + 1 }), {
        now: NOW,
        hasRoutine: false,
      }),
    ).toBe(false)
  })

  it('uses createdAt when a Bot has never worked', () => {
    expect(
      isBotIdleEligible(
        makeBot({ lastWorkAt: undefined, lastActivityAt: null, createdAt: NOW - 31 * DAY_MS }),
        { now: NOW, hasRoutine: false },
      ),
    ).toBe(true)
    expect(
      isBotIdleEligible(
        makeBot({ lastWorkAt: undefined, lastActivityAt: null, createdAt: NOW - 10 * DAY_MS }),
        { now: NOW, hasRoutine: false },
      ),
    ).toBe(false)
    expect(botLastWorkAt(makeBot({ lastWorkAt: undefined, lastActivityAt: null }))).toBeNull()
  })

  it('excludes Bots with active work or any entry on (routine, webhook, enabled channel, channel default)', () => {
    expect(isBotIdleEligible(makeBot({ activeCount: 1 }), { now: NOW, hasRoutine: false })).toBe(
      false,
    )
    expect(
      isBotIdleEligible(makeBot({ pendingHostCount: 1 }), { now: NOW, hasRoutine: false }),
    ).toBe(false)
    expect(isBotIdleEligible(makeBot({ status: 'running' }), { now: NOW, hasRoutine: false })).toBe(
      false,
    )
    expect(
      isBotIdleEligible(makeBot({ status: 'needs_you' }), { now: NOW, hasRoutine: false }),
    ).toBe(false)
    expect(isBotIdleEligible(makeBot(), { now: NOW, hasRoutine: true })).toBe(false)
    expect(
      isBotIdleEligible(makeBot(), { now: NOW, hasRoutine: false, isChannelDefault: true }),
    ).toBe(false)
    expect(
      isBotIdleEligible(
        makeBot({
          webhooks: [
            {
              id: 'wh-1',
              name: 'Deploy',
              instruction: 'Check deploy',
              maxLevel: 'read',
              callbackUrl: null,
              enabled: true,
              authMode: 'signature',
              createdAt: NOW - 40 * DAY_MS,
              secretAt: NOW - 40 * DAY_MS,
            },
          ],
        }),
        { now: NOW, hasRoutine: false },
      ),
    ).toBe(false)
    expect(
      isBotIdleEligible(
        makeBot({
          channels: {
            telegram: { enabled: true, replyMode: 'auto' },
          },
        }),
        { now: NOW, hasRoutine: false },
      ),
    ).toBe(false)
    // Disabled channel binding does NOT count as an active entry.
    expect(
      isBotIdleEligible(
        makeBot({
          channels: {
            telegram: { enabled: false, replyMode: 'auto' },
          },
        }),
        { now: NOW, hasRoutine: false },
      ),
    ).toBe(true)
  })

  it('suppresses dismissed Bots until they do new work and go idle for 30 days again', () => {
    const dismissedAt = NOW - 5 * DAY_MS
    // Dismissed after last work -> stays quiet.
    expect(
      isBotIdleEligible(makeBot({ lastWorkAt: NOW - 35 * DAY_MS, idleDismissedAt: dismissedAt }), {
        now: NOW,
        hasRoutine: false,
      }),
    ).toBe(false)
    // Never worked and dismissed -> stays quiet.
    expect(
      isBotIdleEligible(
        makeBot({
          lastWorkAt: undefined,
          createdAt: NOW - 45 * DAY_MS,
          idleDismissedAt: dismissedAt,
        }),
        { now: NOW, hasRoutine: false },
      ),
    ).toBe(false)
    // Worked AFTER dismissal and then went idle 30 days again -> flagged again.
    const laterNow = dismissedAt + 35 * DAY_MS
    expect(
      isBotIdleEligible(
        makeBot({
          lastWorkAt: dismissedAt + 2 * DAY_MS,
          idleDismissedAt: dismissedAt,
        }),
        { now: laterNow, hasRoutine: false },
      ),
    ).toBe(true)
  })
})

describe('Bot provenance and proposer validation', () => {
  it('validates and normalizes BotCreatedBy records', () => {
    const normalized = normalizeBotCreatedBy({
      kind: 'bot',
      at: NOW,
      botId: '  bot-dev  ',
      botName: '  Dev  ',
      request: '  Make a docs Bot  ',
    })
    expect(normalized).toEqual({
      kind: 'bot',
      at: NOW,
      botId: 'bot-dev',
      botName: 'Dev',
      request: 'Make a docs Bot',
    })
    expect(isBotCreatedBy(normalized)).toBe(true)
    expect(isBotCreatedBy({ kind: 'unknown', at: NOW })).toBe(false)
    expect(isBotCreatedBy({ kind: 'user', at: -1 })).toBe(false)
    expect(normalizeBotCreatedBy({ kind: 'user', at: -1 }, NOW)).toEqual({ kind: 'user', at: NOW })
    expect(normalizeBotCreatedBy({ kind: 'unknown', at: NOW })).toBeUndefined()
  })

  it('validates BotProposerInfo records', () => {
    expect(
      isBotProposerInfo({
        botId: 'bot-dev',
        botName: 'Dev',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        widerGrantIndices: [0, 2],
        createdBy: { kind: 'bot', at: NOW, botId: 'bot-dev', botName: 'Dev' },
      }),
    ).toBe(true)
    expect(isBotProposerInfo({ widerGrantIndices: [-1] })).toBe(false)
    expect(isBotProposerInfo({ widerGrantIndices: [1.5] })).toBe(false)
    expect(isBotProposerInfo({ createdBy: { kind: 'bad', at: NOW } })).toBe(false)
  })
})
