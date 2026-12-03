// UI tests for the Bot Work pane, BotTargetAccessEntry, and authorized target filtering.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotHostTarget, type BotView } from '@shared/bots'
import type { BotTargetAccessEntry as BotTargetAccessThreadEntry } from '@shared/thread'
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

const mockBotsState = {
  byId: {} as Record<string, BotView>,
  homes: {} as Record<string, string | null>,
  requestsById: {},
  channels: [],
  targets: [] as BotHostTarget[],
  avatars: {},
  loaded: true,
  error: null,
  refreshTargets: vi.fn(async () => []),
  checkFolder: vi.fn(),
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

const mockThreadEntries: Record<string, BotTargetAccessThreadEntry> = {}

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
  Trans: ({ values }: { values?: Record<string, unknown> }) =>
    `${String(values?.agent ?? '')} ${String(values?.action ?? '')}`,
}))

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(async () => []),
  hostAt: vi.fn(async () => []),
  attachmentHost: () => null,
  artifactHost: () => null,
  learnAttachmentHost: () => {},
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: Object.assign(
    (selector: (s: typeof mockBotsState) => unknown) => selector(mockBotsState),
    { getState: () => mockBotsState },
  ),
  sortedBots: () => [],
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
  useViewStore: (selector: (s: { sidebarCollapsed: boolean; main: { kind: string } }) => unknown) =>
    selector({ sidebarCollapsed: false, main: { kind: 'bot' } }),
  shownSidePane: () => null,
  toggleSidebar: vi.fn(),
  openBot: vi.fn(),
  openBotEditor: vi.fn(),
  openMarketplace: vi.fn(),
  openNewSession: vi.fn(),
  openRoutine: vi.fn(),
  openSession: vi.fn(),
  openArtifact: vi.fn(),
  openArtifactTab: vi.fn(),
  botOfPanel: (panel: string) => (panel.startsWith('bot:') ? panel.slice(4) : null),
}))

vi.mock('@renderer/features/marketplace/plugin-hooks', () => ({
  openPlugin: vi.fn(),
}))

vi.mock('@renderer/features/session/session-view', () => ({
  SessionView: () => null,
}))

vi.mock('@renderer/features/session/use-thread', () => ({
  useEntry: (_sessionId: string, entryId: string) => mockThreadEntries[entryId] ?? null,
  useEntryAnimation: () => '',
}))

vi.mock('@renderer/features/session/entries/use-answering', () => ({
  useAnswering: () => ({
    answering: null,
    error: null,
    away: false,
    send: vi.fn(async () => true),
  }),
}))

import { BotWorkPane } from './bot-work-panel'
import { BotTargetAccessEntry } from '../session/entries/bot-target-access-entry'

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
  projects: [
    { path: '/srv/api', name: 'api' },
    { path: '/srv/secret', name: 'secret' },
  ],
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
    grants: [],
    authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    unassignedTargetPolicy: 'ask',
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

function workPane(bot: BotView) {
  mockBotsState.byId = { ...mockBotsState.byId, [bot.id]: bot }
  return createElement(BotWorkPane, { panel: `bot:${bot.id}` })
}

