import { describe, expect, it } from 'vitest'
import type { Project } from './agent-host'
import { DEFAULT_BOT_LIMITS, type BotView } from './bots'
import { scopedBotIdForHost } from './bot-sidebar-dedupe'
import type { SyncedRemoteBotBackup } from './config-sync'
import enSession from './locales/en/session.json'
import zhSession from './locales/zh-CN/session.json'
import {
  BOT_COLLAPSED_LIMIT,
  botItemValue,
  buildProjectGroups,
  collectNewSessionBotTargets,
  filterNewSessionBotTargets,
  isBotHostAway,
  isMoreBotsValue,
  matchesProjectMenuItem,
  MORE_BOTS,
  NO_PROJECT,
  OPEN_ON,
  OPEN_PROJECT,
  parseBotItemValue,
  resolveBotHomeHost,
  sortPinnedProjects,
  type ProjectMenuHost,
} from './new-session-targets'

const HOST_ONLINE = '0123456789abcdef0123456789abcdef'
const HOST_OFFLINE = 'fedcba9876543210fedcba9876543210'
const HOST_CONNECTING = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const hostOf = (path: string): string | null => {
  const match = /^kettu-host:([0-9a-f]{32}):/.exec(path)
  return match?.[1] ?? null
}

function makeProject(path: string, name: string, overrides: Partial<Project> = {}): Project {
  return {
    path,
    name,
    lastOpenedAt: 1_000,
    missing: false,
    ...overrides,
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

  it('places single-host and scoped pinned projects in a Pinned group before Recent and removes them from Recent', () => {
    const p1 = makeProject('/local/first', 'First', { pinnedAt: 300 })
    const p2 = makeProject('/local/second', 'Second', { pinnedAt: 100 })
    const p3 = makeProject('/local/third', 'Third', { pinnedAt: 100 })
    const r1 = makeProject('/local/recent-1', 'Recent One', { pinnedAt: null })
    const r2 = makeProject('/local/recent-2', 'Recent Two')

    // 0 pinned: Pinned group is hidden
    const nonePinned = buildProjectGroups([r1, r2], [], hostOf)
    expect(nonePinned.map((g) => g.value)).toEqual(['none', 'recent', 'open'])
    expect(nonePinned[1]!.items).toEqual(['/local/recent-1', '/local/recent-2'])

    // 1 pinned: Pinned group appears right after No project and before Recent, deduped from Recent
    const onePinned = buildProjectGroups([r1, p1, r2], [], hostOf)
    expect(onePinned.map((g) => g.value)).toEqual(['none', 'pinned', 'recent', 'open'])
    expect(onePinned[1]!.items).toEqual(['/local/first'])
    expect(onePinned[2]!.items).toEqual(['/local/recent-1', '/local/recent-2'])

    // Several pinned without custom order: sorted by pinnedAt ascending, then path tie-breaker
    const severalDefault = buildProjectGroups([r1, p1, r2, p3, p2], [], hostOf, null)
    expect(severalDefault.map((g) => g.value)).toEqual(['none', 'pinned', 'recent', 'open'])
    expect(severalDefault[1]!.items).toEqual(['/local/second', '/local/third', '/local/first'])
    expect(severalDefault[2]!.items).toEqual(['/local/recent-1', '/local/recent-2'])

    // Several pinned WITH custom sidebar pinnedOrder: custom order first (ignoring non-project,
    // stale, unpinned, and duplicate keys), then unlisted newly pinned projects by pinnedAt asc
    const customOrder = [
      'no-project',
      '/local/first',
      '/local/recent-1',
      '/local/stale',
      '/local/third',
      '/local/first',
    ]
    const severalOrdered = buildProjectGroups([r1, p1, r2, p3, p2], [], hostOf, null, {
      pinnedOrder: customOrder,
    })
    expect(severalOrdered.map((g) => g.value)).toEqual(['none', 'pinned', 'recent', 'open'])
    expect(severalOrdered[1]!.items).toEqual(['/local/first', '/local/third', '/local/second'])
    expect(severalOrdered[2]!.items).toEqual(['/local/recent-1', '/local/recent-2'])
    expect(sortPinnedProjects([p1, p3, p2], customOrder).map((p) => p.path)).toEqual([
      '/local/first',
      '/local/third',
      '/local/second',
    ])

    // All projects pinned: Pinned shows and empty Recent is omitted in both unscoped and scoped
    expect(buildProjectGroups([p1, p2], [], hostOf).map((g) => g.value)).toEqual([
      'none',
      'pinned',
      'open',
    ])
    expect(buildProjectGroups([p1, p2], [], hostOf, null).map((g) => g.value)).toEqual([
      'none',
      'pinned',
      'open',
    ])

    // 0 projects total: neither Pinned nor Recent is emitted
    expect(buildProjectGroups([], [], hostOf).map((g) => g.value)).toEqual(['none', 'open'])
    expect(buildProjectGroups([], [], hostOf, null).map((g) => g.value)).toEqual(['none', 'open'])
  })

  it('orders pinned projects first in pinned order inside each host group in multi-host mode', () => {
    const hosts: ProjectMenuHost[] = [
      { id: HOST_ONLINE, connection: { state: 'online', peer: true, terminal: true } },
      { id: HOST_OFFLINE, connection: { state: 'offline' } },
    ]
    const localRecent1 = makeProject('/local/r1', 'Local Recent 1')
    const localPinLate = makeProject('/local/p-late', 'Local Pin Late', { pinnedAt: 500 })
    const localRecent2 = makeProject('/local/r2', 'Local Recent 2', { pinnedAt: null })
    const localPinEarly = makeProject('/local/p-early', 'Local Pin Early', { pinnedAt: 100 })

    const remoteA = makeProject(`kettu-host:${HOST_ONLINE}:/srv/a`, 'Srv A', { pinnedAt: 200 })
    const remoteRecent = makeProject(`kettu-host:${HOST_ONLINE}:/srv/recent`, 'Srv Recent')
    const remoteB = makeProject(`kettu-host:${HOST_ONLINE}:/srv/b`, 'Srv B', { pinnedAt: 400 })
    const offlineOnlyUnpinned = makeProject(`kettu-host:${HOST_OFFLINE}:/box/u`, 'Offline Unpinned')

    const projects = [
      localRecent1,
      localPinLate,
      localRecent2,
      localPinEarly,
      remoteRecent,
      remoteA,
      remoteB,
      offlineOnlyUnpinned,
    ]
    const pinnedOrder = [
      `kettu-host:${HOST_ONLINE}:/srv/b`,
      '/local/p-late',
      'no-project',
      `kettu-host:${HOST_ONLINE}:/srv/a`,
    ]

    const groups = buildProjectGroups(projects, hosts, hostOf, undefined, { pinnedOrder })
    // No standalone Pinned group in multi-host mode
    expect(groups.map((g) => g.value)).toEqual([
      'none',
      'host:',
      `host:${HOST_ONLINE}`,
      `host:${HOST_OFFLINE}`,
      'open',
    ])
    // Local host: custom-ordered pin -> unlisted pin -> unpinned in original order
    expect(groups[1]!.items).toEqual(['/local/p-late', '/local/p-early', '/local/r1', '/local/r2'])
    // Remote online host: custom-ordered pins (/srv/b before /srv/a) -> unpinned
    expect(groups[2]!.items).toEqual([
      `kettu-host:${HOST_ONLINE}:/srv/b`,
      `kettu-host:${HOST_ONLINE}:/srv/a`,
      `kettu-host:${HOST_ONLINE}:/srv/recent`,
    ])
    // Remote offline host with no pinned projects keeps its order
    expect(groups[3]!.items).toEqual([`kettu-host:${HOST_OFFLINE}:/box/u`])

    // Scoped to a specific remote host shows Pinned then Recent for that host alone
    const scopedRemote = buildProjectGroups(projects, hosts, hostOf, HOST_ONLINE, { pinnedOrder })
    expect(scopedRemote.map((g) => g.value)).toEqual(['none', 'pinned', 'recent', 'open'])
    expect(scopedRemote[1]!.items).toEqual([
      `kettu-host:${HOST_ONLINE}:/srv/b`,
      `kettu-host:${HOST_ONLINE}:/srv/a`,
    ])
    expect(scopedRemote[2]!.items).toEqual([`kettu-host:${HOST_ONLINE}:/srv/recent`])
  })

  it('keeps Pinned group compatible with the Bot group across single-host, scoped, and multi-host modes', () => {
    const hosts: ProjectMenuHost[] = [
      { id: HOST_ONLINE, connection: { state: 'online', peer: true, terminal: true } },
    ]
    const localPinned = makeProject('/local/core', 'Core', { pinnedAt: 100 })
    const localRecent = makeProject('/local/scratch', 'Scratch')
    const remotePinned = makeProject(`kettu-host:${HOST_ONLINE}:/srv/api`, 'API', { pinnedAt: 200 })
    const remoteRecent = makeProject(`kettu-host:${HOST_ONLINE}:/srv/web`, 'Web')
    const bots = Array.from({ length: 6 }, (_, idx) => makeBot(`bot-${idx + 1}`))

    // Scoped local with pinned + recent + collapsed Bots
    const scoped = buildProjectGroups(
      [localRecent, localPinned, remotePinned],
      hosts,
      hostOf,
      null,
      { bots, botsExpanded: false },
    )
    expect(scoped.map((g) => g.value)).toEqual(['none', 'pinned', 'recent', 'bots', 'open'])
    expect(scoped[1]!.items).toEqual(['/local/core'])
    expect(scoped[2]!.items).toEqual(['/local/scratch'])
    expect(scoped[3]!.items).toEqual([
      ...bots.slice(0, 5).map((b) => botItemValue(b.id)),
      MORE_BOTS,
    ])

    // Scoped local with all projects pinned + expanded Bots (empty Recent omitted)
    const allPinned = buildProjectGroups([localPinned], hosts, hostOf, null, {
      bots,
      botsExpanded: true,
    })
    expect(allPinned.map((g) => g.value)).toEqual(['none', 'pinned', 'bots', 'open'])
    expect(allPinned[2]!.items).toEqual(bots.map((b) => botItemValue(b.id)))

    // Multi-host with pinned projects + Bots
    const multi = buildProjectGroups(
      [localRecent, localPinned, remoteRecent, remotePinned],
      hosts,
      hostOf,
      undefined,
      { bots: bots.slice(0, 2) },
    )
    expect(multi.map((g) => g.value)).toEqual([
      'none',
      'host:',
      `host:${HOST_ONLINE}`,
      'bots',
      'open',
    ])
    expect(multi[1]!.items).toEqual(['/local/core', '/local/scratch'])
    expect(multi[2]!.items).toEqual([
      `kettu-host:${HOST_ONLINE}:/srv/api`,
      `kettu-host:${HOST_ONLINE}:/srv/web`,
    ])
  })

  it('ranks pinned projects before unpinned projects among equal search matches in single-host and multi-host modes', () => {
    const hosts: ProjectMenuHost[] = [
      { id: HOST_ONLINE, connection: { state: 'online', peer: true, terminal: true } },
    ]
    const projects = [
      makeProject('/local/app-recent', 'App Recent'),
      makeProject('/local/app-pinned-2', 'App Pinned Two', { pinnedAt: 200 }),
      makeProject('/local/app-pinned-1', 'App Pinned One', { pinnedAt: 100 }),
      makeProject('/local/other', 'Other'),
      makeProject(`kettu-host:${HOST_ONLINE}:/srv/app-recent`, 'Srv App Recent'),
      makeProject(`kettu-host:${HOST_ONLINE}:/srv/app-pinned`, 'Srv App Pinned', { pinnedAt: 50 }),
    ]
    const names = new Map(projects.map((p) => [p.path, p.name]))
    const contains = (text: string, q: string) =>
      text.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase())
    const filterGroups = (groups: ReturnType<typeof buildProjectGroups>, query: string) =>
      groups
        .map((group) => ({
          ...group,
          items: group.items.filter((value) =>
            matchesProjectMenuItem({
              value,
              query,
              contains,
              botById: new Map(),
              projectSearchText: (v) =>
                v === NO_PROJECT ? 'No project' : `${names.get(v) ?? ''} ${v}`,
            }),
          ),
        }))
        .filter((group) => group.items.length > 0)

    // Single-host scoped search for "app": Pinned group precedes Recent group
    const scopedGroups = buildProjectGroups(projects, hosts, hostOf, null)
    const scopedMatched = filterGroups(scopedGroups, 'app')
    expect(scopedMatched.map((g) => g.value)).toEqual(['pinned', 'recent', 'open'])
    expect(scopedMatched[0]!.items).toEqual(['/local/app-pinned-1', '/local/app-pinned-2'])
    expect(scopedMatched[1]!.items).toEqual(['/local/app-recent'])

    // Search matching only an unpinned project omits the Pinned group
    const recentOnly = filterGroups(scopedGroups, 'other')
    expect(recentOnly.map((g) => g.value)).toEqual(['recent', 'open'])
    expect(recentOnly[0]!.items).toEqual(['/local/other'])

    // Multi-host search for "app": pinned projects appear before unpinned within each host group
    const multiGroups = buildProjectGroups(projects, hosts, hostOf)
    const multiMatched = filterGroups(multiGroups, 'app')
    expect(multiMatched.map((g) => g.value)).toEqual(['host:', `host:${HOST_ONLINE}`, 'open'])
    expect(multiMatched[0]!.items).toEqual([
      '/local/app-pinned-1',
      '/local/app-pinned-2',
      '/local/app-recent',
    ])
    expect(multiMatched[1]!.items).toEqual([
      `kettu-host:${HOST_ONLINE}:/srv/app-pinned`,
      `kettu-host:${HOST_ONLINE}:/srv/app-recent`,
    ])
  })

  it('lists globally pinned (sidebar) projects before computer-pinned projects in New session picker', () => {
    const ordered = sortPinnedProjects([
      makeProject('/local/host-pin', 'Host Pin', { pinnedAt: 100 }),
      makeProject('/local/global-pin', 'Global Pin', { pinnedAt: 200, pinScope: 'sidebar' }),
    ])
    expect(ordered.map((p) => p.path)).toEqual(['/local/global-pin', '/local/host-pin'])
  })

  it('defines matching en and zh-CN locale labels for the Pinned project group', () => {
    expect(enSession.newSession.pinned).toBe('Pinned')
    expect(zhSession.newSession.pinned).toBe('已置顶')
  })

  it('hides idle paused Bots when browsing New session picker, but keeps waiting/finishing Bots and shows all paused Bots while searching', () => {
    const active = makeBot('active', { status: 'idle', paused: false })
    const pausedIdle = makeBot('paused-idle', { status: 'paused', paused: true })
    const pausedWaiting = makeBot('paused-waiting', {
      status: 'needs_you',
      paused: true,
      needsYouCount: 1,
    })
    const pausedFinishing = makeBot('paused-finishing', {
      status: 'running',
      paused: true,
      activeCount: 1,
    })
    const targets = [active, pausedIdle, pausedWaiting, pausedFinishing].map((bot) => ({
      bot,
      homeHostId: null,
      away: false,
    }))

    expect(
      filterNewSessionBotTargets(targets, { hidePaused: false, searching: false }).map(
        (t) => t.bot.id,
      ),
    ).toEqual(['active', 'paused-idle', 'paused-waiting', 'paused-finishing'])

    expect(
      filterNewSessionBotTargets(targets, { hidePaused: true, searching: false }).map(
        (t) => t.bot.id,
      ),
    ).toEqual(['active', 'paused-waiting', 'paused-finishing'])

    // Searching always finds paused Bots even when hidePaused is enabled.
    expect(
      filterNewSessionBotTargets(targets, { hidePaused: true, searching: true }).map(
        (t) => t.bot.id,
      ),
    ).toEqual(['active', 'paused-idle', 'paused-waiting', 'paused-finishing'])
  })
})
