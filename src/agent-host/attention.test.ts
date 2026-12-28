import { describe, expect, it } from 'vitest'
import { attentionSoundScenario } from '@shared/attention'
import { DEFAULT_NOTIFICATION_SOUNDS } from '@shared/notification-sounds'
import type { PendingPermission, PendingQuestion, ThreadState, ToolEntry } from '@shared/thread'
import {
  allowOnceOption,
  endStaysQuiet,
  liveQuickOptions,
  replySummary,
  requestParts,
  requestText,
  shouldSuppressBotWorkAttention,
  turnEndedSoundScenario,
  workRequestNotice,
} from './attention'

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

describe('a request in a notification', () => {
  const FOLDER = '/work/app'
  const options: PendingPermission['options'] = [
    { id: 'once', name: 'Allow', kind: 'allow_once' },
    { id: 'always', name: 'Always allow', kind: 'allow_always' },
    { id: 'no', name: 'Deny', kind: 'reject_once' },
  ]
  const tool = (changes: Partial<ToolEntry>): ToolEntry => ({
    kind: 'tool',
    id: 't',
    title: 'Clean up old files',
    toolKind: 'execute',
    status: 'pending',
    locations: [],
    content: [],
    permission: null,
    permissionResult: null,
    ...changes,
  })
  const run = (rawInput: string) => tool({ rawInput })
  const files = (toolKind: ToolEntry['toolKind'], ...paths: string[]) =>
    tool({ toolKind, locations: paths.map((path) => ({ path })) })
  /** Its text, and whether the notification and the quick options offer to allow it. */
  const said = (entry: ToolEntry) => {
    const allow = allowOnceOption(entry, options, FOLDER)
    const quick = liveQuickOptions(entry, options, undefined, false, FOLDER).quickOptions
    expect(quick !== undefined).toBe(allow !== null)
    return { text: requestText(entry, FOLDER), allow }
  }

  it('offers Allow once for a command it shows whole', () => {
    expect(said(run('pnpm test'))).toEqual({ text: 'Wants to run pnpm test', allow: 'once' })
    expect(said(run('x'.repeat(60))).allow).toBe('once')
    expect(said(run('x'.repeat(61))).allow).toBeNull()
    expect(said(run('ls && rm a')).allow).toBeNull()
  })

  it('measures a command by the cells it takes', () => {
    const allowed = (command: string) => said(run(command)).allow !== null
    expect(allowed('\u4e2d'.repeat(30))).toBe(true)
    expect(allowed('\u4e2d'.repeat(31))).toBe(false)
    // 16 cells of Latin text and 22 or 23 characters of two.
    const commit = (length: number) => `git commit -m "${'\u4e2d'.repeat(length)}"`
    expect(allowed(commit(22))).toBe(true)
    expect(allowed(commit(23))).toBe(false)
    const joined = '\u{1f469}\u200d\u{1f4bb}'
    expect(allowed(joined.repeat(30))).toBe(true)
    expect(allowed(joined.repeat(31))).toBe(false)
    // One cell each, but more characters than a notification shows.
    expect(allowed(`echo e${'\u0301'.repeat(400)}`)).toBe(false)
    expect(said(files('edit', `/work/app/${'\u4e2d'.repeat(30)}`)).allow).toBe('once')
    expect(said(files('edit', `/work/app/${'\u4e2d'.repeat(31)}`)).allow).toBeNull()
  })

  it.each([undefined, '', ' \n', '{}'])(
    'never shows the title as the command, nor offers to allow it, with input %j',
    (rawInput) => {
      const entry = tool(rawInput === undefined ? {} : { rawInput })
      expect(said(entry)).toEqual({
        text: 'Wants to run a command. The agent says: Clean up old files',
        allow: null,
      })
      expect(requestText({ ...entry, title: ' ' }, FOLDER)).toBe('Wants to run a command')
    },
  )

  it('says how many lines follow the first that holds something', () => {
    const more = (text: string) => ({ text, allow: null })
    expect(said(run('cd app\nrm -r out\n\nls'))).toEqual(
      more('Wants to run cd app \u2026 and 2 more lines'),
    )
    expect(said(run('\n  \nrm -r out\nls\n'))).toEqual(
      more('Wants to run rm -r out \u2026 and 1 more line'),
    )
    expect(said(run('# Tidy up\nrm -r out'))).toEqual(
      more('Wants to run # Tidy up \u2026 and 1 more line'),
    )
    expect(said(run('\nls'))).toEqual(more('Wants to run ls'))
    expect(said(run(`${'x'.repeat(500)}\nls`)).text).toMatch(/ \u2026 and 1 more line$/)
  })

  it('offers no Allow once for a command that hides some of its text', () => {
    expect(said(run('ls \u202e/tmp')).allow).toBeNull()
    expect(said(run('ls\u200b')).allow).toBeNull()
    expect(said(run(`ls${' '.repeat(20)}-R`)).allow).toBeNull()
    expect(said(run('echo \u{1f469}\u200d\u{1f4bb} \u0645\u0631\u062d\u0628\u0627')).allow).toBe(
      'once',
    )
  })

  it('names the one file it may allow a change of', () => {
    expect(said(files('edit', '/work/app/src/a.ts'))).toEqual({
      text: 'Wants to edit src/a.ts',
      allow: 'once',
    })
    expect(said(files('delete', '/etc/hosts'))).toEqual({
      text: 'Wants to delete /etc/hosts',
      allow: 'once',
    })
    expect(said(files('edit', '/work/app/a.ts', '/work/app/b.ts'))).toEqual({
      text: 'Wants to edit a.ts and 1 more file',
      allow: null,
    })
    expect(
      said({
        ...files('edit', '/work/app/a.ts'),
        content: [{ type: 'diff', path: '/work/app/b.ts', oldText: null, newText: 'b' }],
      }).allow,
    ).toBeNull()
    expect(said(files('move')).allow).toBeNull()
    expect(said(files('delete', `/${'x'.repeat(60)}`)).allow).toBeNull()
    expect(said(files('delete', '/work/app/a\u202e.ts')).allow).toBeNull()
  })

  it('names an MCP tool without input as the tool it is', () => {
    const mcp = { title: 'mcp__docs__list' }
    for (const toolKind of ['execute', 'other'] as const) {
      expect(said(tool({ ...mcp, toolKind }))).toEqual({
        text: 'Wants to use mcp__docs__list',
        allow: null,
      })
    }
  })

  it('tells what its text is made of, in the words the text has', () => {
    const parts = (entry: ToolEntry | undefined) => {
      const made = requestParts(entry, FOLDER)!
      const { kind, ...rest } = made
      for (const value of Object.values(rest)) {
        expect(requestText(entry, FOLDER)).toContain(String(value))
      }
      return { kind, ...rest }
    }
    expect(parts(run('pnpm test'))).toEqual({ kind: 'run', command: 'pnpm test' })
    expect(parts(run('\ncd app\nrm -r out\nls'))).toEqual({
      kind: 'run',
      command: 'cd app',
      moreLines: 2,
    })
    expect(parts(tool({}))).toEqual({ kind: 'run', agentWords: 'Clean up old files' })
    expect(parts(tool({ title: '' }))).toEqual({ kind: 'run' })
    expect(parts(files('edit', '/work/app/a.ts', '/b.ts'))).toEqual({
      kind: 'edit',
      file: 'a.ts',
      moreFiles: 1,
    })
    expect(parts(files('delete', '/etc/hosts'))).toEqual({ kind: 'delete', file: '/etc/hosts' })
    expect(parts(files('move'))).toEqual({ kind: 'move', agentWords: 'Clean up old files' })
    expect(parts(tool({ title: 'mcp__docs__list' }))).toEqual({
      kind: 'use',
      tool: 'mcp__docs__list',
    })
    expect(parts(tool({ question: 'Go on?' }))).toEqual({ kind: 'ask', question: 'Go on?' })
    expect(parts(undefined)).toEqual({ kind: 'permission' })
    // The agent's question alone has no words of Kettu's.
    const question = { id: 'q', question: 'Which one?' } as unknown as PendingQuestion
    expect(requestParts(tool({}), FOLDER, [question])).toBeNull()
    const long = requestParts(run('x'.repeat(5000)), FOLDER)
    expect(long).toEqual({ kind: 'run', command: `${'x'.repeat(399)}\u2026` })
  })

  it('offers no Allow once where its text is a question or its request a plan', () => {
    const permission = { requestId: 'r', options, plan: { markdown: '# Plan' } }
    expect(
      allowOnceOption({ ...run('ls'), permission } as unknown as ToolEntry, options, FOLDER),
    ).toBeNull()
  })

  it("shows the command of a Bot's work session, never its title in its place", () => {
    const permission: PendingPermission = { requestId: 'r', options }
    const notice = (rawInput?: string) =>
      workRequestNotice(
        {
          kind: 'bot_work_request',
          workSessionId: 'w',
          workSessionTitle: 'Tidy',
          workAgentId: 'codex',
          workHostId: null,
          workHostName: null,
          toolTitle: 'Clean up old files',
          toolKind: 'execute',
          locations: [],
          ...(rawInput === undefined ? {} : { rawInput }),
          permission,
          permissionResult: null,
        },
        permission,
        FOLDER,
      )
    expect(notice('rm -r out')).toEqual({
      body: 'Wants to run rm -r out',
      request: {
        id: 'r',
        allow: { optionId: 'once', name: 'Allow' },
        deny: { optionId: 'no', name: 'Deny' },
      },
      parts: { kind: 'run', command: 'rm -r out' },
    })
    expect(notice('ls\nrm -r out')).toEqual({
      body: 'Wants to run ls \u2026 and 1 more line',
      request: { id: 'r' },
      parts: { kind: 'run', command: 'ls', moreLines: 1 },
    })
    expect(notice()).toEqual({
      body: 'Wants to run a command. The agent says: Clean up old files',
      request: { id: 'r' },
      parts: { kind: 'run', agentWords: 'Clean up old files' },
    })
  })
})