describe('Bot explicit computer+project isolation UI surfaces', () => {
  beforeEach(() => {
    mockBotsState.byId = {}
    mockBotsState.targets = [LOCAL_HOST, REMOTE_HOST]
    for (const key of Object.keys(mockThreadEntries)) delete mockThreadEntries[key]
  })

  it('shows main-conversation active state instead of idle empty copy when the Work pane has no dispatched requests while running (#3272)', () => {
    const runningSingle = makeBotView({
      id: 'bot-run-1',
      name: 'Research Bot',
      status: 'running',
    })
    const singleHtml = renderToStaticMarkup(workPane(runningSingle))
    expect(singleHtml).toContain(enBots.work.mainWorkingTitle)
    expect(singleHtml).toContain('Research Bot is handling this in the main conversation.')
    expect(singleHtml).toContain('kp-spin')
    expect(singleHtml).not.toContain(enBots.work.emptyTitle)
    expect(singleHtml).not.toContain('Ask Research Bot in chat')

    const runningMulti = makeBotView({
      id: 'bot-run-2',
      name: 'Research Bot',
      status: 'running',
      authorizedHosts: [
        { hostId: null, projectMode: 'all_projects', projects: [] },
        {
          hostId: 'host-linux',
          projectMode: 'selected_projects',
          projects: [{ path: '/srv/api', name: 'api' }],
        },
      ],
    })
    const multiHtml = renderToStaticMarkup(workPane(runningMulti))
    expect(multiHtml).toContain(enBots.work.mainWorkingTitle)
    expect(multiHtml).toContain('kp-spin')
    expect(multiHtml).not.toContain(enBots.work.emptyTitle)

    const idleSingle = makeBotView({ id: 'bot-idle-1', name: 'Research Bot', status: 'idle' })
    const idleHtml = renderToStaticMarkup(workPane(idleSingle))
    expect(idleHtml).toContain(enBots.work.emptyTitle)
    expect(idleHtml).not.toContain(enBots.work.mainWorkingTitle)
  })

  it('renders BotTargetAccessEntry pending card with what it asks for and compact settled audit rows', () => {
    const pendingUnassigned: BotTargetAccessThreadEntry = {
      kind: 'bot_target_access',
      id: 'e-target-1',
      botId: 'bot-1',
      botName: 'Dev Lead',
      botHandle: 'dev',
      hostId: 'host-linux',
      hostName: 'Linux Build Box',
      platform: 'linux',
      online: true,
      alreadyAuthorizedHost: false,
      requestedProjectPath: null,
      requestedProjectName: null,
      availableProjects: [
        { path: '/srv/api', name: 'api' },
        { path: '/srv/secret', name: 'secret' },
      ],
      existingProjects: [],
      reason: 'Need to inspect build failure on Linux Build Box',
      expiresAt: Date.now() + 60_000,
      outcome: null,
      after: null,
    }
    mockThreadEntries[pendingUnassigned.id] = pendingUnassigned

    const pendingHtml = renderToStaticMarkup(
      createElement(BotTargetAccessEntry, { sessionId: 's1', entryId: pendingUnassigned.id }),
    )
    expect(pendingHtml).toContain(enBots.targetAccess.wantsComputer)
    expect(pendingHtml).toContain('Linux Build Box')
    expect(pendingHtml).toContain('Need to inspect build failure on Linux Build Box')
    expect(pendingHtml).toContain(enBots.grants.wholeComputer)
    expect(pendingHtml).toContain('api')
    expect(pendingHtml).toContain('secret')
    expect(pendingHtml).toContain(enBots.targetAccess.decline)
    expect(pendingHtml).toContain(enBots.targetAccess.allowOnce)
    expect(pendingHtml).toContain(enBots.targetAccess.allowPermanent)

    // A named project is what the card asks for, with no list to pick from.
    const pendingPreselected: BotTargetAccessThreadEntry = {
      ...pendingUnassigned,
      id: 'e-target-2',
      alreadyAuthorizedHost: true,
      requestedProjectPath: '/srv/secret',
      requestedProjectName: 'secret',
      existingProjects: ['/srv/api'],
    }
    mockThreadEntries[pendingPreselected.id] = pendingPreselected
    const preHtml = renderToStaticMarkup(
      createElement(BotTargetAccessEntry, { sessionId: 's1', entryId: pendingPreselected.id }),
    )
    expect(preHtml).toContain(enBots.targetAccess.wantsProject)
    expect(preHtml).toContain('Linux Build Box › secret')
    expect(preHtml).not.toContain(enBots.grants.wholeComputer)

    // Settled permanent / once / decline audit rows.
    const settledPermanent: BotTargetAccessThreadEntry = {
      ...pendingUnassigned,
      id: 'e-target-3',
      outcome: {
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['/srv/api'],
      },
    }
    mockThreadEntries[settledPermanent.id] = settledPermanent
    expect(
      renderToStaticMarkup(
        createElement(BotTargetAccessEntry, { sessionId: 's1', entryId: settledPermanent.id }),
      ),
    ).toContain('Permanently authorized 1 project(s) on Linux Build Box')

    const settledOnce: BotTargetAccessThreadEntry = {
      ...pendingUnassigned,
      id: 'e-target-4',
      outcome: {
        decision: 'allow_once',
        projectMode: 'all_projects',
        projectPaths: [],
      },
    }
    mockThreadEntries[settledOnce.id] = settledOnce
    expect(
      renderToStaticMarkup(
        createElement(BotTargetAccessEntry, { sessionId: 's1', entryId: settledOnce.id }),
      ),
    ).toContain('Allowed once on Linux Build Box (all projects)')

    const settledDeclined: BotTargetAccessThreadEntry = {
      ...pendingUnassigned,
      id: 'e-target-5',
      outcome: { decision: 'decline' },
    }
    mockThreadEntries[settledDeclined.id] = settledDeclined
    expect(
      renderToStaticMarkup(
        createElement(BotTargetAccessEntry, { sessionId: 's1', entryId: settledDeclined.id }),
      ),
    ).toContain('Declined access to Linux Build Box')
  })
})
