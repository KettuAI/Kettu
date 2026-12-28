import { describe, expect, it } from 'vitest'
import { ANTIGRAVITY_FULL_ACCESS } from './agents'
import {
  botChatLevel,
  botChatOfSession,
  botDefaultWorkVisibility,
  botRequestChatSession,
  botRequestSourceChat,
  botShowsWorkInProjects,
  botSpaceBreadcrumbs,
  botSpaceFolderParent,
  botSyncMode,
  botWorkVisibility,
  canDeleteBotRequest,
  canUserDeleteBotWorkSession,
  DEFAULT_BOT_LIMITS,
  isBlankBotClone,
  isBotLimits,
  isBotWorkProjectVisible,
  isBotWorkReadOnly,
  normalizeBotLimits,
  normalizeBotRelocation,
  normalizeBotSpaceFolderPath,
  resolveBotEmptyPermissionMode,
  shouldBotChatInheritAgentStartMode,
  type BotChat,
  type BotRequestStatus,
  type BotView,
} from './bots'
import { sortBotsByPriority, sortedBotsForHost, visibleBotsForHost } from './bot-sidebar-dedupe'

const CLAUDE_CHOICES = [
  { value: 'default' },
  { value: 'acceptEdits' },
  { value: 'plan' },
  { value: 'auto' },
  { value: 'bypassPermissions' },
] as const

const CLAUDE_NO_FULL_CHOICES = [
  { value: 'default' },
  { value: 'acceptEdits' },
  { value: 'plan' },
  { value: 'auto' },
] as const

const CODEX_CHOICES = [
  { value: 'read-only' },
  { value: 'workspace-write' },
  { value: 'agent' },
  { value: 'agent-full-access' },
] as const

const CODEX_NO_FULL_CHOICES = [
  { value: 'read-only' },
  { value: 'workspace-write' },
  { value: 'agent' },
] as const

const AGY_CHOICES = [
  { value: 'default' },
  { value: 'accept-edits' },
  { value: 'auto' },
  { value: 'plan' },
  { value: ANTIGRAVITY_FULL_ACCESS },
] as const

const PI_CHOICES = [
  { value: 'default' },
  { value: 'accept-edits' },
  { value: 'auto' },
  { value: 'plan' },
  { value: 'full-access' },
] as const

const GROK_CHOICES = [
  { value: 'default' },
  { value: 'auto' },
  { value: 'plan' },
  { value: 'bypassPermissions' },
] as const

const DEEPSEEK_CHOICES = [
  { value: 'plan' },
  { value: 'read-only' },
  { value: 'workspace-write' },
  { value: 'danger-full-access' },
] as const

const OPENCODE_CHOICES = [{ value: 'plan' }, { value: 'build' }] as const

const MAIN_CHAT: Pick<BotChat, 'kind' | 'level' | 'channel'> = { kind: 'main' }
const USER_CHAT: Pick<BotChat, 'kind' | 'level' | 'channel'> = { kind: 'user' }
const CHANNEL_DM: Pick<BotChat, 'kind' | 'level' | 'channel'> = {
  kind: 'channel',
  channel: { channelKey: 'plugin:tg:bot', chatId: 'dm-1', direct: true },
}
const CHANNEL_GROUP: Pick<BotChat, 'kind' | 'level' | 'channel'> = {
  kind: 'channel',
  channel: { channelKey: 'plugin:tg:bot', chatId: 'grp-1' },
}

describe('shouldBotChatInheritAgentStartMode & botChatLevel', () => {
  it('inherits only for personal chats without explicit Bot or chat level pins', () => {
    expect(shouldBotChatInheritAgentStartMode({}, MAIN_CHAT)).toBe(true)
    expect(shouldBotChatInheritAgentStartMode({}, USER_CHAT)).toBe(true)
    expect(shouldBotChatInheritAgentStartMode({}, null)).toBe(true)

    expect(shouldBotChatInheritAgentStartMode({ chatLevel: 'commands' }, MAIN_CHAT)).toBe(false)
    expect(shouldBotChatInheritAgentStartMode({}, { ...USER_CHAT, level: 'write' })).toBe(false)
    expect(shouldBotChatInheritAgentStartMode({}, CHANNEL_DM)).toBe(false)
    expect(shouldBotChatInheritAgentStartMode({}, CHANNEL_GROUP)).toBe(false)
  })

  it('keeps botChatLevel defaults and ceilings intact', () => {
    expect(botChatLevel({}, MAIN_CHAT)).toBe('commands')
    expect(botChatLevel({ chatLevel: 'write' }, USER_CHAT)).toBe('write')
    expect(botChatLevel({ chatLevel: 'full' }, CHANNEL_GROUP)).toBe('read')
    expect(
      botChatLevel(
        {
          chatLevel: 'full',
          channels: { 'plugin:tg:bot': { enabled: true, maxLevel: 'write' } },
        },
        CHANNEL_GROUP,
      ),
    ).toBe('write')
  })
})

