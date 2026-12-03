// Regression tests for #3394: opening the Bot main conversation history menu
// must render DropdownMenuLabel inside DropdownMenuGroup without Base UI error #31.

import { Fragment, createElement, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotHostTarget, type BotView } from '@shared/bots'
import enBots from '@shared/locales/en/bots.json'

function lookup(
  catalog: Record<string, unknown>,
  key: string,
  vars?: Record<string, unknown>,
): string {
  const cleanKey = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
  const value = cleanKey.split('.').reduce<unknown>((current, part) => {
    if (current && typeof current === 'object' && part in (current as Record<string, unknown>)) {
      return (current as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  let text = typeof value === 'string' ? value : cleanKey
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{{${k}}}`, String(v))
    }
  }
  return text
}

let forceMenusOpen = false

vi.mock('@base-ui/react/menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@base-ui/react/menu')>()
  return {
    ...actual,
    Menu: {
      ...actual.Menu,
      // Keep real Base UI Menu.Root, Menu.Trigger, Menu.Group, Menu.GroupLabel, Menu.Item,
      // Menu.RadioGroup, Menu.RadioItem, and Menu.Separator; only render the floating portal
      // shell inline under Node SSR when forceMenusOpen is enabled.
      Root: ({ open, ...props }: ComponentProps<typeof actual.Menu.Root>) =>
        createElement(actual.Menu.Root, {
          ...props,
          open: forceMenusOpen ? true : open,
        }),
      Portal: ({ children }: { children?: ReactNode }) =>
        forceMenusOpen ? createElement(Fragment, null, children) : null,
      Positioner: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
      Popup: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) =>
        createElement('div', props, children),
    },
  }
})

const mockBotsState = {
  byId: {} as Record<string, BotView>,
  requestsById: {},
  channels: [],
  targets: [] as BotHostTarget[],
  avatars: {},
  loaded: true,
  error: null,
  refreshTargets: vi.fn(async () => []),
  refreshChannels: vi.fn(async () => []),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  uploadAvatar: vi.fn(),
  setPaused: vi.fn(),
  resetMain: vi.fn(),
  sendMain: vi.fn(),
  dispatch: vi.fn(),
  retryPending: vi.fn(),
  cancelRequest: vi.fn(),
  archiveDone: vi.fn(),
  detachSession: vi.fn(),
}

interface MockSessionSummary {
  id: string
  title: string
  status: string
  updatedAt: number
  archivedAt?: number
}

const mockSessionsState = {
  byId: {} as Record<string, MockSessionSummary>,
}
let mockArchivedMainThreads: MockSessionSummary[] = []

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  webMode: null,
  webVersion: null,
  windowFrame: 'mac',
  hasBand: false,
  menuCollisionPadding: { top: 40, right: 5, bottom: 5, left: 5 },
  hostPlatform: () => 'darwin',
  modLabel: 'Cmd',
  shortcutKeys: (s: string) => s.split('+'),
  formatShortcut: (s: string) => s,
  isMod: () => false,
  fileManagerName: () => 'Finder',
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      lookup(enBots as unknown as Record<string, unknown>, key, vars),
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/lib/host', () => ({
  artifactHost: () => null,
  host: vi.fn(async () => []),
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: (selector: (s: typeof mockBotsState) => unknown) => selector(mockBotsState),
  requestsOfBot: () => [],
  isBotBoundToChannel: () => false,
  countBotHistoricalSessions: () => 0,
}))

vi.mock('@renderer/stores/agents', () => ({
  useAgentsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
  agentsOn: () => ({ byId: {} }),
  agentName: (id: string) => id,
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: (selector: (s: typeof mockSessionsState) => unknown) =>
    selector(mockSessionsState),
  archivedBotMainSessions: () => mockArchivedMainThreads,
  sessionTitle: (session: MockSessionSummary) => session.title,
}))

vi.mock('@renderer/stores/view', () => ({
  useViewStore: (selector: (s: { sidebarCollapsed: boolean }) => unknown) =>
    selector({ sidebarCollapsed: false }),
  toggleSidebar: vi.fn(),
  openBot: vi.fn(),
  openBotEditor: vi.fn(),
  openMarketplace: vi.fn(),
  openNewSession: vi.fn(),
  openRoutine: vi.fn(),
  openSession: vi.fn(),
  openBotManage: vi.fn(),
  closeBotManage: vi.fn(),
  botPanel: (botId: string) => `bot:${botId}`,
  addSideTab: vi.fn(),
  toggleSidePane: vi.fn(),
}))

vi.mock('@renderer/features/shell/header-tools', () => ({
  SidePanelButton: () => null,
}))

vi.mock('./agent-model-picker', () => ({
  AgentModelPicker: () => null,
}))

vi.mock('@renderer/features/shell/side-panel-area', () => ({
  SidePanelArea: ({ children }: { children: unknown }) => children,
}))

vi.mock('@renderer/features/marketplace/plugin-hooks', () => ({
  openPlugin: vi.fn(),
}))

vi.mock('@renderer/features/session/session-view', () => ({
  SessionView: () => null,
}))

import { BotTopBar } from './bot-workbench'

const LOCAL_HOST: BotHostTarget = {
  hostId: null,
  name: 'MacBook Pro',
  platform: 'darwin',
  online: true,
  self: true,
  projects: [{ path: '/Users/dev/app', name: 'app' }],
  agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
  load: { cpuPct: null, memPct: null, workingSessions: 0 },
}

function makeBotView(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-history-1',
    name: 'Release Coordinator',
    handle: 'release',
    description: 'Tracks releases',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'edit', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: 'sess-main-current',
    createdAt: 1,
    updatedAt: 1,
    roleMarkdown: '',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

function topBar(bot: BotView) {
  return createElement(BotTopBar, {
    bot,
    hostName: 'MacBook Pro',
    panel: bot.mainSessionId ?? `bot:${bot.id}`,
    projectPath: null,
    viewing: null,
    onView: () => {},
  })
}

describe('BotWorkbench main conversation history menu (#3394)', () => {
  beforeEach(() => {
    forceMenusOpen = false
    const bot = makeBotView()
    mockBotsState.byId = { [bot.id]: bot }
    mockBotsState.targets = [LOCAL_HOST]
    mockSessionsState.byId = {
      'sess-main-current': {
        id: 'sess-main-current',
        title: 'Current sprint thread',
        status: 'idle',
        updatedAt: Date.now() - 60_000,
      },
    }
    mockArchivedMainThreads = [
      {
        id: 'sess-main-archived-1',
        title: 'Previous release triage',
        status: 'idle',
        updatedAt: Date.now() - 3_600_000,
        archivedAt: Date.now() - 1_800_000,
      },
      {
        id: 'sess-main-archived-2',
        title: 'Older incident handoff',
        status: 'idle',
        updatedAt: Date.now() - 7_200_000,
        archivedAt: Date.now() - 5_400_000,
      },
    ]
  })

  it('opens the history menu with real Base UI Menu.GroupLabel without throwing MenuGroupContext missing (Base UI error #31)', () => {
    forceMenusOpen = true
    const html = renderToStaticMarkup(topBar(makeBotView()))

    const groupIdx = html.indexOf('data-slot="dropdown-menu-group"')
    const labelIdx = html.indexOf('data-slot="dropdown-menu-label"')
    expect(groupIdx).toBeGreaterThan(-1)
    expect(labelIdx).toBeGreaterThan(groupIdx)
    expect(html).toContain('role="group"')
    expect(html).toContain(enBots.workbench.mainHistory)
    expect(html).toContain(enBots.workbench.currentMainThread)
    expect(html).toContain('Current sprint thread')
    expect(html).toContain('Previous release triage')
    expect(html).toContain('Older incident handoff')
  })

  it('opens the history menu cleanly after resetting main conversation (empty current main thread)', () => {
    const bot = makeBotView({ mainSessionId: null })
    mockBotsState.byId = { [bot.id]: bot }
    forceMenusOpen = true

    const html = renderToStaticMarkup(topBar(bot))
    expect(html).toContain('data-slot="dropdown-menu-group"')
    expect(html).toContain('data-slot="dropdown-menu-label"')
    expect(html).toContain(enBots.workbench.newMainThreadState)
    expect(html).toContain('Previous release triage')
  })

  it('renders cleanly when closed and hides the history trigger when no archived main threads exist', () => {
    forceMenusOpen = false
    const withHistoryHtml = renderToStaticMarkup(topBar(makeBotView()))
    expect(withHistoryHtml).toContain(`aria-label="${enBots.workbench.mainHistory}"`)

    mockArchivedMainThreads = []
    forceMenusOpen = true
    const withoutHistoryHtml = renderToStaticMarkup(topBar(makeBotView()))
    expect(withoutHistoryHtml).not.toContain(`aria-label="${enBots.workbench.mainHistory}"`)
    expect(withoutHistoryHtml).toContain(`aria-label="${enBots.page.settings}"`)
  })

  it('hides New topic on a fresh Bot without a main conversation and separates top-bar actions cleanly', () => {
    mockArchivedMainThreads = []
    const freshHtml = renderToStaticMarkup(topBar(makeBotView({ mainSessionId: null })))
    expect(freshHtml).toContain('class="app-region-no-drag flex items-center kbw-bar-actions"')
    expect(freshHtml).not.toContain('kp-bar-tools')
    expect(freshHtml).not.toContain(enBots.resetMain)
    expect(freshHtml).toContain(`aria-label="${enBots.page.settings}"`)

    const activeHtml = renderToStaticMarkup(topBar(makeBotView()))
    expect(activeHtml).toContain(enBots.resetMain)
    expect(activeHtml).toContain(`aria-label="${enBots.page.settings}"`)
  })
})
