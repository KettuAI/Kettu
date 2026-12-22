import { describe, expect, it, vi } from 'vitest'
import { MAX_SESSION_TITLE_CONSTRAINTS_CHARS } from '@shared/settings'
import type { ThreadEntry } from '@shared/thread'
import type { AgentConnection } from './connection'
import {
  fillSessionTitleConstraints,
  localizeSessionTitleInstruction,
  postTurnTitleContext,
  regenerateSessionTitleInstruction,
  sessionTitleInstruction,
  stepTitleInstruction,
  titleConversationContext,
  writeSessionTitleFromContext,
} from './session-titles'

describe('session-titles media and post-turn context', () => {
  it('renders inline image, unnamed media, and attachment placeholders in titleConversationContext', () => {
    const entries: ThreadEntry[] = [
      {
        kind: 'user',
        id: 'u:1',
        at: 1,
        content: [
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'AAA' } },
          {
            type: 'ref',
            ref: { kind: 'audio', mimeType: 'audio/mpeg', data: 'BBB', size: 3, name: null },
          },
          {
            type: 'ref',
            ref: {
              kind: 'attachment',
              attachment: {
                id: 'att-1',
                type: 'image',
                name: '   ',
                uri: null,
                mimeType: 'image/png',
                size: 128,
                sent: 'image',
                thumb: null,
                blob: 'hash-1',
              },
            },
          },
        ],
      },
      {
        kind: 'agent',
        id: 'a:1',
        at: 2,
        markdown: 'The screenshot shows a TypeScript error in src/app.ts.',
        attachments: [],
        streaming: false,
      },
    ]

    expect(titleConversationContext(entries)).toBe(
      'User: [image] [audio] [attached image]\nAssistant: The screenshot shows a TypeScript error in src/app.ts.',
    )
  })

  it('requires a non-empty assistant reply after a non-internal user message in postTurnTitleContext', () => {
    const imageOnlyUser: ThreadEntry = {
      kind: 'user',
      id: 'u:1',
      at: 1,
      content: [
        {
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: {
              id: 'att-1',
              type: 'image',
              name: 'Image 1',
              uri: null,
              mimeType: 'image/png',
              size: 128,
              sent: 'image',
              thumb: null,
              blob: 'hash-1',
            },
          },
        },
      ],
    }

    // No assistant reply yet (or whitespace-only reply): never lock in a low-signal placeholder title.
    expect(postTurnTitleContext([imageOnlyUser])).toBe('')
    expect(
      postTurnTitleContext([
        imageOnlyUser,
        {
          kind: 'agent',
          id: 'a:1',
          at: 2,
          markdown: '   \n  ',
          attachments: [],
          streaming: false,
        },
      ]),
    ).toBe('')

    // An assistant greeting before any user message or a kettu system turn must not count.
    expect(
      postTurnTitleContext([
        {
          kind: 'agent',
          id: 'a:0',
          at: 0,
          markdown: 'Welcome!',
          attachments: [],
          streaming: false,
        },
        {
          kind: 'user',
          id: 'u:sys',
          at: 1,
          kettu: true,
          content: [{ type: 'text', text: '[System] Work report delivered' }],
        },
        {
          kind: 'agent',
          id: 'a:sys',
          at: 2,
          markdown: 'Acknowledged report.',
          attachments: [],
          streaming: false,
        },
        imageOnlyUser,
      ]),
    ).toBe('')

    // Once the assistant answers the real user's image turn, earlier internal turns stay excluded.
    expect(
      postTurnTitleContext([
        {
          kind: 'user',
          id: 'u:sys',
          at: 1,
          kettu: true,
          content: [{ type: 'text', text: '[System] Work report delivered' }],
        },
        {
          kind: 'agent',
          id: 'a:sys',
          at: 2,
          markdown: 'Acknowledged report.',
          attachments: [],
          streaming: false,
        },
        imageOnlyUser,
        {
          kind: 'agent',
          id: 'a:2',
          at: 3,
          markdown: 'That diagram shows a Redis Sentinel failover topology.',
          attachments: [],
          streaming: false,
        },
      ]),
    ).toBe(
      'User: [attached Image 1]\nAssistant: That diagram shows a Redis Sentinel failover topology.',
    )

    // Steered kettu/approval notes do not drop the ongoing user turn's assistant reply.
    expect(
      postTurnTitleContext([
        imageOnlyUser,
        {
          kind: 'user',
          id: 'u:steered',
          at: 2,
          steered: true,
          content: [{ type: 'text', text: 'Focus on the error banner' }],
        },
        {
          kind: 'user',
          id: 'u:kettu-steer',
          at: 3,
          kettu: true,
          steered: true,
          content: [{ type: 'text', text: '[System] note' }],
        },
        {
          kind: 'agent',
          id: 'a:3',
          at: 4,
          markdown: 'The red banner indicates an expired OAuth refresh token.',
          attachments: [],
          streaming: false,
        },
      ]),
    ).toBe(
      'User: [attached Image 1]\nFocus on the error banner\nAssistant: The red banner indicates an expired OAuth refresh token.',
    )
  })

  it('writes a session title from conversation context honoring language and naming constraints', async () => {
    const collect = vi.fn(async () => [JSON.stringify({ '0': '排查 OAuth 令牌过期' })])
    const removeHidden = vi.fn(async () => {})
    const connection = {
      hiddenSessions: true,
      newSession: vi.fn(async () => ({ sessionId: 'hidden-ctx-1', config: [] })),
      setConfigOption: vi.fn(async () => []),
      collect,
      cancel: vi.fn(async () => {}),
      removeHidden,
    } as unknown as AgentConnection

    const title = await writeSessionTitleFromContext(
      { connection },
      {
        dir: '/tmp/empty',
        model: { small: true, model: null },
        context:
          'User: [attached Image 1]\nAssistant: The screenshot shows an expired OAuth token error.',
        language: 'zh-CN',
        constraints: '始终使用简体中文，10字以内',
        log: () => {},
      },
    )

    expect(title).toBe('排查 OAuth 令牌过期')
    expect(collect).toHaveBeenCalledTimes(1)
    const prompt = (collect.mock.calls[0] as unknown as [string, string])[1]
    expect(prompt).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(prompt).toContain(JSON.stringify('始终使用简体中文，10字以内'))
    expect(prompt).toContain('User: [attached Image 1]')
    expect(prompt).toContain('expired OAuth token error')
    expect(removeHidden).toHaveBeenCalledWith('hidden-ctx-1', expect.any(Function))
  })
})

