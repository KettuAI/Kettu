import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionOutputs, SessionSummary } from '@shared/agent-host'
import { BOARD_SECTION_IDS, type BoardSectionId } from '@shared/board'
import type { Issue, PullRequest } from '@shared/git'
import type { ArtifactEntry, ThreadState } from '@shared/thread'

let mockSessionsById: Record<string, SessionSummary> = {}
let mockReplicas: Record<string, { state: ThreadState | null }> = {}
let mockArtifactLive = new Set<string>()
let mockArtifactTitles = new Map<string, string>()
let mockOutputs: SessionOutputs | null = null
let mockPullRequests: Record<string, PullRequest> = {}
let mockIssues: Record<string, Issue> = {}
let mockGitStatus: Record<string, unknown> = {}
let mockSectionOrder: BoardSectionId[] = [...BOARD_SECTION_IDS]

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key
      const suffix = Object.entries(params)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(',')
      return `${key}(${suffix})`
    },
  }),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: <T>(selector: (state: { byId: Record<string, SessionSummary> }) => T) =>
    selector({ byId: mockSessionsById }),
  hostOfSession: () => null,
  sessionTitle: (summary: SessionSummary) => summary.title ?? summary.id,
}))

vi.mock('@renderer/stores/projects', () => ({
  useProjectsStore: <T>(selector: (state: { projects: never[] }) => T) =>
    selector({ projects: [] }),
  findProjectForSession: () => undefined,
  projectFolders: () => [],
}))

vi.mock('@renderer/stores/hosts', () => ({
  useTerminalAllowed: () => true,
}))

vi.mock('@renderer/features/session/composer/host-info', () => ({
  useHostInfo: () => ({ name: 'This computer', platform: 'darwin' }),
}))

vi.mock('@renderer/stores/threads', () => {
  const useThreadsStore = Object.assign(
    <T>(selector: (state: { replicas: Record<string, { state: ThreadState | null }> }) => T) =>
      selector({ replicas: mockReplicas }),
    {
      subscribe: vi.fn(() => () => {}),
      getState: () => ({ replicas: mockReplicas }),
    },
  )
  return { useThreadsStore }
})

vi.mock('@renderer/stores/artifacts', () => ({
  artifactListShown: vi.fn(),
  artifactStanding: (_state: unknown, id: string) =>
    mockArtifactLive.has(id) ? 'live' : 'missing',
  useArtifactsStore: <T>(selector: (state: Record<string, never>) => T) => selector({}),
}))

vi.mock('@renderer/stores/git', () => ({
  useGitStore: <T>(
    selector: (state: {
      status: Record<string, unknown>
      running: Record<string, never>
      failed: Record<string, never>
      currentPr: Record<string, PullRequest | null>
      byHost: Record<
        string,
        {
          pullRequests: Record<string, PullRequest>
          pullRequestAliases: Record<string, string>
          issues: Record<string, Issue>
          stacks: Record<string, never>
        }
      >
    }) => T,
  ) =>
    selector({
      status: mockGitStatus,
      running: {},
      failed: {},
      currentPr: {},
      byHost: {
        '': {
          pullRequests: mockPullRequests,
          pullRequestAliases: {},
          issues: mockIssues,
          stacks: {},
        },
      },
    }),
  ghStateOf: () => 'ready',
  openGitDialog: vi.fn(),
  refreshGitProject: vi.fn(),
  pullRequestOf: (
    s: { byHost: Record<string, { pullRequests: Record<string, PullRequest> }> },
    _hostId: string | null,
    url: string,
  ) => s.byHost['']?.pullRequests[url],
  issueOf: (
    s: { byHost: Record<string, { issues: Record<string, Issue> }> },
    _hostId: string | null,
    url: string,
  ) => s.byHost['']?.issues[url],
  stackOf: () => undefined,
  loadReference: vi.fn(),
  watchReference: vi.fn(() => () => {}),
}))

