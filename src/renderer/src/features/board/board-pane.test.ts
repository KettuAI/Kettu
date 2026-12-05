import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionOutputs, SessionSummary } from '@shared/agent-host'
import { BOARD_SECTION_IDS, type BoardSectionId } from '@shared/board'
import type { Issue, PullRequest } from '@shared/git'
import type { ArtifactEntry, ThreadState } from '@shared/thread'

let mockSessionsById: Record<string, SessionSummary> = {}
let mockBotsById: Record<string, { id: string; name: string }> = {}
let mockReplicas: Record<string, { state: ThreadState | null }> = {}
let mockArtifactLive = new Set<string>()
let mockArtifactTitles = new Map<string, string>()
let mockOutputs: SessionOutputs | null = null
let mockPullRequests: Record<string, PullRequest> = {}
let mockIssues: Record<string, Issue> = {}
let mockGitStatus: Record<string, unknown> = {}
let mockSectionOrder: BoardSectionId[] = [...BOARD_SECTION_IDS]
let mockSectionOpen: Record<BoardSectionId, boolean> = {
  git: true,
  agents: true,
  terminals: true,
  status: true,
  artifacts: true,
}
let mockHistoryOpen: Record<string, Partial<Record<BoardSectionId, boolean>>> = {}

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

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: <T>(
    selector: (state: { byId: Record<string, { id: string; name: string }> }) => T,
  ) => selector({ byId: mockBotsById }),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: <T>(selector: (state: { byId: Record<string, SessionSummary> }) => T) =>
    selector({ byId: mockSessionsById }),
  hostOfSession: () => null,
  sessionTitle: (summary: SessionSummary) => summary.title ?? summary.id,
  childSummaries: (byId: Record<string, SessionSummary>, parentId: string) =>
    Object.values(byId).filter((s) => s.parentId === parentId),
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
  BOARD_STALE_MS: 30_000,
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
    sectionOpen: mockSectionOpen,
    historyOpen: mockHistoryOpen,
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
  mockBotsById = {}
  mockReplicas = {}
  mockArtifactLive = new Set()
  mockArtifactTitles = new Map()
  mockOutputs = null
  mockPullRequests = {}
  mockIssues = {}
  mockGitStatus = {}
  mockSectionOrder = [...BOARD_SECTION_IDS]
  mockSectionOpen = { git: true, agents: true, terminals: true, status: true, artifacts: true }
  mockHistoryOpen = {}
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

  it('collapses ended-only Agents into a single-layer section without a second +N button', () => {
    mockSessionsById.done = summary('done', {
      parentId: 'parent',
      origin: 'user',
      title: 'Completed audit',
      status: 'ready',
      createdAt: 1_000,
      updatedAt: 5_000,
    })

    const html = renderBoard()

    expect(html).toContain('data-section="agents" data-open="false"')
    expect(html).not.toContain('sections.earlier')
    expect(html).not.toContain('kb-sec-history-btn')
    expect(html).not.toContain('kb-sec-more')
    expect(html).toContain('section.rollupEnded(count=1)')
    expect(html).toContain('Completed audit')

    // 手动展开后单层直接呈现历史列表，不嵌套次级折叠栏。
    mockHistoryOpen = { parent: { agents: true } }
    const expanded = renderBoard()
    expect(expanded).toContain('data-section="agents" data-open="true"')
    expect(expanded).not.toContain('kb-sec-more')
    expect(expanded).toContain('Completed audit')
  })

  it('places the ended drawer toggle at the bottom when both live and ended Agents exist', () => {
    mockSessionsById.live = summary('live', {
      parentId: 'parent',
      origin: 'user',
      title: 'Running check',
      status: 'running',
      createdAt: 2_000,
      turnStartedAt: 2_100,
    })
    mockSessionsById.done = summary('done', {
      parentId: 'parent',
      origin: 'user',
      title: 'Completed audit',
      status: 'ready',
      createdAt: 1_000,
      updatedAt: 1_500,
    })

    const html = renderBoard()

    expect(html).toContain('data-section="agents" data-open="true"')
    expect(html).not.toContain('kb-sec-history-btn')
    expect(html).toContain('class="kb-sec-more"')
    expect(html).toContain('section.moreEnded')
    expect(html).toContain('actions.stop')
    expect(html).toContain('<div data-testid="fold" data-open="false"><div class="kb-more-drawer">')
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
    // 已归档 PR 收纳在底部原地次级展开栏内，Header 不再出现 +1。
    expect(html).toContain('class="kb-sec-more"')
    expect(html).toContain('section.moreArchived')
    expect(html).toContain('· 1')
    expect(html).toContain('kb-more-drawer')
    expect(html).not.toContain('kb-sec-history-btn')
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
        stopCapability: 'ask_agent',
        outputReadable: false,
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
        stopCapability: 'ask_agent',
        outputReadable: false,
        schedule: { mode: 'cron', cron: '*/30 * * * *', daemon: true },
      },
      {
        id: 'proc-1',
        kind: 'shell',
        title: 'Dev server',
        command: 'pnpm dev',
        status: 'running',
        startedAt: 25_000,
        endedAt: null,
        summary: null,
        entryId: 't:proc-1',
        stopCapability: 'process_tree',
        outputReadable: false,
      },
      {
        id: 'dsh-1',
        kind: 'shell',
        title: 'DeepSeek build',
        command: 'cargo test',
        status: 'running',
        startedAt: 30_000,
        endedAt: null,
        summary: null,
        stopCapability: 'none',
        outputReadable: false,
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
    expect(html).toContain('actions.requestCancel')
    expect(html).toContain('actions.stop')
    expect(html).toContain('actions.cannotStop')
  })

  it('renders Bot workspace naming without mainWorkspace tag or collapsed internal path for bot_main sessions', () => {
    mockBotsById['bot-dev'] = { id: 'bot-dev', name: 'Dev' }
    mockSessionsById['bot-main-1'] = summary('bot-main-1', {
      origin: 'bot_main',
      projectPath: '/Users/dev/Library/Application Support/Kettu/bots/bot-dev/workspace',
      bot: { botId: 'bot-dev', botName: 'Dev', role: 'main' },
    })

    const html = renderBoard('bot-main-1')

    expect(html).toContain('bots:workbench.spaceNamed(name=Dev)')
    expect(html).toContain('<span class="kb-proj__scope">project.local</span>')
    expect(html).not.toContain('project.mainWorkspace')
    expect(html).not.toContain('kb-proj-row2')
    expect(html).toContain('project.local · project.botSpace')
    expect(html).toContain('/Users/dev/Library/Application Support/Kettu/bots/bot-dev/workspace')
  })

  it('falls back to project.isolatedWorkspace when bot_main has no resolved bot name', () => {
    mockSessionsById['bot-main-anon'] = summary('bot-main-anon', {
      origin: 'bot_main',
      projectPath: '/Users/dev/Library/Application Support/Kettu/bots/unknown/workspace',
      bot: null,
    })

    const html = renderBoard('bot-main-anon')

    expect(html).toContain('project.isolatedWorkspace')
    expect(html).not.toContain('project.mainWorkspace')
    expect(html).not.toContain('kb-proj-row2')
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

  it('never renders a floating rail for bot_main sessions', () => {
    mockSessionsById['bot-main-1'] = summary('bot-main-1', {
      origin: 'bot_main',
      projectPath: '/Users/dev/Library/Application Support/Kettu/bots/bot-dev/workspace',
      bot: { botId: 'bot-dev', botName: 'Dev', role: 'main' },
    })

    const html = renderToStaticMarkup(createElement(FloatingBoardRail, { sessionId: 'bot-main-1' }))

    expect(html).toBe('')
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

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeDomNode[] = []
  parentNode: FakeDomNode | null = null
  ownerDocument: FakeDocument | null
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  clientWidth = 0
  offsetWidth = 0
  scrollWidth = 0

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeType === 1 ? name.toUpperCase() : name
    this.tagName = nodeType === 1 ? name.toUpperCase() : undefined
    this.namespaceURI = nodeType === 1 ? 'http://www.w3.org/1999/xhtml' : undefined
    this.nodeValue = nodeType === 3 || nodeType === 8 ? '' : undefined
    this.ownerDocument = owner
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeDomNode, ref: FakeDomNode | null): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const index = ref ? this.childNodes.indexOf(ref) : -1
    if (index >= 0) this.childNodes.splice(index, 0, child)
    else this.childNodes.push(child)
    return child
  }

  removeChild(child: FakeDomNode): FakeDomNode {
    const index = this.childNodes.indexOf(child)
    if (index >= 0) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  getRootNode(): FakeDocument | FakeDomNode {
    return this.ownerDocument ?? this
  }

  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value !== '' && this.ownerDocument) {
      const text = this.ownerDocument.createTextNode(String(value))
      text.parentNode = this
      this.childNodes.push(text)
    }
  }
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  defaultView: FakeWindow
  activeElement: FakeDomNode | null
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  addEventListener(): void
  removeEventListener(): void
}

