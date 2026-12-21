import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BotRequest } from '@shared/bots'
import type { BrowserState } from '@shared/browser'
import {
  DEFAULT_BOT_BROWSER_WIDTH,
  defaultBotMemoryDocMode,
  findBotWorkSessionForRepo,
  normalizeBotWorkspaceRelPath,
  resolveBotBrowserButtonState,
  resolveBotBrowserLayout,
  resolveBotFileOpenTarget,
  resolveBotFolderRevealTarget,
  shouldAnchorBotToastToChatColumn,
  shouldAutoCloseBotBrowserOnState,
  shouldAutoOpenBotBrowserOnState,
} from './bot-open-targets'

function makeBrowserState(sessionId: string, overrides: Partial<BrowserState> = {}): BrowserState {
  return {
    sessionId,
    tabs: [
      {
        id: 't1',
        title: 'Sign in · GitHub',
        url: 'https://github.com/login',
        by: 'agent',
        allowed: true,
        opener: null,
        loading: false,
        released: false,
      },
    ],
    selected: 't1',
    agentTab: 't1',
    url: 'https://github.com/login',
    title: 'Sign in · GitHub',
    page: true,
    agentUsed: true,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    viewport: null,
    control: { kind: 'idle' },
    originRequest: null,
    dialog: null,
    notice: null,
    certException: null,
    annotating: false,
    devtoolsMode: 'closed',
    consoleErrorCount: 0,
    ...overrides,
  }
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath: '/Users/dev/.kettu/bots/bot-1/workspace',
    title: 'Session',
    status: 'ready',
    createdAt: 100,
    updatedAt: 200,
    parentId: null,
    origin: 'user',
    permissionCount: 0,
    archivedAt: null,
    pinnedAt: null,
    ...overrides,
  } as SessionSummary
}