vi.mock('@renderer/features/git/branch-popover', () => ({
  BranchPopover: () => createElement('div', { 'data-testid': 'branch-popover' }),
}))

vi.mock('@renderer/features/git/branch-switcher', () => ({
  BranchSwitcher: () => null,
}))

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  HoverCardTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) => {
    if (render && typeof render === 'object' && 'type' in render) {
      const el = render as { type: string; props?: Record<string, unknown> }
      return createElement(el.type, el.props, children)
    }
    return createElement('div', null, children)
  },
  HoverCardContent: () => null,
}))

vi.mock('@renderer/features/sidebar/use-outputs', () => ({
  useOutputs: () => mockOutputs,
  invalidateSessionOutputs: vi.fn(),
}))

vi.mock('@renderer/features/sidebar/sortable-list', () => ({
  SortableList: ({ className, children }: { className?: string; children: ReactNode }) =>
    createElement('div', { 'data-testid': 'sortable-list', className }, children),
  SortableGroup: ({
    id,
    className,
    children,
  }: {
    id: string
    className?: string
    children: (handleRef: (el: Element | null) => void) => ReactNode
  }) =>
    createElement(
      'div',
      { 'data-testid': `sortable-group-${id}`, className },
      children(() => {}),
    ),
}))

vi.mock('@renderer/stores/board', () => {
  const state = () => ({
    seen: {},
    sectionOrder: mockSectionOrder,
    sectionOpen: { git: true, agents: true, terminals: true, status: true, artifacts: true },
    historyOpen: {},
    focusRequest: null,
    desktopDrag: null,
    mobileDrag: null,
  })
  const useBoardStore = Object.assign(
    <T>(selector: (s: ReturnType<typeof state>) => T) => selector(state()),
    {
      setState: vi.fn(),
      getState: state,
    },
  )
  return {
    useBoardStore,
    moveBoardSection: vi.fn(),
    toggleBoardSection: vi.fn(),
    setBoardHistoryOpen: vi.fn(),
    clearBoardFocusRequest: vi.fn(),
    setBoardDesktopDrag: vi.fn(),
    setBoardMobileDrag: vi.fn(),
    setBoardDragPointer: vi.fn(),
    clearBoardClickSuppression: vi.fn(),
    isBoardClickSuppressed: () => false,
  }
})

vi.mock('@renderer/stores/view', () => ({
  openSession: vi.fn(),
  openArtifactTab: vi.fn(),
  toggleTerminal: vi.fn(),
  closeSidePanel: vi.fn(),
  useViewStore: <T>(selector: (state: { sidePane: Record<string, string> }) => T) =>
    selector({ sidePane: {} }),
}))

vi.mock('@renderer/features/git/pane/open-pane', () => ({
  openGitPane: vi.fn(),
}))

vi.mock('@renderer/features/git/gh-reference', () => ({
  ReferenceHoverCard: ({ trigger }: { trigger: ReactNode }) => trigger,
}))

vi.mock('@renderer/features/session/open-link', () => ({
  sessionLinkProps: (url: string) => ({ href: url, onClick: vi.fn() }),
  LinkSessionContext: ({ children }: { children?: ReactNode }) => children,
}))

vi.mock('@renderer/features/shell/narrow', () => ({
  usePhoneWindow: () => false,
}))

vi.mock('@renderer/features/shell/project-icon', () => ({
  ProjectMark: () => createElement('span', { 'data-testid': 'project-mark' }),
}))

vi.mock('@renderer/features/session/subagent/progress', async () => {
  const { subagentRunning } = await import('@shared/session-groups')
  return {
    subagentRunning,
    useSubagentDigests: () => ({}),
    useLoadSubagent: vi.fn(),
  }
})

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: ({ agent }: { agent: string }) =>
    createElement('span', { 'data-testid': 'agent-mark', 'data-agent': agent }),
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('button', { type: 'button', className }, children),
}))

