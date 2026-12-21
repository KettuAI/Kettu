import { describe, expect, it } from 'vitest'
import type { Project } from './agent-host'
import { DEFAULT_BOT_LIMITS, type BotView } from './bots'
import { scopedBotIdForHost } from './bot-sidebar-dedupe'
import type { SyncedRemoteBotBackup } from './config-sync'
import {
  BOT_COLLAPSED_LIMIT,
  botItemValue,
  buildProjectGroups,
  collectNewSessionBotTargets,
  isBotHostAway,
  isMoreBotsValue,
  matchesProjectMenuItem,
  MORE_BOTS,
  NO_PROJECT,
  OPEN_ON,
  OPEN_PROJECT,
  parseBotItemValue,
  resolveBotHomeHost,
  type ProjectMenuHost,
} from './new-session-targets'

const HOST_ONLINE = '0123456789abcdef0123456789abcdef'
const HOST_OFFLINE = 'fedcba9876543210fedcba9876543210'
const HOST_CONNECTING = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const hostOf = (path: string): string | null => {
  const match = /^kettu-host:([0-9a-f]{32}):/.exec(path)
  return match?.[1] ?? null
}

function makeProject(path: string, name: string): Project {
  return {
    path,
    name,
    lastOpenedAt: 1_000,
    missing: false,
  }
}

function makeBot(
  id: string,
  overrides: Partial<BotView> & { name?: string; handle?: string } = {},
): BotView {
  return {
    id,
    name: overrides.name ?? `Bot ${id}`,
    handle: overrides.handle ?? id.replace(/[^a-z0-9_-]/gi, '').toLowerCase(),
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
    lastActivityAt: 1_000,
    ...overrides,
  }
}