/** A clock at a UTC instant on a computer `offsetHours` from UTC, whatever zone the test runs in. */
function clockAt(utc: string, offsetHours: number): Date {
  const now = new Date(utc)
  const local = new Date(now.getTime() + offsetHours * 3_600_000)
  now.getFullYear = () => local.getUTCFullYear()
  now.getMonth = () => local.getUTCMonth()
  now.getDate = () => local.getUTCDate()
  return now
}

describe('session title constraint dates', () => {
  const fill = (constraints: string, now = new Date(2026, 2, 5, 12)) =>
    fillSessionTitleConstraints(constraints, now)

  it('fills in every part and combination', () => {
    expect(fill('{{YYYY}} {{MM}} {{DD}}')).toBe('2026 03 05')
    expect(fill('{{YYYY-MM-DD}} {{YYYYMMDD}} {{MMDD}}')).toBe('2026-03-05 20260305 0305')
    expect(fill('{{DD.MM.YYYY}} {{YYYY/MM}} {{MM-DD}}')).toBe('05.03.2026 2026/03 03-05')
    expect(fill('Start with [{{MMDD}}], then {{MMDD}}')).toBe('Start with [0305], then 0305')
  })

  it('leaves unknown placeholders as typed', () => {
    const unknown =
      '{{HH}} {{yyyy}} {{YY}} {{MMMM}} {{YYYY-MM-DD HH}} {{ DD }} {{}} {YYYY} YYYY {{YYYY-}}'
    expect(fill(unknown)).toBe(unknown)
    expect(fill('{{branch}} {{DD}}')).toBe('{{branch}} 05')
  })

  it('uses the last day of a month and of a year', () => {
    expect(fill('{{YYYYMMDD}}', new Date(2028, 1, 29, 23, 59, 59))).toBe('20280229')
    expect(fill('{{YYYYMMDD}}', new Date(2028, 2, 1))).toBe('20280301')
    expect(fill('{{YYYY-MM-DD}}', new Date(2026, 11, 31, 23, 59, 59))).toBe('2026-12-31')
    expect(fill('{{YYYY-MM-DD}}', new Date(2027, 0, 1))).toBe('2027-01-01')
  })

  it("uses the computer's own date instead of the UTC one", () => {
    expect(fill('{{YYYY-MM-DD}}', clockAt('2026-12-31T20:00:00Z', 8))).toBe('2027-01-01')
    expect(fill('{{YYYY-MM-DD}}', clockAt('2027-01-01T03:00:00Z', -8))).toBe('2026-12-31')
  })

  it('keeps within the maximum length', () => {
    const long = '{{MMDD}} '.repeat(200)
    const filled = fill(long)
    expect(filled.length).toBeLessThanOrEqual(MAX_SESSION_TITLE_CONSTRAINTS_CHARS)
    expect(filled.startsWith('0305 0305')).toBe(true)
  })

  it('fills in the dates when each title instruction is written', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 31, 23, 59, 59) })
    try {
      const write = () => [
        sessionTitleInstruction('en', 'Start with {{MMDD}}'),
        localizeSessionTitleInstruction('zh-CN', 'Start with {{MMDD}}'),
        regenerateSessionTitleInstruction('en', 'Start with {{MMDD}}'),
        stepTitleInstruction('Build', 'en', 'Start with {{MMDD}}'),
      ]
      for (const text of write()) expect(text).toContain('Start with 1231')
      vi.setSystemTime(new Date(2027, 0, 1))
      for (const text of write()) expect(text).toContain('Start with 0101')
    } finally {
      vi.useRealTimers()
    }
  })
})
