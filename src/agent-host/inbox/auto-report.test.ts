import { describe, expect, it } from 'vitest'
import {
  autoInboxPolicy,
  buildAutoTurnFailure,
  buildAutoTurnReport,
  extractAutoReportText,
  type InboxSessionMeta,
} from './auto-report'

const META: InboxSessionMeta = {
  sessionId: 'sess-1',
  projectPath: '/repo',
  agentId: 'claude-code',
  agentName: 'Claude Code',
  harness: 'claude-code',
  taskTitle: 'Implement inbox host',
  turnId: 'turn-1-1000',
}

describe('auto-report policy, text extraction, and builders', () => {
  it('classifies each session kind according to automatic Inbox posting rules', () => {
    // User sessions post only when hidden.
    expect(autoInboxPolicy({ origin: 'user' })).toBe('when-hidden')

    // Routines, workflow steps, and Bot chats always post.
    expect(
      autoInboxPolicy({
        origin: 'routine',
        routine: { routineId: 'r-1', runId: 'run-1' },
      }),
    ).toBe('always')
    // Bot-owned routine runs still post as their routine.
    expect(
      autoInboxPolicy({
        origin: 'routine',
        routine: { routineId: 'r-2', runId: 'run-2' },
        bot: { botId: 'bot-1', role: 'work' },
      }),
    ).toBe('always')
    expect(
      autoInboxPolicy({
        origin: 'task',
        task: { taskId: 'task-1' },
      }),
    ).toBe('always')
    expect(
      autoInboxPolicy({
        origin: 'bot_main',
        bot: { botId: 'bot-1', role: 'main' },
      }),
    ).toBe('always')

    // Bot work sessions, subagents, sub-sessions, side chats, and hidden/prepared sessions never post.
    expect(
      autoInboxPolicy({
        origin: 'bot_work',
        bot: { botId: 'bot-1', role: 'work', requestId: 'req-1' },
      }),
    ).toBe('never')
    expect(autoInboxPolicy({ origin: 'bot_work' })).toBe('never')
    expect(autoInboxPolicy({ origin: 'subagent' })).toBe('never')
    expect(
      autoInboxPolicy({
        origin: 'subagent',
        task: { taskId: 'task-1' },
      }),
    ).toBe('never')
    expect(
      autoInboxPolicy({
        origin: 'user',
        startedBy: 'sess-parent',
      }),
    ).toBe('never')
    expect(
      autoInboxPolicy({
        origin: 'user',
        remoteStartedBy: { hostId: 'h1', sessionId: 's-remote' },
      }),
    ).toBe('never')
    expect(
      autoInboxPolicy({
        origin: 'user',
        side: { at: 1 },
      }),
    ).toBe('never')
    expect(
      autoInboxPolicy({
        origin: 'user',
        prepared: true,
      }),
    ).toBe('never')
  })

  it('strips Markdown, splits sentences, cuts title at 80 chars on a word, and bounds context at 240 chars', () => {
    const rich = extractAutoReportText(
      [
        '## Fixed `login.ts` timeout handling',
        '',
        '- Added [retry logic](https://example.com/pr/1) for transient **502** errors. Verified unit tests pass.',
        '- Left legacy endpoints untouched for compatibility.',
      ].join('\n'),
      'Fallback title',
    )
    expect(rich.title).toBe('Fixed login.ts timeout handling')
    expect(rich.context).toBe(
      'Added retry logic for transient 502 errors. Verified unit tests pass.',
    )

    // Long first sentence cuts at 80 characters on a word boundary.
    const longSentence =
      'Refactored the entire authentication middleware layer to support rotating refresh tokens without blocking concurrent requests. Second sentence stays in context.'
    const cut = extractAutoReportText(longSentence, 'Fallback title')
    expect(cut.title.length).toBeLessThanOrEqual(80)
    expect(cut.title.endsWith('…')).toBe(true)
    expect(cut.title).not.toMatch(/\brequest…$/)
    expect(cut.context).toBe('Second sentence stays in context.')

    // Long context bounded to 240 characters.
    const longContext =
      'Done. ' +
      'First detail sentence explaining a lot of changes across several files in the host process with extra context to push past limits. ' +
      'Second detail sentence adding even more explanation about validation, remote forwarding, and persistence behavior across restarts for every client.'
    const bounded = extractAutoReportText(longContext, 'Fallback title')
    expect(bounded.title).toBe('Done.')
    expect(bounded.context).toBeDefined()
    expect(bounded.context!.length).toBeLessThanOrEqual(240)

    // Empty or code-only reply falls back to the session title.
    expect(extractAutoReportText('', 'Session title')).toEqual({ title: 'Session title' })
    expect(extractAutoReportText('```ts\nconst x = 1\n```', 'Session title')).toEqual({
      title: 'Session title',
    })
  })

  it('builds automatic completion reports with finished stats, pull requests, and artifacts', () => {
    const report = buildAutoTurnReport({
      meta: META,
      replyMarkdown: 'Shipped inbox host updates. Added mute and sender removal.',
      steps: 5,
      durationMs: 4_320,
      pullRequests: [
        {
          url: 'https://github.com/KettuAI/Kettu/pull/12546',
          repo: 'KettuAI/Kettu',
          number: 12546,
        },
      ],
      artifacts: [{ id: 'art_1', title: 'Inbox Spec', version: 2 }],
      unread: true,
    })

    expect(report).toMatchObject({
      sessionId: 'sess-1',
      kind: 'report',
      renderKind: 'report',
      title: 'Shipped inbox host updates.',
      context: 'Added mute and sender removal.',
      unread: true,
      autoGenerated: true,
      artifacts: [{ id: 'art_1', title: 'Inbox Spec', version: 2 }],
      finished: {
        steps: 5,
        durationMs: 4_320,
        pullRequests: [
          {
            url: 'https://github.com/KettuAI/Kettu/pull/12546',
            repo: 'KettuAI/Kettu',
            number: 12546,
          },
        ],
      },
    })
  })

  it('builds retryable and non-retryable failure items with exit code extraction', () => {
    const retryable = buildAutoTurnFailure({
      meta: META,
      title: 'Turn failed',
      description: 'Command exited with code 1 while running pnpm test',
      error: 'Command exited with code 1 while running pnpm test',
      retryable: true,
      branch: 'feat/inbox-host',
      unread: true,
    })
    expect(retryable).toMatchObject({
      kind: 'failed',
      renderKind: 'decision',
      autoGenerated: true,
      options: [{ id: 'retry', title: 'Retry turn', recommended: true }],
    })
    expect(retryable.facts).toEqual(
      expect.arrayContaining([
        { label: 'Exit code', value: '1', mono: true },
        { label: 'Branch', value: 'feat/inbox-host', mono: true },
      ]),
    )

    const authError = buildAutoTurnFailure({
      meta: META,
      title: 'Sign in required',
      error: 'Authentication token expired',
      retryable: false,
      branch: null,
      unread: true,
    })
    expect(authError.renderKind).toBe('question')
    expect(authError.options).toBeUndefined()
  })
})