vi.mock('@renderer/features/shell/panel-button', () => ({
  PaneBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { className }, children),
  PaneEmpty: ({ title, text }: { title: ReactNode; text?: ReactNode }) =>
    createElement(
      'div',
      { 'data-testid': 'pane-empty' },
      createElement('b', null, title),
      createElement('p', null, text),
    ),
  PaneIcon: () => createElement('span', { 'data-testid': 'pane-icon' }),
}))

vi.mock('./artifact-row', () => ({
  ArtifactRow: ({ artifactId }: { artifactId: string }) =>
    createElement(
      'div',
      { 'data-testid': 'artifact-row', 'data-artifact-id': artifactId },
      mockArtifactTitles.get(artifactId) ?? artifactId,
    ),
}))

vi.mock('./row-parts', () => ({
  Clock: ({ since }: { since: number }) =>
    createElement('span', { 'data-testid': 'clock', 'data-since': String(since) }),
  Countdown: ({ until }: { until: number }) =>
    createElement('span', { 'data-testid': 'countdown', 'data-until': String(until) }),
  Ago: () => createElement('span', null, 'now'),
  Fold: ({ open, children }: { open: boolean; children: ReactNode }) =>
    createElement('div', { 'data-testid': 'fold', 'data-open': String(open) }, children),
}))

vi.mock('./board.css', () => ({}))

import BoardPane, { FloatingBoardRail } from './board-pane'

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/Users/dev/kettu',
    scratch: false,
    title: id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 100,
    updatedAt: 100,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: 'main',
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

function makePr(number: number, overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    url: `https://github.com/KettuAI/Kettu/pull/${number}`,
    owner: 'KettuAI',
    repo: 'Kettu',
    number,
    title: `PR #${number}`,
    state: 'open',
    head: `feat/pr-${number}`,
    base: 'main',
    checks: { state: 'passing', passed: 3, failed: 0, pending: 0, runs: [] },
    review: 'approved',
    mergeable: 'clean',
    updatedAt: 1_000 + number,
    author: null,
    createdAt: 1_000,
    mergedAt: null,
    closedAt: null,
    additions: 12,
    deletions: 4,
    changedFiles: 2,
    ...overrides,
  }
}

function threadWithArtifact(sessionId: string, artifactId: string, title: string): ThreadState {
  const entry: ArtifactEntry = {
    kind: 'artifact',
    id: `entry-${artifactId}`,
    artifactId,
    action: 'create',
    title,
    version: 1,
    writes: 1,
    after: null,
  }
  return {
    session: {
      id: sessionId,
      agentId: 'claude-code',
      projectPath: '/Users/dev/kettu',
      acpSessionId: null,
      status: 'ready',
      title: 'Parent',
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1,
      updatedAt: 1,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
      background: [],
    },
    order: [entry.id],
    byId: { [entry.id]: entry },
  }
}

function renderBoard(sessionId = 'parent'): string {
  return renderToStaticMarkup(createElement(BoardPane, { sessionId }))
}

beforeEach(() => {
  mockSessionsById = { parent: summary('parent', { title: 'Parent session' }) }
  mockReplicas = {}
  mockArtifactLive = new Set()
  mockArtifactTitles = new Map()
  mockOutputs = null
  mockPullRequests = {}
  mockIssues = {}
  mockGitStatus = {}
  mockSectionOrder = [...BOARD_SECTION_IDS]
})