describe('bot open-target containment & browser visibility (#4660, #4751)', () => {
  it('enforces workspace path containment and rejects traversal or cross-host escapes (#4660)', () => {
    const workspace = '/Users/dev/.kettu/bots/bot-1/workspace'
    const remoteHost = 'b'.repeat(32)
    const remoteWorkspace = `kettu-host:${remoteHost}:/home/dev/.kettu/bots/bot-1/workspace`

    expect(normalizeBotWorkspaceRelPath('notes/review.md')).toBe('notes/review.md')
    expect(normalizeBotWorkspaceRelPath('/inbox/report.txt/')).toBe('inbox/report.txt')
    expect(normalizeBotWorkspaceRelPath('../outside.txt')).toBeNull()
    expect(normalizeBotWorkspaceRelPath('notes/../../etc/passwd')).toBeNull()
    expect(normalizeBotWorkspaceRelPath('   ')).toBe('   ')
    expect(normalizeBotWorkspaceRelPath('/')).toBeNull()

    // Workspace files route to Bot Files inline preview (relative, absolute, and remote workspace).
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: workspace,
        path: 'notes/review.md',
        web: false,
      }),
    ).toEqual({ kind: 'bot-space', botId: 'bot-1', path: 'notes/review.md' })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: '/Users/dev/repos/app',
        path: `${workspace}/tmp/output.json`,
        web: false,
      }),
    ).toEqual({ kind: 'bot-space', botId: 'bot-1', path: 'tmp/output.json' })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: remoteWorkspace,
        projectPath: remoteWorkspace,
        path: 'notes/plan.md',
        web: false,
      }),
    ).toEqual({ kind: 'bot-space', botId: 'bot-1', path: 'notes/plan.md' })

    // Traversal attempts never resolve to bot-space.
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: workspace,
        path: '../secret.txt',
        web: false,
      }).kind,
    ).not.toBe('bot-space')

    // Local external file opens in system default app; remote or web external file reports unsupported-remote.
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: '/Users/dev/repos/app',
        path: 'src/index.ts',
        web: false,
      }),
    ).toEqual({ kind: 'default-app', localPath: '/Users/dev/repos/app/src/index.ts' })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: '/Users/dev/repos/app',
        path: 'src/index.ts',
        web: true,
      }),
    ).toEqual({ kind: 'unsupported-remote', hostFile: '/Users/dev/repos/app/src/index.ts' })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: `kettu-host:${remoteHost}:/srv/repo`,
        path: 'README.md',
        web: false,
      }),
    ).toEqual({ kind: 'unsupported-remote', hostFile: '/srv/repo/README.md' })

    // Cross-host same POSIX path must NOT match local workspace.
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: `kettu-host:${remoteHost}:${workspace}`,
        path: 'notes/review.md',
        web: false,
      }),
    ).toEqual({
      kind: 'unsupported-remote',
      hostFile: `${workspace}/notes/review.md`,
    })

    // Bot-granted project/folder files route to inline preview on Desktop local, remote, and Web (#7893).
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: workspace,
        root: '/Users/dev/Reports',
        grantedRoot: true,
        path: 'Q4/summary.xlsx',
        web: false,
      }),
    ).toEqual({
      kind: 'bot-granted',
      botId: 'bot-1',
      root: '/Users/dev/Reports',
      path: 'Q4/summary.xlsx',
    })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: workspace,
        root: '/Users/dev/Reports',
        grantedRoot: true,
        path: 'Q4/summary.xlsx',
        web: true,
      }),
    ).toEqual({
      kind: 'bot-granted',
      botId: 'bot-1',
      root: '/Users/dev/Reports',
      path: 'Q4/summary.xlsx',
    })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: remoteWorkspace,
        projectPath: remoteWorkspace,
        root: `kettu-host:${remoteHost}:/srv/Reports`,
        grantedRoot: true,
        path: 'deck.pptx',
        web: false,
      }),
    ).toEqual({
      kind: 'bot-granted',
      botId: 'bot-1',
      root: `kettu-host:${remoteHost}:/srv/Reports`,
      path: 'deck.pptx',
    })

    // Granted root must still reject traversal and cross-host mismatches.
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: workspace,
        root: '/Users/dev/Reports',
        grantedRoot: true,
        path: '../secret.txt',
        web: true,
      }).kind,
    ).toBe('unsupported-remote')

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: workspace,
        root: `kettu-host:${remoteHost}:/srv/Reports`,
        grantedRoot: true,
        path: 'deck.pptx',
        web: false,
      }),
    ).toEqual({
      kind: 'unsupported-remote',
      hostFile: '/srv/Reports/deck.pptx',
    })

    // Folder reveal routing mirrors workspace vs external local vs remote boundaries.
    expect(
      resolveBotFolderRevealTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: workspace,
        path: 'inbox',
        web: false,
      }),
    ).toEqual({ kind: 'bot-space-folder', botId: 'bot-1', path: 'inbox' })

    expect(
      resolveBotFolderRevealTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: '/Users/dev/repos/app',
        path: 'src/components',
        web: false,
      }),
    ).toEqual({ kind: 'file-manager', localPath: '/Users/dev/repos/app/src/components' })

    expect(
      resolveBotFolderRevealTarget({
        botId: 'bot-1',
        workspacePath: workspace,
        projectPath: `kettu-host:${remoteHost}:/srv/repo`,
        path: 'packages/core',
        web: false,
      }),
    ).toEqual({ kind: 'unsupported-remote', hostFile: '/srv/repo/packages/core' })
  })

  it('maps same-machine WSL 2 Bot files and folders on Windows desktop while keeping remote/web isolated (#8273)', () => {
    const wslHost = 'd'.repeat(32)
    const wslWorkspace = `kettu-host:${wslHost}:/home/dev/.kettu/bots/bot-1/workspace`

    // Workspace and granted files still route to built-in Bot inline preview first.
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: wslWorkspace,
        path: 'notes/demo.mp4',
        web: false,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toEqual({ kind: 'bot-space', botId: 'bot-1', path: 'notes/demo.mp4' })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: wslWorkspace,
        root: `kettu-host:${wslHost}:/mnt/d/media`,
        grantedRoot: true,
        path: 'shot.png',
        web: false,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toEqual({
      kind: 'bot-granted',
      botId: 'bot-1',
      root: `kettu-host:${wslHost}:/mnt/d/media`,
      path: 'shot.png',
    })

    // Agent files and non-workspace WSL 2 files map to Windows paths instead of failing as remote.
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: wslWorkspace,
        path: '/home/dev/.gemini/brain/shot.png',
        agent: true,
        web: false,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toEqual({
      kind: 'default-app',
      localPath: '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\.gemini\\brain\\shot.png',
    })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: `kettu-host:${wslHost}:/mnt/d/scripts`,
        path: 'render.mjs',
        web: false,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toEqual({
      kind: 'default-app',
      localPath: 'D:\\scripts\\render.mjs',
    })

    // Non-workspace folders on local WSL 2 reveal in Windows Explorer via mapped paths.
    expect(
      resolveBotFolderRevealTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: `kettu-host:${wslHost}:/mnt/d/projects`,
        path: 'app/dist',
        web: false,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toEqual({
      kind: 'file-manager',
      localPath: 'D:\\projects\\app\\dist',
    })

    expect(
      resolveBotFolderRevealTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: `kettu-host:${wslHost}:/home/dev/projects`,
        path: 'app/out',
        web: false,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toEqual({
      kind: 'file-manager',
      localPath: '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\projects\\app\\out',
    })

    // Web client, missing distro (non-Windows or remote SSH host), or unsafe distro never map.
    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: `kettu-host:${wslHost}:/mnt/d/scripts`,
        path: 'render.mjs',
        web: true,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toEqual({ kind: 'unsupported-remote', hostFile: '/mnt/d/scripts/render.mjs' })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: `kettu-host:${wslHost}:/mnt/d/scripts`,
        path: 'render.mjs',
        web: false,
        wslDistro: null,
      }),
    ).toEqual({ kind: 'unsupported-remote', hostFile: '/mnt/d/scripts/render.mjs' })

    expect(
      resolveBotFileOpenTarget({
        botId: 'bot-1',
        workspacePath: wslWorkspace,
        projectPath: `kettu-host:${wslHost}:/home/dev/scripts`,
        path: 'render.mjs',
        web: false,
        wslDistro: '../evil',
      }),
    ).toEqual({ kind: 'unsupported-remote', hostFile: '/home/dev/scripts/render.mjs' })
  })

  it('matches active unarchived bot_work sessions for repo/worktree diff and Git routing (#4660)', () => {
    const repo = '/Users/dev/repos/app'
    const remoteHost = 'c'.repeat(32)
    const remoteRepo = `kettu-host:${remoteHost}:/srv/app`

    const sessionsById: Record<string, SessionSummary> = {
      'sess-archived': makeSummary('sess-archived', {
        origin: 'bot_work',
        bot: { botId: 'bot-1', role: 'work', requestId: 'req-archived' },
        projectPath: repo,
        updatedAt: 999,
        archivedAt: 500,
      }),
      'sess-other-bot': makeSummary('sess-other-bot', {
        origin: 'bot_work',
        bot: { botId: 'bot-2', role: 'work', requestId: 'req-other' },
        projectPath: repo,
        updatedAt: 999,
      }),
      'sess-work-old': makeSummary('sess-work-old', {
        origin: 'bot_work',
        bot: { botId: 'bot-1', role: 'work', requestId: 'req-old' },
        projectPath: repo,
        updatedAt: 300,
      }),
      'sess-work-new': makeSummary('sess-work-new', {
        origin: 'bot_work',
        bot: { botId: 'bot-1', role: 'work', requestId: 'req-new' },
        projectPath: repo,
        worktree: {
          path: '/Users/dev/worktrees/app-fix',
          cwd: '/Users/dev/worktrees/app-fix',
          branch: 'fix/demo',
          base: 'dev',
          baseOid: '0123456789abcdef',
          state: 'ready',
          repositories: [],
        },
        updatedAt: 600,
      }),
      'sess-remote-work': makeSummary('sess-remote-work', {
        origin: 'bot_work',
        bot: { botId: 'bot-1', role: 'work', requestId: 'req-remote' },
        projectPath: remoteRepo,
        updatedAt: 400,
      }),
    }

    const requestsById: Record<string, BotRequest> = {
      'req-remote': {
        id: 'req-remote',
        botId: 'bot-1',
        sessionId: 'sess-remote-work',
        projectPath: '/srv/app',
        targetHostId: remoteHost,
        archivedAt: null,
      } as BotRequest,
    }

    // Picks most recent unarchived work session owned by bot-1, ignoring archived and other-bot sessions.
    expect(findBotWorkSessionForRepo('bot-1', repo, requestsById, sessionsById)).toEqual({
      sessionId: 'sess-work-new',
      projectPath: repo,
    })

    // Matches nested worktree paths and remote host-qualified repositories.
    expect(
      findBotWorkSessionForRepo(
        'bot-1',
        '/Users/dev/worktrees/app-fix/src',
        requestsById,
        sessionsById,
      ),
    ).toEqual({
      sessionId: 'sess-work-new',
      projectPath: repo,
    })

    expect(findBotWorkSessionForRepo('bot-1', remoteRepo, requestsById, sessionsById)).toEqual({
      sessionId: 'sess-remote-work',
      projectPath: remoteRepo,
    })

    // Unrelated repo returns null so Bot chat falls back to lightweight read-only diff dialog.
    expect(
      findBotWorkSessionForRepo('bot-1', '/Users/dev/repos/unrelated', requestsById, sessionsById),
    ).toBeNull()
  })

  it('auto-opens Bot browser on first agent tab, sign-in handoff, or origin request and folds on empty (#4751)', () => {
    const initial = makeBrowserState('sess-bot-main')
    expect(shouldAutoOpenBotBrowserOnState(undefined, initial, 'bot_main')).toBe(true)
    expect(shouldAutoOpenBotBrowserOnState(undefined, initial, 'user')).toBe(false)

    // User-only blank tab does not unexpectedly hijack on initial state.
    const userOnly = makeBrowserState('sess-bot-main', {
      tabs: [{ ...initial.tabs[0]!, by: 'user' }],
    })
    expect(shouldAutoOpenBotBrowserOnState(undefined, userOnly, 'bot_main')).toBe(false)

    // Routine updates while user dismissed the drawer stay closed.
    const sameTabs = makeBrowserState('sess-bot-main', { title: 'Updated' })
    expect(shouldAutoOpenBotBrowserOnState(initial, sameTabs, 'bot_main')).toBe(false)

    // Transition into browser_ask_user (login handoff) auto-opens drawer once.
    const asking = makeBrowserState('sess-bot-main', {
      control: {
        kind: 'asks',
        ask: {
          id: 1,
          step: 'sign_in',
          reason: 'Please sign in to continue',
          target: 'github.com',
        },
      },
    })
    expect(shouldAutoOpenBotBrowserOnState(sameTabs, asking, 'bot_main')).toBe(true)
    expect(shouldAutoOpenBotBrowserOnState(asking, asking, 'bot_main')).toBe(false)

    // Transition into a pending origin permission request auto-opens drawer.
    const withOrigin = makeBrowserState('sess-bot-main', {
      originRequest: { id: 1, origin: 'https://github.com', decision: null },
    })
    expect(shouldAutoOpenBotBrowserOnState(sameTabs, withOrigin, 'bot_main')).toBe(true)

    // Closing the last built-in tab folds the drawer; external Chrome sessions stay open.
    const empty = makeBrowserState('sess-bot-main', {
      tabs: [],
      selected: null,
      url: null,
      page: false,
    })
    expect(shouldAutoCloseBotBrowserOnState(initial, empty, 'bot_main', 'builtin')).toBe(true)
    expect(shouldAutoCloseBotBrowserOnState(initial, empty, 'bot_main', 'extension')).toBe(false)
    expect(shouldAutoCloseBotBrowserOnState(initial, empty, 'user', 'builtin')).toBe(false)
  })

  it('derives top-bar browser button state and docked/overlay geometry accurately (#4751)', () => {
    expect(
      resolveBotBrowserButtonState({
        isWeb: true,
        sessionId: 'sess-bot-main',
        open: false,
        tabCount: 2,
      }).visible,
    ).toBe(false)

    expect(
      resolveBotBrowserButtonState({
        isWeb: false,
        sessionId: 'sess-bot-main',
        open: false,
        tabCount: 0,
      }).visible,
    ).toBe(false)

    expect(
      resolveBotBrowserButtonState({
        isWeb: false,
        sessionId: 'sess-bot-main',
        open: false,
        tabCount: 1,
        controlKind: 'asks',
        unseen: true,
      }),
    ).toEqual({
      visible: true,
      open: false,
      tabCount: 1,
      needsUser: true,
      agentActive: false,
      unseen: true,
    })

    expect(
      resolveBotBrowserButtonState({
        isWeb: false,
        sessionId: 'sess-bot-main',
        open: true,
        tabCount: 2,
        controlKind: 'agent',
        unseen: true,
      }),
    ).toEqual({
      visible: true,
      open: true,
      tabCount: 2,
      needsUser: false,
      agentActive: true,
      unseen: false,
    })

    expect(resolveBotBrowserLayout(1280)).toEqual({
      overlay: false,
      width: DEFAULT_BOT_BROWSER_WIDTH,
    })
    expect(resolveBotBrowserLayout(760).overlay).toBe(true)
  })
})