describe('resolveBotEmptyPermissionMode', () => {
  it('aligns Claude Code empty composer with backend startup mode across inheritance, pins, and ceilings', () => {
    // Unset bot.chatLevel & unset agentStartMode: matches backend gated asking mode ('default'), not 'auto' or remembered fallback.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: {},
        chat: MAIN_CHAT,
        choices: CLAUDE_CHOICES,
        explicitMode: null,
        agentStartMode: null,
        fallbackValue: 'acceptEdits',
      }),
    ).toBe('default')

    // Inherits agentStartMode when personal chat has no bot.chatLevel / chat.level pin.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: {},
        chat: USER_CHAT,
        choices: CLAUDE_CHOICES,
        explicitMode: null,
        agentStartMode: 'bypassPermissions',
        fallbackValue: 'default',
      }),
    ).toBe('bypassPermissions')

    // Normalizes cross-agent full-access alias.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: {},
        chat: MAIN_CHAT,
        choices: CLAUDE_CHOICES,
        explicitMode: null,
        agentStartMode: 'full-access',
        fallbackValue: 'default',
      }),
    ).toBe('bypassPermissions')

    // Clamps inherited full-access cleanly when host does not offer Full access.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: {},
        chat: MAIN_CHAT,
        choices: CLAUDE_NO_FULL_CHOICES,
        explicitMode: null,
        agentStartMode: 'bypassPermissions',
        fallbackValue: 'default',
      }),
    ).toBe('auto')

    // Explicit bot.chatLevel pin overrides agentStartMode.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: { chatLevel: 'commands' },
        chat: MAIN_CHAT,
        choices: CLAUDE_CHOICES,
        explicitMode: null,
        agentStartMode: 'bypassPermissions',
        fallbackValue: 'bypassPermissions',
      }),
    ).toBe('default')

    // Explicit chat.level pin overrides agentStartMode.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: {},
        chat: { ...USER_CHAT, level: 'write' },
        choices: CLAUDE_CHOICES,
        explicitMode: null,
        agentStartMode: 'bypassPermissions',
        fallbackValue: 'bypassPermissions',
      }),
    ).toBe('default')

    // Explicit bot.chatLevel: 'full' resolves to Full access even when agentStartMode is 'default'.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: { chatLevel: 'full' },
        chat: MAIN_CHAT,
        choices: CLAUDE_CHOICES,
        explicitMode: null,
        agentStartMode: 'default',
        fallbackValue: 'default',
      }),
    ).toBe('bypassPermissions')

    // Explicit start.mode manually picked in composer wins over both bot.chatLevel and agentStartMode.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: { chatLevel: 'read' },
        chat: MAIN_CHAT,
        choices: CLAUDE_CHOICES,
        explicitMode: 'acceptEdits',
        agentStartMode: 'bypassPermissions',
        fallbackValue: 'default',
      }),
    ).toBe('acceptEdits')

    // Chats on a channel never inherit agentStartMode; a mode the owner picks there is theirs alone.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: {},
        chat: CHANNEL_DM,
        choices: CLAUDE_CHOICES,
        explicitMode: null,
        agentStartMode: 'bypassPermissions',
        fallbackValue: 'bypassPermissions',
      }),
    ).toBe('default')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'claude-code',
        bot: {},
        chat: CHANNEL_GROUP,
        choices: CLAUDE_CHOICES,
        explicitMode: 'bypassPermissions',
        agentStartMode: 'bypassPermissions',
        fallbackValue: 'bypassPermissions',
      }),
    ).toBe('bypassPermissions')
  })

  it('aligns Codex and Pi gated harnesses with backend asking & inherited modes', () => {
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'codex',
        bot: {},
        chat: MAIN_CHAT,
        choices: CODEX_CHOICES,
        agentStartMode: null,
        fallbackValue: 'agent',
      }),
    ).toBe('workspace-write')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'codex',
        bot: { chatLevel: 'read' },
        chat: MAIN_CHAT,
        choices: CODEX_CHOICES,
        agentStartMode: 'agent-full-access',
        fallbackValue: 'agent-full-access',
      }),
    ).toBe('read-only')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'codex',
        bot: {},
        chat: MAIN_CHAT,
        choices: CODEX_CHOICES,
        agentStartMode: 'agent-full-access',
        fallbackValue: 'workspace-write',
      }),
    ).toBe('agent-full-access')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'codex',
        bot: {},
        chat: MAIN_CHAT,
        choices: CODEX_NO_FULL_CHOICES,
        agentStartMode: 'agent-full-access',
        fallbackValue: 'workspace-write',
      }),
    ).toBe('agent')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'pi',
        bot: {},
        chat: MAIN_CHAT,
        choices: PI_CHOICES,
        agentStartMode: null,
        fallbackValue: 'auto',
      }),
    ).toBe('default')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'pi',
        bot: {},
        chat: MAIN_CHAT,
        choices: PI_CHOICES,
        agentStartMode: 'full-access',
        fallbackValue: 'default',
      }),
    ).toBe('full-access')
  })

  it('aligns non-gated ranked and unranked harnesses (Antigravity, Grok, DeepSeek, OpenCode)', () => {
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'antigravity',
        bot: {},
        chat: MAIN_CHAT,
        choices: AGY_CHOICES,
        agentStartMode: null,
        fallbackValue: 'default',
      }),
    ).toBe('auto')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'antigravity',
        bot: { chatLevel: 'write' },
        chat: MAIN_CHAT,
        choices: AGY_CHOICES,
        agentStartMode: ANTIGRAVITY_FULL_ACCESS,
        fallbackValue: ANTIGRAVITY_FULL_ACCESS,
      }),
    ).toBe('accept-edits')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'antigravity',
        bot: {},
        chat: MAIN_CHAT,
        choices: AGY_CHOICES,
        agentStartMode: 'default',
        fallbackValue: 'auto',
      }),
    ).toBe('default')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'antigravity',
        bot: {},
        chat: MAIN_CHAT,
        choices: AGY_CHOICES,
        agentStartMode: ANTIGRAVITY_FULL_ACCESS,
        fallbackValue: 'default',
      }),
    ).toBe(ANTIGRAVITY_FULL_ACCESS)

    // Grok has no rank-2 mode: pinned write level resolves to 'default', not leaked fallback.
    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'grok',
        bot: { chatLevel: 'write' },
        chat: MAIN_CHAT,
        choices: GROK_CHOICES,
        agentStartMode: 'bypassPermissions',
        fallbackValue: 'bypassPermissions',
      }),
    ).toBe('default')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'deepseek',
        bot: { chatLevel: 'commands' },
        chat: MAIN_CHAT,
        choices: DEEPSEEK_CHOICES,
        agentStartMode: null,
        fallbackValue: 'read-only',
      }),
    ).toBe('workspace-write')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'opencode',
        bot: { chatLevel: 'read' },
        chat: MAIN_CHAT,
        choices: OPENCODE_CHOICES,
        agentStartMode: null,
        fallbackValue: 'build',
      }),
    ).toBe('plan')

    expect(
      resolveBotEmptyPermissionMode({
        agentId: 'opencode',
        bot: {},
        chat: MAIN_CHAT,
        choices: OPENCODE_CHOICES,
        agentStartMode: null,
        fallbackValue: 'plan',
      }),
    ).toBe('build')
  })
})