describe('BoardPane (#3059, #2917, #2918)', () => {
  it('shows the pinned project card and empty state when no section has items', () => {
    const html = renderBoard()

    expect(html).toContain('kb-project-card')
    expect(html).toContain('~/kettu')
    expect(html).toContain('data-testid="pane-empty"')
    expect(html).toContain('empty.title')
    expect(html).not.toContain('kb-head')
  })

  it('keeps the board empty when only archived or prepared child sessions exist', () => {
    mockSessionsById.archived = summary('archived', {
      parentId: 'parent',
      origin: 'user',
      title: 'Archived task',
      status: 'running',
      archivedAt: 200,
    })
    mockSessionsById.draft = summary('draft', {
      parentId: 'parent',
      origin: 'user',
      title: 'Draft sub-session',
      status: 'starting',
      prepared: { config: [], notices: [], openedAt: 100 },
    })

    const html = renderBoard()

    expect(html).not.toContain('Archived task')
    expect(html).not.toContain('Draft sub-session')
    expect(html).toContain('data-testid="pane-empty"')
  })

  it('renders running child sessions in the Agents section with unified StatusRow grammar', () => {
    mockSessionsById.started = summary('started', {
      parentId: 'parent',
      origin: 'user',
      agentId: 'codex',
      title: 'Inspect build failure',
      status: 'running',
      createdAt: 1_000,
      turnStartedAt: 1_200,
    })

    const html = renderBoard()

    expect(html).not.toContain('data-testid="pane-empty"')
    expect(html).toContain('data-section="agents"')
    expect(html).toContain('sections.agents')
    expect(html).toContain('Inspect build failure')
    expect(html).toContain('status.agent.running')
    expect(html).toContain('data-agent="codex"')
    expect(html).toContain('data-since="1200"')
  })

  it('renders waiting and running sub-agents once without duplicating them', () => {
    mockSessionsById.sub = summary('sub', {
      parentId: 'parent',
      origin: 'subagent',
      agentId: 'claude-code',
      title: 'Explore codebase',
      status: 'running',
      createdAt: 1_000,
    })
    mockSessionsById.started = summary('started', {
      parentId: 'parent',
      origin: 'user',
      agentId: 'codex',
      title: 'Verify fix',
      status: 'awaiting_permission',
      createdAt: 1_100,
    })

    const html = renderBoard()

    expect(html).toContain('status.agent.waiting')
    expect(html).toContain('status.agent.running')
    expect(html).toContain('Explore codebase')
    expect(html).toContain('Verify fix')
  })

  it('keeps ended child sessions folded inside the Agents +N drawer closed by default unless opened', () => {
    mockSessionsById.done = summary('done', {
      parentId: 'parent',
      origin: 'user',
      title: 'Completed audit',
      status: 'ready',
      createdAt: 1_000,
      updatedAt: 5_000,
    })

    const html = renderBoard()

    expect(html).toContain('data-section="agents"')
    expect(html).not.toContain('sections.earlier')
    expect(html).toContain('+1')
    expect(html).toContain('Completed audit')
    expect(html).toContain('class="kb-sec-history-btn" aria-expanded="false"')
    expect(html).toContain(
      '<div data-testid="fold" data-open="false"><div class="kb-history-drawer">',
    )
  })

  it('detects when an item transitions from shown to folded drawer for the 5s auto-peek', async () => {
    const { detectDrawerAutoPeek, DRAWER_AUTO_PEEK_MS } = await import('./board-model')
    expect(DRAWER_AUTO_PEEK_MS).toBe(5_000)

    const empty = { shown: new Set<string>(), folded: new Set<string>() }
    const initial = {
      agents: { shown: new Set(['ag-1']), folded: new Set<string>() },
      terminals: { ...empty },
      status: { shown: new Set(['pr-1']), folded: new Set<string>() },
      artifacts: { ...empty },
    }
    // Initial render (null prev) never triggers auto-peek.
    expect(
      detectDrawerAutoPeek(null, {
        agents: { shown: [], folded: ['ag-done'] },
        terminals: { shown: [], folded: [] },
        status: { shown: [], folded: ['pr-done'] },
        artifacts: { shown: [], folded: [] },
      }),
    ).toEqual([])

    // Moving ag-1 from shown -> folded triggers auto-peek for agents only; pr-new appearing already folded does not.
    expect(
      detectDrawerAutoPeek(initial, {
        agents: { shown: [], folded: ['ag-1'] },
        terminals: { shown: [], folded: [] },
        status: { shown: ['pr-1'], folded: ['pr-new'] },
        artifacts: { shown: [], folded: [] },
      }),
    ).toEqual(['agents'])
  })

  it('renders GitHub status items ranked by priority and folds settled/overflow into +N', () => {
    const prLive = makePr(3031, {
      title: 'CI Checking PR',
      checks: { state: 'pending', passed: 1, failed: 0, pending: 2, runs: [] },
      updatedAt: 2_000,
    })
    const prFailed = makePr(3027, {
      title: 'CI Failed PR',
      checks: { state: 'failing', passed: 1, failed: 1, pending: 0, runs: [] },
      updatedAt: 3_000,
    })
    const prMerged = makePr(3026, {
      title: 'Merged PR',
      state: 'merged',
      mergedAt: 4_000,
      updatedAt: 4_000,
    })
    mockPullRequests = {
      [prLive.url]: prLive,
      [prFailed.url]: prFailed,
      [prMerged.url]: prMerged,
    }
    mockOutputs = {
      artifacts: [],
      references: [prFailed.url, prMerged.url, prLive.url],
      reply: null,
      turnMs: null,
    }

    const html = renderBoard()

    expect(html).toContain('data-section="status"')
    expect(html).toContain('CI Checking PR')
    expect(html).toContain('CI Failed PR')
    expect(html).toContain('Merged PR')
    // Tier 4 (Checking) must appear before Tier 3 (Failed) even when Failed has a newer timestamp.
    expect(html.indexOf('CI Checking PR')).toBeLessThan(html.indexOf('CI Failed PR'))
    // Settled PR folds into the +1 drawer.
    expect(html).toContain('+1')
    expect(html).toContain('kb-history-drawer')
  })

  it('renders artifacts in their own section', () => {
    mockReplicas.parent = { state: threadWithArtifact('parent', 'art-1', 'Design Notes') }
    mockArtifactLive.add('art-1')
    mockArtifactTitles.set('art-1', 'Design Notes')

    const html = renderBoard()

    expect(html).not.toContain('data-testid="pane-empty"')
    expect(html).toContain('data-section="artifacts"')
    expect(html).toContain('Design Notes')
  })

  it('renders scheduled timers with countdown and cron jobs in the Terminals section', () => {
    const state = threadWithArtifact('parent', 'art-1', 'Notes')
    state.order = []
    state.byId = {}
    state.session.background = [
      {
        id: 'timer-1',
        kind: 'monitor',
        title: 'Check CI build',
        command: 'Timer: 5m',
        status: 'running',
        startedAt: 10_000,
        endedAt: null,
        summary: null,
        entryId: 't:timer-1',
        schedule: { mode: 'timer', durationSeconds: 300, fireAt: 310_000 },
      },
      {
        id: 'cron-1',
        kind: 'monitor',
        title: 'Patrol issues',
        command: 'Cron: */30 * * * *',
        status: 'running',
        startedAt: 20_000,
        endedAt: null,
        summary: null,
        entryId: 't:cron-1',
        schedule: { mode: 'cron', cron: '*/30 * * * *', daemon: true },
      },
    ]
    mockReplicas.parent = { state }

    const html = renderBoard()

    expect(html).toContain('data-section="terminals"')
    expect(html).toContain('Check CI build')
    expect(html).toContain('Timer: 5m')
    expect(html).toContain('data-testid="countdown" data-until="310000"')
    expect(html).toContain('Patrol issues')
    expect(html).toContain('Cron: */30 * * * *')
    expect(html).toContain('data-testid="clock" data-since="20000"')
  })
})

