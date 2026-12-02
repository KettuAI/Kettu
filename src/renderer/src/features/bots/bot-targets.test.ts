// UI tests for Bot explicit computer+project editor controls, BotProjectsChip,
// BotTargetAccessEntry, and authorized target filtering in Bot workbench surfaces.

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

import BotEditorPage from './bot-editor'
import { BotProjectsChip } from './bot-projects-chip'
import { BotWorkPanel } from './bot-work-panel'
import BotWorkbench from './bot-workbench'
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

describe('Bot explicit computer+project isolation UI surfaces', () => {
  beforeEach(() => {
    mockBotsState.byId = {}
    mockBotsState.targets = [LOCAL_HOST, REMOTE_HOST]
    for (const key of Object.keys(mockThreadEntries)) delete mockThreadEntries[key]
  })

  it('defaults BotEditorPage to explicit local computer allowlist with per-host controls, Add paired computer bar, and unauthorized policy toggle (no global all-paired option)', () => {
    const newHtml = renderToStaticMarkup(createElement(BotEditorPage, { botId: null }))
    expect(newHtml).toContain('MacBook Pro')
    expect(newHtml).toContain(enBots.editor.hostModeSelected)
    expect(newHtml).toContain(enBots.editor.hostModeAll)
    expect(newHtml).toContain(enBots.editor.addComputerTitle)
    expect(newHtml).toContain('Linux Build Box')
    expect(newHtml).toContain(enBots.editor.unassignedPolicy.ask)
    expect(newHtml).toContain(enBots.editor.unassignedPolicy.deny)
    // Global 'All paired' mode toggle and warning are removed.
    expect(newHtml).not.toContain(enBots.editor.targetMode.all)
    expect(newHtml).not.toContain(enBots.editor.targetModeAllWarning)

    // Existing Bot with selected_projects on remote host displays project checkboxes and Select all / Clear.
    const selectedBot = makeBotView({
      id: 'bot-sel0001',
      authorizedHosts: [
        {
          hostId: 'host-linux',
          hostName: 'Linux Build Box',
          projectMode: 'selected_projects',
          projects: [{ path: '/srv/api', name: 'api' }],
        },
      ],
      targetMode: 'selected',
      targets: [{ hostId: 'host-linux', projectPath: '/srv/api', projectName: 'api' }],
    })
    mockBotsState.byId = { [selectedBot.id]: selectedBot }
    const selHtml = renderToStaticMarkup(createElement(BotEditorPage, { botId: selectedBot.id }))
    expect(selHtml).toContain('Linux Build Box')
    expect(selHtml).toContain('api')
    expect(selHtml).toContain('secret')
    expect(selHtml).toContain(enBots.editor.selectAll)
    // MacBook Pro is not authorized yet so it appears in the Add paired computer bar.
    expect(selHtml).toContain(enBots.editor.addComputerTitle)
    expect(selHtml).toContain('MacBook Pro')
  })

  it('renders BotProjectsChip with explicit computer+project count pill and warning empty state without global any-project toggle', () => {
    const localBot = makeBotView({ id: 'bot-chip1' })
    const chipHtml = renderToStaticMarkup(createElement(BotProjectsChip, { bot: localBot }))
    expect(chipHtml).toContain('1 computer · 2 projects')
    expect(chipHtml).not.toContain(enBots.projectsChip.any)

    const emptyBot = makeBotView({
      id: 'bot-chip0',
      authorizedHosts: [],
      targetMode: 'selected',
      targets: [],
    })
    const emptyChipHtml = renderToStaticMarkup(createElement(BotProjectsChip, { bot: emptyBot }))
    expect(emptyChipHtml).toContain(enBots.projectsChip.empty)
  })

  it('filters BotWorkbench online counts and BotWorkPanel computer cards strictly to authorized targets with host scope badges', () => {
    const localBot = makeBotView({ id: 'bot-local001' })
    mockBotsState.byId = { [localBot.id]: localBot }
    const workbenchHtml = renderToStaticMarkup(createElement(BotWorkbench, { botId: localBot.id }))
    expect(workbenchHtml).toContain('1/1 computers online')
    expect(workbenchHtml).not.toContain('2/2 computers online')
    expect(workbenchHtml).toContain('MacBook Pro')
    expect(workbenchHtml).not.toContain('Linux Build Box')

    const multiBot = makeBotView({
      id: 'bot-multi001',
      authorizedHosts: [
        { hostId: null, projectMode: 'all_projects', projects: [] },
        {
          hostId: 'host-linux',
          projectMode: 'selected_projects',
          projects: [{ path: '/srv/api', name: 'api' }],
        },
      ],
    })
    const multiHtml = renderToStaticMarkup(
      createElement(BotWorkPanel, {
        bot: multiBot,
        targets: [LOCAL_HOST, REMOTE_HOST],
        tab: 'work',
      }),
    )
    expect(multiHtml).toContain('MacBook Pro')
    expect(multiHtml).toContain('Linux Build Box')
    expect(multiHtml).toContain(enBots.work.scopeAllProjects)
    expect(multiHtml).toContain('1 selected')
    expect(multiHtml).not.toContain('secret')

    const emptyBot = makeBotView({ authorizedHosts: [], targetMode: 'selected', targets: [] })
    const emptyHtml = renderToStaticMarkup(
      createElement(BotWorkPanel, {
        bot: emptyBot,
        targets: [LOCAL_HOST, REMOTE_HOST],
        tab: 'work',
      }),
    )
    expect(emptyHtml).not.toContain('MacBook Pro')
    expect(emptyHtml).not.toContain('Linux Build Box')
    expect(emptyHtml).toContain(enBots.work.noAuthorizedTargets)
  })

  it('shows main-conversation active state instead of idle empty copy when BotWorkPanel has no dispatched requests while running (#3272)', () => {
    const runningSingle = makeBotView({
      id: 'bot-run-1',
      name: 'Research Bot',
      status: 'running',
    })
    const singleHtml = renderToStaticMarkup(
      createElement(BotWorkPanel, {
        bot: runningSingle,
        targets: [LOCAL_HOST],
        tab: 'work',
      }),
    )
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
    const multiHtml = renderToStaticMarkup(
      createElement(BotWorkPanel, {
        bot: runningMulti,
        targets: [LOCAL_HOST, REMOTE_HOST],
        tab: 'work',
      }),
    )
    expect(multiHtml).toContain(enBots.work.mainWorkingTitle)
    expect(multiHtml).toContain('kp-spin')
    expect(multiHtml).not.toContain(enBots.work.emptyTitle)

    const idleSingle = makeBotView({ id: 'bot-idle-1', name: 'Research Bot', status: 'idle' })
    const idleHtml = renderToStaticMarkup(
      createElement(BotWorkPanel, {
        bot: idleSingle,
        targets: [LOCAL_HOST],
        tab: 'work',
      }),
    )
    expect(idleHtml).toContain(enBots.work.emptyTitle)
    expect(idleHtml).not.toContain(enBots.work.mainWorkingTitle)
  })

  it('renders BotTargetAccessEntry pending card with privacy note, scope picker, disabled allow buttons when 0 projects checked, and compact settled audit rows', () => {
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
    expect(pendingHtml).toContain(enBots.targetAccess.title)
    expect(pendingHtml).toContain('Linux Build Box')
    expect(pendingHtml).toContain('Need to inspect build failure on Linux Build Box')
    expect(pendingHtml).toContain('cannot see any projects on this computer until you approve')
    expect(pendingHtml).toContain(enBots.targetAccess.scopeSelected)
    expect(pendingHtml).toContain(enBots.targetAccess.scopeAll)
    expect(pendingHtml).toContain('/srv/api')
    expect(pendingHtml).toContain('/srv/secret')
    expect(pendingHtml).toContain(enBots.targetAccess.decline)
    expect(pendingHtml).toContain(enBots.targetAccess.allowOnce)
    expect(pendingHtml).toContain(enBots.targetAccess.allowPermanent)
    expect(pendingHtml).toContain(enBots.targetAccess.selectProjectHint)
    // Just this once & Add to grants are disabled when 0 projects are checked, while Deny remains enabled.
    expect(pendingHtml).not.toMatch(/disabled=""[^>]*>(?:(?!<\/button>).)*Deny<\/button>/)
    expect(pendingHtml).toMatch(/disabled=""[^>]*>(?:(?!<\/button>).)*Just this once<\/button>/)
    expect(pendingHtml).toMatch(/disabled=""[^>]*>(?:(?!<\/button>).)*Add to grants<\/button>/)

    // Pre-selected requestedProjectPath enables allow buttons immediately and renders Requested tag.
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
    expect(preHtml).toContain(enBots.targetAccess.titleAddProject)
    expect(preHtml).toContain(enBots.targetAccess.requestedTag)
    expect(preHtml).toContain(enBots.targetAccess.alreadyAuthorizedTag)
    expect(preHtml).not.toContain(enBots.targetAccess.selectProjectHint)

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

  it('renders extra authorized folders in BotEditorPage, BotProjectsChip pill summary, and BotWorkPanel (#3472)', () => {
    const botWithExtra = makeBotView({
      id: 'bot-extra-ui-1',
      authorizedHosts: [
        {
          hostId: null,
          hostName: 'MacBook Pro',
          projectMode: 'selected_projects',
          projects: [{ path: '/Users/dev/app', name: 'app' }],
          extraFolders: [{ path: '/Users/dev/Documents/notes', name: 'notes', access: 'read' }],
        },
        {
          hostId: 'host-linux',
          hostName: 'Linux Build Box',
          projectMode: 'selected_projects',
          projects: [],
          extraFolders: [{ path: '/data/logs', name: 'logs', access: 'write' }],
        },
      ],
    })
    mockBotsState.byId = { [botWithExtra.id]: botWithExtra }

    // BotEditorPage renders per-host Extra authorized folders subsection with local picker & remote path input.
    const editorHtml = renderToStaticMarkup(
      createElement(BotEditorPage, { botId: botWithExtra.id }),
    )
    expect(editorHtml).toContain(enBots.editor.extraFoldersTitle)
    expect(editorHtml).toContain(enBots.editor.extraFoldersChooseLocal)
    expect(editorHtml).toContain(enBots.editor.extraFoldersVerifyAdd.replaceAll('&', '&amp;'))
    expect(editorHtml).toContain('/Users/dev/Documents/notes')
    expect(editorHtml).toContain('/data/logs')
    expect(editorHtml).toContain(enBots.editor.extraFoldersAccessRead)
    expect(editorHtml).toContain(enBots.editor.extraFoldersAccessWrite.replaceAll('&', '&amp;'))

    // BotProjectsChip pill summarizes computers, projects, and extra folders together.
    const chipBothHtml = renderToStaticMarkup(createElement(BotProjectsChip, { bot: botWithExtra }))
    expect(chipBothHtml).toContain('2 computers · 1 projects · 2 folders')

    // Host with only extra folders (0 sidebar projects) displays folder-only summary.
    const foldersOnlyBot = makeBotView({
      id: 'bot-extra-ui-2',
      authorizedHosts: [
        {
          hostId: null,
          projectMode: 'selected_projects',
          projects: [],
          extraFolders: [{ path: '/Users/dev/Documents/notes', name: 'notes', access: 'read' }],
        },
      ],
    })
    const chipFoldersOnlyHtml = renderToStaticMarkup(
      createElement(BotProjectsChip, { bot: foldersOnlyBot }),
    )
    expect(chipFoldersOnlyHtml).toContain('1 computer · 1 folders')

    // BotWorkPanel displays extra folders under authorized computers alongside projects.
    const workHtml = renderToStaticMarkup(
      createElement(BotWorkPanel, {
        bot: botWithExtra,
        targets: [LOCAL_HOST, REMOTE_HOST],
        tab: 'work',
      }),
    )
    expect(workHtml).toContain('MacBook Pro')
    expect(workHtml).toContain('Linux Build Box')
    expect(workHtml).toContain('notes')
    expect(workHtml).toContain('logs')
  })
})