interface FakeWindow {
  document: FakeDocument
  navigator: { userAgent: string }
  HTMLElement: typeof FakeElementBase
  SVGElement: typeof FakeElementBase
  Element: typeof FakeElementBase
  Node: typeof FakeNodeBase
  Document: typeof FakeDocumentBase
  HTMLIFrameElement: typeof FakeElementBase
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
  addEventListener(): void
  removeEventListener(): void
}

function createFakeDom(): { window: FakeWindow; document: FakeDocument } {
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    defaultView: null as unknown as FakeWindow,
    activeElement: null,
    documentElement: null as unknown as FakeDomNode,
    head: null as unknown as FakeDomNode,
    body: null as unknown as FakeDomNode,
    createElement(tag: string) {
      return new FakeDomNode(tag, 1, doc)
    },
    createElementNS(ns: string, tag: string) {
      const node = new FakeDomNode(tag, 1, doc)
      node.namespaceURI = ns
      return node
    },
    createTextNode(text: string) {
      const node = new FakeDomNode('#text', 3, doc)
      node.nodeValue = String(text)
      return node
    },
    createComment(text: string) {
      const node = new FakeDomNode('#comment', 8, doc)
      node.nodeValue = String(text)
      return node
    },
    addEventListener() {},
    removeEventListener() {},
  }
  const html = new FakeDomNode('html', 1, doc)
  const head = new FakeDomNode('head', 1, doc)
  const body = new FakeDomNode('body', 1, doc)
  html.appendChild(head)
  html.appendChild(body)
  doc.documentElement = html
  doc.head = head
  doc.body = body
  doc.activeElement = body

  const win: FakeWindow = {
    document: doc,
    navigator: { userAgent: 'vitest' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win
  return { window: win, document: doc }
}

function findFirst(root: FakeDomNode, match: (node: FakeDomNode) => boolean): FakeDomNode | null {
  if (match(root)) return root
  for (const child of root.childNodes) {
    const found = findFirst(child, match)
    if (found) return found
  }
  return null
}

function BoardHost({ sessionId }: { sessionId: string; rev: number }) {
  return createElement(BoardPane, { sessionId })
}

describe('BoardPane useDrawerAutoPeek (#3500)', () => {
  const prevGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    HTMLElement: globalThis.HTMLElement,
    SVGElement: globalThis.SVGElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Document: globalThis.Document,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  }
  let fakeDoc: FakeDocument
  let container: FakeDomNode
  let root: Root | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    const dom = createFakeDom()
    fakeDoc = dom.document
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      HTMLElement: dom.window.HTMLElement,
      SVGElement: dom.window.SVGElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      Document: dom.window.Document,
      HTMLIFrameElement: dom.window.HTMLIFrameElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    container = fakeDoc.createElement('div')
    fakeDoc.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount()
      })
      root = null
    }
    vi.useRealTimers()
    Object.assign(globalThis, prevGlobals)
  })

  function readStatusDrawerState(): {
    sectionOpen: string | null
    buttonExpanded: string | null
    foldOpen: string | null
  } {
    const section = findFirst(container, (node) => node.getAttribute('data-section') === 'status')
    if (!section) return { sectionOpen: null, buttonExpanded: null, foldOpen: null }
    const button = findFirst(section, (node) => node.getAttribute('class') === 'kb-sec-more')
    const fold = findFirst(section, (node) => node.getAttribute('data-testid') === 'fold')
    return {
      sectionOpen: section.getAttribute('data-open'),
      buttonExpanded: button?.getAttribute('aria-expanded') ?? null,
      foldOpen: fold?.getAttribute('data-open') ?? null,
    }
  }

  it('never auto-peeks or flickers open when Status section is collapsed and a message updates the session', () => {
    const pr1 = makePr(3501, { updatedAt: 2_000 })
    const pr2 = makePr(3502, { state: 'merged', mergedAt: 1_500, updatedAt: 1_500 })
    mockPullRequests = { [pr1.url]: pr1, [pr2.url]: pr2 }
    mockOutputs = { artifacts: [], references: [pr1.url, pr2.url], reply: null, turnMs: null }
    mockSectionOpen = { ...mockSectionOpen, status: false }

    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 1 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'false',
      buttonExpanded: 'false',
      foldOpen: 'false',
    })

    // Simulate sending a message (updatedAt changes) and a PR transitioning into the folded drawer.
    mockSessionsById = { parent: summary('parent', { title: 'Parent session', updatedAt: 250 }) }
    mockPullRequests = {
      [pr1.url]: makePr(3501, { state: 'merged', mergedAt: 3_000, updatedAt: 3_000 }),
      [pr2.url]: pr2,
    }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 2 }))
    })
    // 全部 PR 归档后退化为单层历史折叠，不再存在多余的底部次级栏。
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'false',
      buttonExpanded: null,
      foldOpen: null,
    })

    // Expanding the section later must not trigger a deferred auto-peek for changes during collapse.
    mockSectionOpen = { ...mockSectionOpen, status: true }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 3 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'false',
      buttonExpanded: null,
      foldOpen: null,
    })

    act(() => {
      vi.advanceTimersByTime(6_000)
    })
    expect(readStatusDrawerState().sectionOpen).toBe('false')
  })

  it('never auto-peeks when the user has manually collapsed the Status history drawer', () => {
    const pr1 = makePr(3511, { updatedAt: 2_000 })
    const pr2 = makePr(3512, { state: 'merged', mergedAt: 1_500, updatedAt: 1_500 })
    mockPullRequests = { [pr1.url]: pr1, [pr2.url]: pr2 }
    mockOutputs = { artifacts: [], references: [pr1.url, pr2.url], reply: null, turnMs: null }
    mockHistoryOpen = { parent: { status: false } }

    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 1 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'true',
      buttonExpanded: 'false',
      foldOpen: 'false',
    })

    // 所有 PR 归档且用户显式关闭历史区时，退化为单层折叠并保持收起。
    mockSessionsById = { parent: summary('parent', { title: 'Parent session', updatedAt: 300 }) }
    mockPullRequests = {
      [pr1.url]: makePr(3511, { state: 'merged', mergedAt: 3_000, updatedAt: 3_000 }),
      [pr2.url]: pr2,
    }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 2 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'false',
      buttonExpanded: null,
      foldOpen: null,
    })
  })

  it('ignores outputs === null loading transitions so initial load or transient cache clear never triggers auto-peek', () => {
    const overflowPr = makePr(3520, { updatedAt: 1_000 })
    const topPrs = Array.from({ length: 8 }, (_, idx) =>
      makePr(3521 + idx, { updatedAt: 2_000 + idx }),
    )
    mockPullRequests = Object.fromEntries([overflowPr, ...topPrs].map((pr) => [pr.url, pr]))
    mockSessionsById = {
      parent: summary('parent', {
        title: 'Parent session',
        pr: { url: overflowPr.url, number: overflowPr.number, state: 'open' },
      }),
    }
    // Initial render while outputs is still loading: overflowPr temporarily sits in visible.
    mockOutputs = null
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 1 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'true',
      buttonExpanded: null,
      foldOpen: null,
    })

    // Outputs arrive with 8 higher-priority PRs pushing overflowPr into folded: must NOT auto-peek.
    mockOutputs = {
      artifacts: [],
      references: topPrs.map((pr) => pr.url),
      reply: null,
      turnMs: null,
    }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 2 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'true',
      buttonExpanded: 'false',
      foldOpen: 'false',
    })

    // Even if outputs transiently drops to null (e.g. cache clear) and returns, must NOT auto-peek.
    mockOutputs = null
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 3 }))
    })
    mockOutputs = {
      artifacts: [],
      references: topPrs.map((pr) => pr.url),
      reply: null,
      turnMs: null,
    }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 4 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'true',
      buttonExpanded: 'false',
      foldOpen: 'false',
    })
  })

  it('still auto-peeks for 5s when Status is expanded and a real item moves to folded, and cancels cleanly if collapsed', () => {
    const pr1 = makePr(3531, { updatedAt: 2_000 })
    const pr2 = makePr(3532, { updatedAt: 2_100 })
    const prMerged = makePr(3533, { state: 'merged', mergedAt: 1_000, updatedAt: 1_000 })
    mockPullRequests = { [pr1.url]: pr1, [pr2.url]: pr2, [prMerged.url]: prMerged }
    mockOutputs = {
      artifacts: [],
      references: [pr1.url, pr2.url, prMerged.url],
      reply: null,
      turnMs: null,
    }

    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 1 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'true',
      buttonExpanded: 'false',
      foldOpen: 'false',
    })

    // Genuine transition: pr1 merges and moves from visible -> folded while section is open.
    mockPullRequests = {
      [pr1.url]: makePr(3531, { state: 'merged', mergedAt: 3_000, updatedAt: 3_000 }),
      [pr2.url]: pr2,
      [prMerged.url]: prMerged,
    }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 2 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'true',
      buttonExpanded: 'true',
      foldOpen: 'true',
    })

    // Closes automatically after DRAWER_AUTO_PEEK_MS (5s).
    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'true',
      buttonExpanded: 'false',
      foldOpen: 'false',
    })

    // 最后一个活跃 PR 归档转为单层历史，单层分区自动窥视展开；随后外部收起分区必须取消窥视。
    mockPullRequests = {
      [pr1.url]: makePr(3531, { state: 'merged', mergedAt: 3_000, updatedAt: 3_000 }),
      [pr2.url]: makePr(3532, { state: 'merged', mergedAt: 4_000, updatedAt: 4_000 }),
      [prMerged.url]: prMerged,
    }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 3 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'true',
      buttonExpanded: null,
      foldOpen: null,
    })

    mockSectionOpen = { ...mockSectionOpen, status: false }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 4 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'false',
      buttonExpanded: null,
      foldOpen: null,
    })

    mockSectionOpen = { ...mockSectionOpen, status: true }
    act(() => {
      root!.render(createElement(BoardHost, { sessionId: 'parent', rev: 5 }))
    })
    expect(readStatusDrawerState()).toEqual({
      sectionOpen: 'false',
      buttonExpanded: null,
      foldOpen: null,
    })
  })

  it('renders Terminals Logs header action and surfaces plain session shell commands as single-layer history', () => {
    const base = threadWithArtifact('parent', 'unused', 'Unused')
    mockReplicas.parent = {
      state: {
        ...base,
        order: ['t:cmd-1'],
        byId: {
          't:cmd-1': {
            kind: 'tool',
            id: 't:cmd-1',
            title: 'Run run_command',
            toolKind: 'execute',
            status: 'completed',
            rawInput: 'git status -sb',
            description: 'Check git status',
            content: [{ type: 'markdown', markdown: '```\n## dev\n```' }],
            locations: [],
            permission: null,
            permissionResult: null,
          },
        },
      },
    }

    const html = renderToStaticMarkup(createElement(BoardPane, { sessionId: 'parent' }))
    expect(html).toContain('data-section="terminals"')
    expect(html).toContain('kb-sec-header-action')
    expect(html).toContain('actions.logs')
    expect(html).toContain('Check git status')
  })
})