describe('FloatingBoardRail (#3094)', () => {
  it('renders only the floating project card and omits empty placeholder when no section has items', () => {
    const html = renderToStaticMarkup(createElement(FloatingBoardRail, { sessionId: 'parent' }))

    expect(html).toContain('kb-floating-rail')
    expect(html).toContain('kb-float-stack')
    expect(html).toContain('kb-project-card')
    expect(html).not.toContain('data-testid="pane-empty"')
    expect(html).not.toContain('kb-float-sections')
  })

  it('mounts populated section cards in the floating sections container while sharing section order', () => {
    mockReplicas.parent = { state: threadWithArtifact('parent', 'art-1', 'Design Notes') }
    mockArtifactLive.add('art-1')
    mockArtifactTitles.set('art-1', 'Design Notes')

    const html = renderToStaticMarkup(createElement(FloatingBoardRail, { sessionId: 'parent' }))

    expect(html).toContain('kb-floating-rail')
    expect(html).toContain('kb-float-sections')
    expect(html).toContain('data-section="artifacts"')
    expect(html).not.toContain('data-section="agents"')
    expect(html).not.toContain('data-section="terminals"')
    expect(html).not.toContain('data-section="status"')
    expect(html).toContain('Design Notes')
  })

  it('renders the Git section right after ProjectCard and above Terminals with branch, worktree and quick actions', () => {
    mockGitStatus = {
      '/Users/dev/kettu': {
        projectPath: '/Users/dev/kettu',
        repo: { root: '/Users/dev/kettu', gitDir: '/Users/dev/kettu/.git/worktrees/wt-1' },
        head: { branch: 'feat/board-git', oid: 'abc1234', detached: false },
        upstream: { name: 'origin/feat/board-git', ahead: 2, behind: 1 },
        base: { name: 'main', ahead: 2, behind: 0 },
        changes: {
          staged: 1,
          unstaged: 2,
          untracked: 0,
          conflicted: 0,
          insertions: 15,
          deletions: 3,
        },
        operation: null,
        commits: [],
        remote: {
          name: 'origin',
          url: 'https://github.com/KettuAI/Kettu',
          github: { owner: 'KettuAI', repo: 'Kettu' },
        },
        defaultBranch: 'main',
        push: {
          kind: 'remote',
          remote: 'origin',
          github: { owner: 'KettuAI', repo: 'Kettu' },
          branch: 'feat/board-git',
          setUpstream: false,
        },
        lastFetchedAt: 1000,
        updatedAt: 1000,
        stale: false,
      },
    }
    mockReplicas.parent = {
      state: {
        ...threadWithArtifact('parent', 'art-1', 'Notes'),
        order: [],
        byId: {},
        session: {
          ...threadWithArtifact('parent', 'art-1', 'Notes').session,
          background: [
            {
              id: 'bg-1',
              kind: 'shell',
              title: 'pnpm dev',
              command: 'pnpm dev',
              status: 'running',
              startedAt: 10_000,
              endedAt: null,
              summary: null,
              entryId: undefined,
            },
          ],
        },
      },
    }

    const html = renderBoard()

    expect(html).toContain('data-section="git"')
    expect(html).toContain('kb-git-trigger')
    expect(html).not.toContain('kb-proj__stat')
    expect(html).toContain('feat/board-git')
    expect(html).toContain('git.worktree')
    expect(html).toContain('git.pull')
    expect(html).toContain('git.push')
    expect(html).toContain('git.createPr')
    expect(html).toContain('git.diffCount')
    expect(html.indexOf('kb-project-card')).toBeLessThan(html.indexOf('data-section="git"'))
    expect(html.indexOf('data-section="git"')).toBeLessThan(
      html.indexOf('data-section="terminals"'),
    )
    expect(html).not.toContain('kb-git-unpub')

    // Unpublished branch/repo displays the cloud indicator in the Git section.
    mockGitStatus = {
      '/Users/dev/kettu': {
        ...(mockGitStatus['/Users/dev/kettu'] as Record<string, unknown>),
        upstream: null,
        push: { kind: 'publish-branch', remote: 'origin', branch: 'feat/board-git' },
      },
    }
    const unpubHtml = renderBoard()
    expect(unpubHtml).toContain('kb-git-unpub')
    expect(unpubHtml).toContain('git.unpublished')
  })
})