describe('canDeleteBotRequest and canUserDeleteBotWorkSession (#4936)', () => {
  it('allows deleting terminal requests unless a delivery step is still running', () => {
    const allowed: BotRequestStatus[] = ['delivered', 'failed', 'cancelled', 'expired']
    const blocked: BotRequestStatus[] = [
      'received',
      'queued',
      'waiting_host',
      'running',
      'waiting_user',
      'paused',
      'approval_timeout',
    ]

    for (const status of allowed) {
      expect(canDeleteBotRequest({ status })).toBe(true)
    }
    for (const status of blocked) {
      expect(canDeleteBotRequest({ status })).toBe(false)
    }

    expect(
      canDeleteBotRequest({
        status: 'delivered',
        delivery: {
          mode: 'push_pr',
          reportedAt: 1,
          steps: [{ kind: 'push', state: 'running' }],
        } as never,
      }),
    ).toBe(false)
    expect(
      canDeleteBotRequest({
        status: 'delivered',
        delivery: {
          mode: 'push_pr',
          reportedAt: 1,
          steps: [{ kind: 'push', state: 'done' }],
        } as never,
      }),
    ).toBe(true)
  })

  it('requires archived and finished state for user deletion of bot_work sessions', () => {
    // Non-bot_work sessions stay unaffected.
    expect(
      canUserDeleteBotWorkSession({
        origin: 'user',
        status: 'running',
        archivedAt: null,
      }),
    ).toBe(true)
    expect(
      canUserDeleteBotWorkSession({
        origin: 'bot_main',
        bot: { role: 'main' },
        status: 'ready',
        archivedAt: null,
      }),
    ).toBe(true)

    // Unarchived bot_work stays read-only.
    expect(
      canUserDeleteBotWorkSession(
        {
          origin: 'bot_work',
          bot: { role: 'work' },
          status: 'closed',
          archivedAt: null,
        },
        { status: 'delivered' },
      ),
    ).toBe(false)

    // Archived but still active or holding pending work/permissions stays protected.
    for (const active of [
      { status: 'running', archivedAt: 100 },
      { status: 'starting', archivedAt: 100 },
      { status: 'awaiting_permission', archivedAt: 100 },
      { status: 'ready', archivedAt: 100, workPending: true },
      { status: 'ready', archivedAt: 100, permissionCount: 1 },
    ]) {
      expect(
        canUserDeleteBotWorkSession(
          { origin: 'bot_work', bot: { role: 'work' }, ...active },
          { status: 'delivered' },
        ),
      ).toBe(false)
    }

    // Archived session linked to an unfinished BotRequest stays protected.
    expect(
      canUserDeleteBotWorkSession(
        { origin: 'bot_work', bot: { role: 'work' }, status: 'closed', archivedAt: 100 },
        { status: 'waiting_user' },
      ),
    ).toBe(false)

    // Archived and finished bot_work is deletable with a terminal request or no request (orphan/deleted Bot).
    expect(
      canUserDeleteBotWorkSession(
        { origin: 'bot_work', bot: { role: 'work' }, status: 'closed', archivedAt: 100 },
        { status: 'delivered' },
      ),
    ).toBe(true)
    expect(
      canUserDeleteBotWorkSession(
        { origin: 'bot_work', bot: { role: 'work' }, status: 'closed', archivedAt: 100 },
        null,
      ),
    ).toBe(true)
  })
})

