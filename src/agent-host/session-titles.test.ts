import { describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import type { AgentConnection } from './connection'
import {
  postTurnTitleContext,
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