describe('shouldAnchorBotToastToChatColumn', () => {
  it('anchors toasts to the chat column when the docked right column or right drawer is open', () => {
    expect(
      shouldAnchorBotToastToChatColumn({
        hasChatCol: true,
        rightDrawerOpen: false,
        showProfileArea: true,
        floating: false,
        dockedOpen: true,
      }),
    ).toBe(true)

    expect(
      shouldAnchorBotToastToChatColumn({
        hasChatCol: true,
        rightDrawerOpen: true,
        showProfileArea: false,
        floating: true,
        dockedOpen: false,
      }),
    ).toBe(true)
  })

  it('waits until the chat column DOM node is mounted before enabling toast anchoring', () => {
    expect(
      shouldAnchorBotToastToChatColumn({
        hasChatCol: false,
        rightDrawerOpen: false,
        showProfileArea: true,
        floating: false,
        dockedOpen: true,
      }),
    ).toBe(false)

    expect(
      shouldAnchorBotToastToChatColumn({
        hasChatCol: false,
        rightDrawerOpen: true,
        showProfileArea: false,
        floating: false,
        dockedOpen: false,
      }),
    ).toBe(false)
  })

  it('falls back to the full main area when the right column is floating, collapsed, or hidden', () => {
    expect(
      shouldAnchorBotToastToChatColumn({
        hasChatCol: true,
        rightDrawerOpen: false,
        showProfileArea: true,
        floating: true,
        dockedOpen: true,
      }),
    ).toBe(false)

    expect(
      shouldAnchorBotToastToChatColumn({
        hasChatCol: true,
        rightDrawerOpen: false,
        showProfileArea: true,
        floating: false,
        dockedOpen: false,
      }),
    ).toBe(false)

    expect(
      shouldAnchorBotToastToChatColumn({
        hasChatCol: true,
        rightDrawerOpen: false,
        showProfileArea: false,
        floating: false,
        dockedOpen: true,
      }),
    ).toBe(false)
  })
})

describe('defaultBotMemoryDocMode', () => {
  it('defaults existing memory entries to preview mode and new entries to edit mode', () => {
    expect(defaultBotMemoryDocMode('edit')).toBe('preview')
    expect(defaultBotMemoryDocMode('create')).toBe('edit')
  })
})