describe('Bot space folder navigation helpers', () => {
  it('normalizes folder paths and computes parent targets across grouped and nested directories', () => {
    expect(normalizeBotSpaceFolderPath(null)).toBeNull()
    expect(normalizeBotSpaceFolderPath('')).toBeNull()
    expect(normalizeBotSpaceFolderPath('/notes\\sub//q4/')).toBe('notes/sub/q4')

    // Top-level sections and direct children of notes/inbox/tmp step back to grouped root (null).
    expect(botSpaceFolderParent('notes')).toBeNull()
    expect(botSpaceFolderParent('inbox')).toBeNull()
    expect(botSpaceFolderParent('tmp')).toBeNull()
    expect(botSpaceFolderParent('notes/research')).toBeNull()
    expect(botSpaceFolderParent('inbox/assets')).toBeNull()
    expect(botSpaceFolderParent('tmp/build')).toBeNull()
    expect(botSpaceFolderParent('drafts')).toBeNull()

    // Deeper folders step up one level.
    expect(botSpaceFolderParent('notes/research/q4')).toBe('notes/research')
    expect(botSpaceFolderParent('drafts/2026')).toBe('drafts')
    expect(botSpaceFolderParent('drafts/2026/q4')).toBe('drafts/2026')
  })

  it('builds breadcrumbs with top-level space part tags only for the first segment', () => {
    expect(botSpaceBreadcrumbs(null)).toEqual([])
    expect(botSpaceBreadcrumbs('notes/research/notes')).toEqual([
      { segment: 'notes', path: 'notes', part: 'notes' },
      { segment: 'research', path: 'notes/research', part: null },
      { segment: 'notes', path: 'notes/research/notes', part: null },
    ])
    expect(botSpaceBreadcrumbs('tmp/exports')).toEqual([
      { segment: 'tmp', path: 'tmp', part: 'temp' },
      { segment: 'exports', path: 'tmp/exports', part: null },
    ])
    expect(botSpaceBreadcrumbs('custom/dir')).toEqual([
      { segment: 'custom', path: 'custom', part: null },
      { segment: 'dir', path: 'custom/dir', part: null },
    ])
  })
})