describe('side-chat attention suppression (#12214)', () => {
  const makeSessions = (focused: boolean) => ({
    isBotWork: () => false,
    botRefOf: () => null,
    sessionOrigin: () => 'user' as const,
    sessionInfo: (id: string) =>
      id === 'side-1'
        ? {
            id: 'side-1',
            title: 'Side chat',
            agentId: 'claude-code' as const,
            status: 'ready' as const,
            updatedAt: 2000,
            createdAt: 1000,
            parentId: 'main-1',
            startedBy: null,
            archived: false,
            projectPath: '/work/app',
            scratch: false,
            sideOf: 'main-1',
          }
        : null,
    showingFocused: (id: string) => focused && id === 'side-1',
  })

  it('notifies for side-chat turn-ended, error, and permission when not actively viewing that side chat', () => {
    const sessions = makeSessions(false)
    const settings = { botWorkNotifications: false, subSessionNotifications: false }
    expect(endStaysQuiet('turn-ended', sessions, 'side-1', settings)).toBe(false)
    expect(endStaysQuiet('permission', sessions, 'side-1', settings)).toBe(false)
    expect(endStaysQuiet('error', sessions, 'side-1', settings)).toBe(false)
  })

  it('suppresses side-chat notifications when the user is actively viewing that side chat', () => {
    const sessions = makeSessions(true)
    const settings = { botWorkNotifications: false, subSessionNotifications: false }
    expect(endStaysQuiet('turn-ended', sessions, 'side-1', settings)).toBe(true)
    expect(endStaysQuiet('permission', sessions, 'side-1', settings)).toBe(true)
    expect(endStaysQuiet('error', sessions, 'side-1', settings)).toBe(true)
  })
})
