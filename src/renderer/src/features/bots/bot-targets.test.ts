// UI tests for Bot targetMode editor controls and authorized target filtering in Bot workbench surfaces.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotHostTarget, type BotView } from '@shared/bots'
import enBots from '@shared/locales/en/bots.json'

function lookup(
  catalog: Record<string, unknown>,
  key: string,
  vars?: Record<string, unknown>,
): string {
  const value = key.split('.').reduce<unknown>((current, part) => {
    if (current && typeof current === 'object' && part in (current as Record<string, unknown>)) {
      return (current as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  let text = typeof value === 'string' ? value : key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{{${k}}}`, String(v))
    }
  }
  return text
}

const mockBotsState = {
  byId: {} as Record<string, BotView>,
  requestsById: {},
  channels: [],
  targets: [] as BotHostTarget[],
  avatars: {},
  loaded: true,
  error: null,
  refreshTargets: vi.fn(async () => []),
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
  modLabel: '⌘',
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
  useSessionsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
  archivedBotMainSessions: () => [],
  sessionTitle: () => 'Main thread',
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
}))

vi.mock('@renderer/features/marketplace/plugin-hooks', () => ({
  openPlugin: vi.fn(),
}))

vi.mock('@renderer/features/session/session-view', () => ({
  SessionView: () => null,
}))

import BotEditorPage from './bot-editor'
import { BotWorkPanel } from './bot-work-panel'
import BotWorkbench from './bot-workbench'

const LOCAL_HOST: BotHostTarget = {
  hostId: null,
  name: 'MacBook Pro',
  platform: 'darwin',
  online: true,
  self: true,
  projects: [
    { path: '/Users/dev/app', name: 'app' },
    { path: '/Users/dev/web', name: 'web' },
  ],
  agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
  load: { cpuPct: null, memPct: null, workingSessions: 0 },
}

const REMOTE_HOST: BotHostTarget = {
  hostId: 'host-linux',
  name: 'Linux Build Box',
  platform: 'linux',
  online: true,
  self: false,
  projects: [{ path: '/srv/api', name: 'api' }],
  agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
  load: { cpuPct: null, memPct: null, workingSessions: 1 },
}

function makeBotView(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-aabbcc112233',
    name: 'Engineering Lead',
    handle: 'lead',
    description: 'Coordinates builds',
    avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    targetMode: 'local',
    targets: [],
    scope: { level: 'edit', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
    roleMarkdown: '',
    status: 'idle',
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

describe('Bot targets UI surfaces (#3112)', () => {
  beforeEach(() => {
    mockBotsState.byId = {}
    mockBotsState.targets = [LOCAL_HOST, REMOTE_HOST]
  })

  it('defaults BotEditorPage to targetMode=local and shows risk warning in all mode and Select all / Clear in selected mode', () => {
    // New Bot defaults to 'local'
    const newHtml = renderToStaticMarkup(createElement(BotEditorPage, { botId: null }))
    expect(newHtml).toContain(enBots.editor.targetMode.local)
    expect(newHtml).toContain(enBots.editor.targetMode.selected)
    expect(newHtml).toContain(enBots.editor.targetMode.all)
    expect(newHtml).toContain('Authorized on this computer (2 registered project(s)).')
    expect(newHtml).not.toContain(enBots.editor.targetModeAllWarning)

    // Existing Bot with targetMode='all' displays caution alert
    const allBot = makeBotView({ id: 'bot-all0001', targetMode: 'all' })
    mockBotsState.byId = { [allBot.id]: allBot }
    const allHtml = renderToStaticMarkup(createElement(BotEditorPage, { botId: allBot.id }))
    expect(allHtml).toContain(enBots.editor.targetModeAllWarning)

    // Existing Bot with targetMode='selected' shows host matrix with Select all / Clear toggle per host
    const selectedBot = makeBotView({
      id: 'bot-sel0001',
      targetMode: 'selected',
      targets: [{ hostId: 'host-linux', projectPath: '/srv/api', projectName: 'api' }],
    })
    mockBotsState.byId = { [selectedBot.id]: selectedBot }
    const selHtml = renderToStaticMarkup(createElement(BotEditorPage, { botId: selectedBot.id }))
    expect(selHtml).toContain('MacBook Pro')
    expect(selHtml).toContain('Linux Build Box')
    // Local host has 0/2 selected -> Select all; remote host has 1/1 selected -> Clear
    expect(selHtml).toContain(enBots.editor.selectAll)
    expect(selHtml).toContain(enBots.editor.clearAll)
  })

  it('filters BotWorkbench online counts and BotWorkPanel computer cards strictly to authorized targets', () => {
    const localBot = makeBotView({ id: 'bot-local001', targetMode: 'local' })
    mockBotsState.byId = { [localBot.id]: localBot }
    const workbenchHtml = renderToStaticMarkup(createElement(BotWorkbench, { botId: localBot.id }))
    // Only 1 authorized computer (this computer), not 2/2
    expect(workbenchHtml).toContain('1/1 computers online')
    expect(workbenchHtml).not.toContain('2/2 computers online')
    expect(workbenchHtml).toContain('MacBook Pro')
    expect(workbenchHtml).not.toContain('Linux Build Box')

    const emptySelectedBot = makeBotView({ targetMode: 'selected', targets: [] })
    const emptyHtml = renderToStaticMarkup(
      createElement(BotWorkPanel, {
        bot: emptySelectedBot,
        targets: [LOCAL_HOST, REMOTE_HOST],
        tab: 'work',
      }),
    )
    expect(emptyHtml).not.toContain('MacBook Pro')
    expect(emptyHtml).not.toContain('Linux Build Box')
    expect(emptyHtml).toContain(enBots.work.noAuthorizedTargets)
  })

  it('renders native Kettu BotEditorPage layout without raw <select>, with live preview rail and edit danger zone', () => {
    const newHtml = renderToStaticMarkup(createElement(BotEditorPage, { botId: null }))
    expect(newHtml).not.toContain('<select')
    expect(newHtml).toContain('kbe-bar')
    expect(newHtml).toContain('kbe-rail')
    expect(newHtml).toContain(enBots.editor.previewTitle)
    expect(newHtml).toContain(enBots.avatar.shortPresets.architect)
    expect(newHtml).not.toContain(enBots.editor.dangerTitle)

    const existingBot = makeBotView({ id: 'bot-edit001', name: 'PR Reviewer', handle: 'reviewer' })
    mockBotsState.byId = { [existingBot.id]: existingBot }
    const editHtml = renderToStaticMarkup(createElement(BotEditorPage, { botId: existingBot.id }))
    expect(editHtml).toContain(enBots.editor.dangerTitle)
    expect(editHtml).toContain(enBots.saveChanges)
    expect(editHtml).not.toContain(enBots.editor.examplesTitle)
  })
})