describe('Bot work session visibility helpers', () => {
  it('defaults Bots to bot_private and lets explicit session visibility override the Bot default', () => {
    expect(botShowsWorkInProjects(undefined)).toBe(false)
    expect(botShowsWorkInProjects({})).toBe(false)
    expect(botShowsWorkInProjects({ showWorkInProjects: false })).toBe(false)
    expect(botShowsWorkInProjects({ showWorkInProjects: true })).toBe(true)

    expect(botDefaultWorkVisibility(undefined)).toBe('bot_private')
    expect(botDefaultWorkVisibility({ showWorkInProjects: false })).toBe('bot_private')
    expect(botDefaultWorkVisibility({ showWorkInProjects: true })).toBe('project')

    // Inherited from Bot default
    const plainWork = { origin: 'bot_work' as const, bot: { botId: 'b1', role: 'work' as const } }
    expect(botWorkVisibility(plainWork, undefined)).toBe('bot_private')
    expect(isBotWorkProjectVisible(plainWork, undefined)).toBe(false)
    expect(isBotWorkReadOnly(plainWork, undefined)).toBe(true)

    expect(botWorkVisibility(plainWork, { showWorkInProjects: true })).toBe('project')
    expect(isBotWorkProjectVisible(plainWork, { showWorkInProjects: true })).toBe(true)
    expect(isBotWorkReadOnly(plainWork, { showWorkInProjects: true })).toBe(false)

    // Explicit per-session visibility overrides Bot default in both directions
    const explicitProject = {
      origin: 'bot_work' as const,
      bot: { botId: 'b1', role: 'work' as const, visibility: 'project' as const },
    }
    expect(botWorkVisibility(explicitProject, { showWorkInProjects: false })).toBe('project')
    expect(isBotWorkProjectVisible(explicitProject, { showWorkInProjects: false })).toBe(true)
    expect(isBotWorkReadOnly(explicitProject, { showWorkInProjects: false })).toBe(false)

    const explicitPrivate = {
      origin: 'bot_work' as const,
      bot: { botId: 'b1', role: 'work' as const, visibility: 'bot_private' as const },
    }
    expect(botWorkVisibility(explicitPrivate, { showWorkInProjects: true })).toBe('bot_private')
    expect(isBotWorkProjectVisible(explicitPrivate, { showWorkInProjects: true })).toBe(false)
    expect(isBotWorkReadOnly(explicitPrivate, { showWorkInProjects: true })).toBe(true)

    // Non-bot_work sessions are never read-only via isBotWorkReadOnly
    expect(isBotWorkReadOnly({ origin: 'user' }, undefined)).toBe(false)
    expect(isBotWorkReadOnly({ origin: 'bot_main' }, undefined)).toBe(false)
  })
})