describe('new-session-targets', () => {
  it('places the Bot group after project groups and before Open project… across all modes', () => {
    const localProjects = [makeProject('/local/a', 'Alpha'), makeProject('/local/b', 'Beta')]
    const remoteProject = makeProject(`kettu-host:${HOST_ONLINE}:/srv/app`, 'Server App')
    const hosts: ProjectMenuHost[] = [
      { id: HOST_ONLINE, connection: { state: 'online', peer: true, terminal: true } },
      { id: HOST_OFFLINE, connection: { state: 'offline' } },
    ]
    const bots = [makeBot('bot-1'), makeBot('bot-2')]

    // Single host (unscoped)
    const singleHost = buildProjectGroups(localProjects, [], hostOf, undefined, { bots })
    expect(singleHost.map((g) => g.value)).toEqual(['none', 'recent', 'bots', 'open'])
    expect(singleHost[2]!.items).toEqual([botItemValue('bot-1'), botItemValue('bot-2')])

    // Scoped to local host (how NewSessionView invokes ProjectMenu)
    const scopedLocal = buildProjectGroups([...localProjects, remoteProject], hosts, hostOf, null, {
      bots,
    })
    expect(scopedLocal.map((g) => g.value)).toEqual(['none', 'recent', 'bots', 'open'])
    expect(scopedLocal[1]!.items).toEqual(['/local/a', '/local/b'])
    expect(scopedLocal[2]!.items).toEqual([botItemValue('bot-1'), botItemValue('bot-2')])
    expect(scopedLocal[3]!.items).toEqual([OPEN_PROJECT])

    // Multi-host unscoped (host groups)
    const multiHost = buildProjectGroups(
      [...localProjects, remoteProject],
      hosts,
      hostOf,
      undefined,
      { bots },
    )
    expect(multiHost.map((g) => g.value)).toEqual([
      'none',
      'host:',
      `host:${HOST_ONLINE}`,
      'bots',
      'open',
    ])
    expect(multiHost[4]!.items).toEqual([OPEN_PROJECT, `${OPEN_ON}${HOST_ONLINE}`])

    // Empty or omitted bots omits the Bot group entirely (e.g. Routine project picker)
    expect(buildProjectGroups(localProjects, [], hostOf, null).map((g) => g.value)).toEqual([
      'none',
      'recent',
      'open',
    ])
    expect(
      buildProjectGroups(localProjects, [], hostOf, null, { bots: [] }).map((g) => g.value),
    ).toEqual(['none', 'recent', 'open'])
  })

  it('caps the Bot group at 5 rows with MORE_BOTS and expands in place when botsExpanded is true', () => {
    expect(BOT_COLLAPSED_LIMIT).toBe(5)
    const fiveBots = Array.from({ length: 5 }, (_, i) => makeBot(`bot-${i + 1}`))
    const sevenBots = Array.from({ length: 7 }, (_, i) => makeBot(`bot-${i + 1}`))

    // Exactly 5 Bots: no "More Bots…" row
    const exactFive = buildProjectGroups([], [], hostOf, null, {
      bots: fiveBots,
      botsExpanded: false,
    })
    const exactFiveBots = exactFive.find((g) => g.value === 'bots')!
    expect(exactFiveBots.items).toEqual(fiveBots.map((b) => botItemValue(b.id)))
    expect(exactFiveBots.items).not.toContain(MORE_BOTS)

    // 7 Bots collapsed: first 5 + MORE_BOTS
    const collapsed = buildProjectGroups([], [], hostOf, null, {
      bots: sevenBots,
      botsExpanded: false,
    })
    const collapsedBots = collapsed.find((g) => g.value === 'bots')!
    expect(collapsedBots.items).toEqual([
      ...sevenBots.slice(0, 5).map((b) => botItemValue(b.id)),
      MORE_BOTS,
    ])
    expect(isMoreBotsValue(MORE_BOTS)).toBe(true)
    expect(parseBotItemValue(MORE_BOTS)).toBeNull()
    expect(parseBotItemValue(botItemValue('bot-3'))).toBe('bot-3')

    // 7 Bots expanded in place: all 7 without MORE_BOTS
    const expanded = buildProjectGroups([], [], hostOf, null, {
      bots: sevenBots,
      botsExpanded: true,
    })
    const expandedBots = expanded.find((g) => g.value === 'bots')!
    expect(expandedBots.items).toEqual(sevenBots.map((b) => botItemValue(b.id)))
    expect(expandedBots.items).not.toContain(MORE_BOTS)
  })

  it('orders Bots like sortedBots and marks offline-host and offline-backup Bots as away', () => {
    const localPaused = makeBot('bot-paused', {
      name: 'Paused Bot',
      handle: 'paused',
      status: 'paused',
      paused: true,
      lastActivityAt: 9_000,
    })
    const localIdleOlder = makeBot('bot-idle-old', {
      name: 'Idle Older',
      handle: 'idleold',
      status: 'idle',
      lastActivityAt: 2_000,
    })
    const remoteOnlineRunningId = scopedBotIdForHost(HOST_ONLINE, 'bot-remote-run')
    const remoteOnlineRunning = makeBot(remoteOnlineRunningId, {
      name: 'Remote Runner',
      handle: 'remoterun',
      status: 'running',
      lastActivityAt: 3_000,
    })
    const remoteOfflineNeedsId = scopedBotIdForHost(HOST_OFFLINE, 'bot-offline-live')
    const remoteOfflineNeeds = makeBot(remoteOfflineNeedsId, {
      name: 'Offline Live',
      handle: 'offlinelive',
      status: 'needs_you',
      lastActivityAt: 1_000,
    })
    const connectingBotId = scopedBotIdForHost(HOST_CONNECTING, 'bot-conn')
    const connectingBot = makeBot(connectingBotId, {
      name: 'Connecting Bot',
      handle: 'conn',
      status: 'idle',
      lastActivityAt: 5_000,
    })

    const offlineBackup: SyncedRemoteBotBackup = {
      id: 'bot-backup-only',
      name: 'Cold Offline Bot',
      handle: 'coldbot',
      description: '',
      avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      syncMode: 'single_host',
      homeHostId: HOST_OFFLINE,
      homeHostName: 'Lab Mac',
      homeDeviceId: 'dev-lab',
      updatedAt: 4_000,
    }

    const hosts: ProjectMenuHost[] = [
      { id: HOST_ONLINE, connection: { state: 'online', peer: true, terminal: true } },
      { id: HOST_OFFLINE, connection: { state: 'offline' } },
      { id: HOST_CONNECTING, connection: { state: 'connecting' } },
    ]
    const byId: Record<string, BotView> = {
      [localPaused.id]: localPaused,
      [localIdleOlder.id]: localIdleOlder,
      [remoteOnlineRunning.id]: remoteOnlineRunning,
      [remoteOfflineNeeds.id]: remoteOfflineNeeds,
      [connectingBot.id]: connectingBot,
    }
    const homes: Record<string, string | null> = {
      [localPaused.id]: null,
      [localIdleOlder.id]: null,
      [remoteOnlineRunning.id]: HOST_ONLINE,
      [remoteOfflineNeeds.id]: HOST_OFFLINE,
      [connectingBot.id]: HOST_CONNECTING,
    }

    const targets = collectNewSessionBotTargets({
      byId,
      homes,
      hosts,
      remoteBotBackups: [offlineBackup],
    })

    // Priority order: needs_you > running > idle (by recency: 5000, 4000, 2000) > paused
    expect(targets.map((t) => ({ id: t.bot.id, homeHostId: t.homeHostId, away: t.away }))).toEqual([
      { id: remoteOfflineNeedsId, homeHostId: HOST_OFFLINE, away: true },
      { id: remoteOnlineRunningId, homeHostId: HOST_ONLINE, away: false },
      { id: connectingBotId, homeHostId: HOST_CONNECTING, away: false },
      {
        id: scopedBotIdForHost(HOST_OFFLINE, 'bot-backup-only'),
        homeHostId: HOST_OFFLINE,
        away: true,
      },
      { id: localIdleOlder.id, homeHostId: null, away: false },
      { id: localPaused.id, homeHostId: null, away: false },
    ])

    // Unknown remote host is treated as away; local host is never away
    expect(isBotHostAway(null, hosts)).toBe(false)
    expect(isBotHostAway(HOST_ONLINE, hosts)).toBe(false)
    expect(isBotHostAway(HOST_CONNECTING, hosts)).toBe(false)
    expect(isBotHostAway(HOST_OFFLINE, hosts)).toBe(true)
    expect(isBotHostAway('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', hosts)).toBe(true)

    expect(resolveBotHomeHost(remoteOnlineRunningId, {})).toBe(HOST_ONLINE)
    expect(resolveBotHomeHost('local-bot', { 'local-bot': null })).toBeNull()
  })

  it('matches search queries against Bot names, @handles, handles, host names, and projects while hiding MORE_BOTS', () => {
    const contains = (text: string, q: string) =>
      text.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase())
    const botById = new Map<string, Pick<BotView, 'name' | 'handle'>>([
      ['bot-ops', { name: 'Release Captain', handle: 'releasebot' }],
      [scopedBotIdForHost(HOST_ONLINE, 'bot-qa'), { name: 'QA Fox', handle: 'qafox' }],
    ])
    const botHostName = (id: string) => (id.includes(HOST_ONLINE) ? 'Studio Mac' : 'This computer')
    const projectSearchText = (value: string) =>
      value === NO_PROJECT ? 'No project' : value === '/repo/kettu' ? 'Kettu /repo/kettu' : value

    const match = (value: string, query: string) =>
      matchesProjectMenuItem({
        value,
        query,
        contains,
        botById,
        botHostName,
        projectSearchText,
      })

    // Bot name match
    expect(match(botItemValue('bot-ops'), 'captain')).toBe(true)
    // Bot @handle match (with and without leading @)
    expect(match(botItemValue('bot-ops'), '@releasebot')).toBe(true)
    expect(match(botItemValue('bot-ops'), 'releasebot')).toBe(true)
    // Remote Bot host name match
    expect(match(botItemValue(scopedBotIdForHost(HOST_ONLINE, 'bot-qa')), 'studio')).toBe(true)
    // Non-matching Bot
    expect(match(botItemValue('bot-ops'), 'qafox')).toBe(false)
    // Project still matches
    expect(match('/repo/kettu', 'kettu')).toBe(true)
    // Open project… stays pinned regardless of query
    expect(match(OPEN_PROJECT, 'zzzzz')).toBe(true)
    expect(match(`${OPEN_ON}${HOST_ONLINE}`, 'zzzzz')).toBe(true)
    // MORE_BOTS shows only when query is empty
    expect(match(MORE_BOTS, '')).toBe(true)
    expect(match(MORE_BOTS, '   ')).toBe(true)
    expect(match(MORE_BOTS, 'fox')).toBe(false)
  })
})