function makeSidebarBot(overrides: Partial<BotView> & { id: string }): BotView {
  return {
    name: 'Dev',
    handle: 'dev',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    chats: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    roleMarkdown: '',
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'read', web: false },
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

describe('Single-host Bot sync mode and sidebar deduplication', () => {
  it('defaults syncMode to single_host and detects blank clones and relocation metadata', () => {
    expect(botSyncMode(undefined)).toBe('single_host')
    expect(botSyncMode({})).toBe('single_host')
    expect(botSyncMode({ syncMode: 'replica' })).toBe('replica')

    const blank = makeSidebarBot({ id: 'bot-a111111' })
    expect(isBlankBotClone(blank)).toBe(true)
    expect(isBlankBotClone({ ...blank, mainSessionId: 'sess-1' })).toBe(false)
    expect(
      isBlankBotClone({
        ...blank,
        grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
      }),
    ).toBe(false)

    expect(normalizeBotRelocation({ hostId: 'host-b', hostName: 'MacBook', at: 42 })).toEqual({
      hostId: 'host-b',
      hostName: 'MacBook',
      at: 42,
    })
    expect(normalizeBotRelocation({ hostId: null, hostName: null, at: 42 })).toBeUndefined()
    expect(normalizeBotRelocation({ hostId: 'host-b', at: 0 })).toBeUndefined()
  })

  it('deduplicates relocated copies and legacy blank single-host clones while keeping replica copies', () => {
    const remoteCanonical = makeSidebarBot({
      id: 'kettu-host:host-a:bot-single1',
      mainSessionId: 'sess-live',
      grants: [{ kind: 'computer', hostId: null, level: 'commands' }],
    })
    const localBlankClone = makeSidebarBot({ id: 'bot-single1' })
    const localRelocated = makeSidebarBot({
      id: 'bot-moved1',
      paused: true,
      relocatedTo: { hostId: 'host-a', hostName: 'Mac Studio', at: 5_000 },
      mainSessionId: 'sess-old',
    })
    const remoteTakenOver = makeSidebarBot({
      id: 'kettu-host:host-a:bot-moved1',
      homeClaimedAt: 5_000,
    })
    const localReplica = makeSidebarBot({ id: 'bot-rep1', syncMode: 'replica' })
    const remoteReplica = makeSidebarBot({
      id: 'kettu-host:host-a:bot-rep1',
      syncMode: 'replica',
      mainSessionId: 'sess-rep',
    })

    const byId: Record<string, BotView> = {
      [remoteCanonical.id]: remoteCanonical,
      [localBlankClone.id]: localBlankClone,
      [localRelocated.id]: localRelocated,
      [remoteTakenOver.id]: remoteTakenOver,
      [localReplica.id]: localReplica,
      [remoteReplica.id]: remoteReplica,
    }
    const homes: Record<string, string | null> = {
      [remoteCanonical.id]: 'host-a',
      [localBlankClone.id]: null,
      [localRelocated.id]: null,
      [remoteTakenOver.id]: 'host-a',
      [localReplica.id]: null,
      [remoteReplica.id]: 'host-a',
    }

    // Local list hides both the blank legacy clone and the relocated former copy, keeping the replica.
    const localVisible = visibleBotsForHost({ byId, homes, hostId: null })
    expect(localVisible.map((b) => b.id)).toEqual(['bot-rep1'])

    // Remote host keeps all three active Bots.
    const remoteVisible = visibleBotsForHost({ byId, homes, hostId: 'host-a' })
    expect(remoteVisible.map((b) => b.id).sort()).toEqual([
      'kettu-host:host-a:bot-moved1',
      'kettu-host:host-a:bot-rep1',
      'kettu-host:host-a:bot-single1',
    ])
  })

  it('synthesizes offline single-host Bot backups under an away Home Host when not yet loaded', () => {
    const visible = visibleBotsForHost({
      byId: {},
      homes: {},
      hostId: 'host-a',
      away: true,
      remoteBotBackups: [
        {
          id: 'bot-offline1',
          name: 'Ops Bot',
          handle: 'ops',
          description: 'Manages both Macs',
          avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
          agentId: 'claude-code',
          model: null,
          effort: null,
          syncMode: 'single_host',
          homeHostId: 'host-a',
          homeHostName: 'Mac Studio',
          homeDeviceId: 'dev-a',
          updatedAt: 9_000,
        },
      ],
    })
    expect(visible).toHaveLength(1)
    expect(visible[0]?.id).toBe('kettu-host:host-a:bot-offline1')
    expect(visible[0]?.name).toBe('Ops Bot')
  })

  it('scopes and sorts Bots per host for Settings > Bots without cross-host leaks (#6429)', () => {
    const localIdle = makeSidebarBot({
      id: 'bot-local-1',
      name: 'Local Bot',
      status: 'idle',
      createdAt: 1_000,
    })
    const remoteIdleOlder = makeSidebarBot({
      id: 'kettu-host:host-b:bot-b-old',
      name: 'Remote Older',
      status: 'idle',
      createdAt: 1_000,
      lastActivityAt: 2_000,
    })
    const remoteTestBot = makeSidebarBot({
      id: 'kettu-host:host-b:bot-b-new',
      name: 'test-bot',
      status: 'idle',
      createdAt: 3_000,
      lastActivityAt: 4_000,
    })
    const remoteRunning = makeSidebarBot({
      id: 'kettu-host:host-b:bot-b-run',
      name: 'Remote Running',
      status: 'running',
      createdAt: 500,
    })
    const remoteNeedsYou = makeSidebarBot({
      id: 'kettu-host:host-b:bot-b-need',
      name: 'Remote Attention',
      status: 'needs_you',
      createdAt: 100,
    })
    const remotePaused = makeSidebarBot({
      id: 'kettu-host:host-b:bot-b-paused',
      name: 'Remote Paused',
      status: 'paused',
      paused: true,
      createdAt: 9_000,
    })
    const otherHostBot = makeSidebarBot({
      id: 'kettu-host:host-c:bot-c-1',
      name: 'Host C Bot',
      status: 'needs_you',
      createdAt: 9_999,
    })

    const byId: Record<string, BotView> = {
      [localIdle.id]: localIdle,
      [remoteIdleOlder.id]: remoteIdleOlder,
      [remoteTestBot.id]: remoteTestBot,
      [remoteRunning.id]: remoteRunning,
      [remoteNeedsYou.id]: remoteNeedsYou,
      [remotePaused.id]: remotePaused,
      [otherHostBot.id]: otherHostBot,
    }
    const homes: Record<string, string | null> = {
      [localIdle.id]: null,
      [remoteIdleOlder.id]: 'host-b',
      [remoteTestBot.id]: 'host-b',
      [remoteRunning.id]: 'host-b',
      [remoteNeedsYou.id]: 'host-b',
      [remotePaused.id]: 'host-b',
      [otherHostBot.id]: 'host-c',
    }

    expect(sortedBotsForHost({ byId, homes, hostId: 'host-b' }).map((b) => b.name)).toEqual([
      'Remote Attention',
      'Remote Running',
      'test-bot',
      'Remote Older',
      'Remote Paused',
    ])
    expect(sortedBotsForHost({ byId, homes, hostId: null }).map((b) => b.name)).toEqual([
      'Local Bot',
    ])
    expect(sortedBotsForHost({ byId, homes, hostId: 'host-c' }).map((b) => b.name)).toEqual([
      'Host C Bot',
    ])

    // Falls back to the scoped key's embedded host ID when homes omits an entry.
    expect(
      sortedBotsForHost({
        byId: { [remoteTestBot.id]: remoteTestBot },
        homes: {},
        hostId: 'host-b',
      }).map((b) => b.name),
    ).toEqual(['test-bot'])
    expect(
      sortedBotsForHost({ byId: { [remoteTestBot.id]: remoteTestBot }, homes: {}, hostId: null }),
    ).toEqual([])

    // sortBotsByPriority does not mutate its input array.
    const input = [remotePaused, remoteRunning, remoteNeedsYou]
    expect(sortBotsByPriority(input).map((b) => b.name)).toEqual([
      'Remote Attention',
      'Remote Running',
      'Remote Paused',
    ])
    expect(input[0]).toBe(remotePaused)
  })
})

describe('BotLimits inactivityLimitMinutes (#7708)', () => {
  it('validates and normalizes optional inactivityLimitMinutes without breaking legacy 4-field limits', () => {
    expect(isBotLimits({ ...DEFAULT_BOT_LIMITS })).toBe(true)
    expect(isBotLimits({ ...DEFAULT_BOT_LIMITS, inactivityLimitMinutes: null })).toBe(true)
    expect(isBotLimits({ ...DEFAULT_BOT_LIMITS, inactivityLimitMinutes: 15 })).toBe(true)
    expect(isBotLimits({ ...DEFAULT_BOT_LIMITS, inactivityLimitMinutes: 0 })).toBe(false)
    expect(isBotLimits({ ...DEFAULT_BOT_LIMITS, inactivityLimitMinutes: 241 })).toBe(false)
    expect(isBotLimits({ ...DEFAULT_BOT_LIMITS, inactivityLimitMinutes: 1.5 })).toBe(false)
    expect(isBotLimits({ ...DEFAULT_BOT_LIMITS, inactivityLimitMinutes: '15' })).toBe(false)

    // Omitted or null stays absent so legacy 4-field payloads remain unchanged.
    expect(normalizeBotLimits()).toEqual(DEFAULT_BOT_LIMITS)
    expect(normalizeBotLimits({ inactivityLimitMinutes: null })).toEqual(DEFAULT_BOT_LIMITS)
    expect(normalizeBotLimits({ inactivityLimitMinutes: 15 })).toEqual({
      ...DEFAULT_BOT_LIMITS,
      inactivityLimitMinutes: 15,
    })
    expect(normalizeBotLimits({ inactivityLimitMinutes: 0 })).toEqual({
      ...DEFAULT_BOT_LIMITS,
      inactivityLimitMinutes: 1,
    })
    expect(normalizeBotLimits({ inactivityLimitMinutes: 999 })).toEqual({
      ...DEFAULT_BOT_LIMITS,
      inactivityLimitMinutes: 240,
    })
  })
})

describe('botRequestSourceChat (#7173)', () => {
  it('preserves archived originating Bot chat title while keeping live reporting routed to default chat', () => {
    const baseBot = {
      createdAt: 1,
      mainSessionId: 's1',
      defaultChatId: 'main',
      chats: [
        {
          id: 'main',
          kind: 'main' as const,
          sessionId: 's1',
          title: '日常沟通',
          archived: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'c2',
          kind: 'user' as const,
          sessionId: 's2',
          title: '青松计划',
          archived: false,
          createdAt: 2,
          updatedAt: 2,
        },
      ],
    }
    const reqFromC2 = { source: { kind: 'main' as const, sessionId: 's2' } }

    // 1. Before archiving: both historical source and live reporting resolve to c2.
    expect(botRequestSourceChat(baseBot, reqFromC2)?.title).toBe('青松计划')
    expect(botRequestChatSession(baseBot, reqFromC2)).toBe('s2')

    // 2. After archiving c2: historical source keeps "青松计划" while live reporting falls back to s1.
    const archivedBot = {
      ...baseBot,
      chats: baseBot.chats.map((chat) => (chat.id === 'c2' ? { ...chat, archived: true } : chat)),
    }
    const archivedOrigin = botRequestSourceChat(archivedBot, reqFromC2)
    expect(archivedOrigin).toMatchObject({
      id: 'c2',
      sessionId: 's2',
      title: '青松计划',
      archived: true,
    })
    expect(botRequestChatSession(archivedBot, reqFromC2)).toBe('s1')

    // 3. After restoring c2: still resolves to "青松计划".
    const restoredOrigin = botRequestSourceChat(baseBot, reqFromC2)
    expect(restoredOrigin).toMatchObject({
      id: 'c2',
      sessionId: 's2',
      title: '青松计划',
      archived: false,
    })

    // 4. When originating sessionId is missing or deleted, falls back to the active default chat.
    expect(botRequestSourceChat(archivedBot, { source: { kind: 'main' } })?.title).toBe('日常沟通')
    expect(
      botRequestSourceChat(archivedBot, { source: { kind: 'main', sessionId: 's-deleted' } })
        ?.title,
    ).toBe('日常沟通')

    // 5. Handoffs do not belong to a chat of the target Bot.
    expect(
      botRequestSourceChat(archivedBot, { source: { kind: 'handoff', sessionId: 's2' } }),
    ).toBeNull()

    // 6. Even if all chats are archived while mainSessionId still references an archived session,
    // botChatOfSession returns the stored archived chat instead of a blank synthetic slot.
    const allArchivedBot = {
      createdAt: 1,
      mainSessionId: 's2',
      chats: [
        {
          id: 'c2',
          kind: 'user' as const,
          sessionId: 's2',
          title: '青松计划',
          archived: true,
          createdAt: 2,
          updatedAt: 2,
        },
      ],
    }
    expect(botChatOfSession(allArchivedBot, 's2')).toMatchObject({
      id: 'c2',
      title: '青松计划',
      archived: true,
    })
  })
})
