import { describe, expect, it } from 'vitest'
import {
  resolveRoutineBot,
  routineBelongsToBot,
  routineBotHostsToLoad,
  scopedRoutineBotId,
} from './routine-bot'

interface StubBot {
  id: string
  name: string
  handle: string
}

const WSL = 'wsl'
const OTHER = 'remote-other'

function makeBot(hostId: string | null, rawId: string, name: string, handle = 'bot'): StubBot {
  return {
    id: hostId === null ? rawId : `kettu-host:${hostId}:${rawId}`,
    name,
    handle,
  }
}

describe('scopedRoutineBotId', () => {
  it('scopes bare local and remote Bot IDs to the routine host', () => {
    expect(scopedRoutineBotId(null, 'bot-1')).toBe('bot-1')
    expect(scopedRoutineBotId(WSL, 'bot-1')).toBe('kettu-host:wsl:bot-1')
  })

  it('keeps matching host-qualified Bot IDs idempotent (including nested same-host prefixes)', () => {
    expect(scopedRoutineBotId(WSL, 'kettu-host:wsl:bot-1')).toBe('kettu-host:wsl:bot-1')
    expect(scopedRoutineBotId(WSL, 'kettu-host:wsl:kettu-host:wsl:bot-1')).toBe(
      'kettu-host:wsl:bot-1',
    )
  })

  it('rejects empty, malformed, and cross-host Bot IDs without stripping foreign prefixes', () => {
    expect(scopedRoutineBotId(null, null)).toBeNull()
    expect(scopedRoutineBotId(null, undefined)).toBeNull()
    expect(scopedRoutineBotId(null, '')).toBeNull()
    expect(scopedRoutineBotId(null, 'kettu-host:wsl:bot-1')).toBeNull()
    expect(scopedRoutineBotId(WSL, 'kettu-host:remote-other:bot-1')).toBeNull()
    expect(scopedRoutineBotId(WSL, 'kettu-host:wsl:kettu-host:remote-other:bot-1')).toBeNull()
    expect(scopedRoutineBotId(WSL, 'kettu-host:')).toBeNull()
    expect(scopedRoutineBotId(WSL, 'kettu-host:wsl:')).toBeNull()
    expect(scopedRoutineBotId(null, 'kettu-host:malformed')).toBeNull()
  })
})

describe('routineBelongsToBot', () => {
  it('matches raw and qualified routine botIds strictly on the same host', () => {
    expect(routineBelongsToBot(null, 'bot-1', null, 'bot-1')).toBe(true)
    expect(routineBelongsToBot(WSL, 'bot-1', WSL, 'kettu-host:wsl:bot-1')).toBe(true)
    expect(routineBelongsToBot(WSL, 'kettu-host:wsl:bot-1', WSL, 'kettu-host:wsl:bot-1')).toBe(true)
    expect(routineBelongsToBot(WSL, 'kettu-host:wsl:bot-1', WSL, 'bot-1')).toBe(true)
  })

  it('never matches across different hosts even when raw Bot IDs are identical', () => {
    expect(routineBelongsToBot(WSL, 'bot-1', null, 'bot-1')).toBe(false)
    expect(routineBelongsToBot(null, 'bot-1', WSL, 'kettu-host:wsl:bot-1')).toBe(false)
    expect(routineBelongsToBot(WSL, 'kettu-host:remote-other:bot-1', WSL, 'bot-1')).toBe(false)
    expect(routineBelongsToBot(WSL, null, WSL, 'bot-1')).toBe(false)
  })
})

describe('resolveRoutineBot', () => {
  it('resolves a local routine bound to a local Bot with missingBot = false', () => {
    const localBot = makeBot(null, 'bot-1', 'Local Fox', 'fox')
    const result = resolveRoutineBot({
      hostId: null,
      botId: 'bot-1',
      byId: { [localBot.id]: localBot },
      homes: { [localBot.id]: null },
      botsLoaded: true,
    })
    expect(result).toEqual({
      status: 'resolved',
      bot: localBot,
      scopedBotId: 'bot-1',
      missingBot: false,
    })
  })

  it('resolves a remote routine on WSL bound to a WSL Bot for both raw and qualified botIds', () => {
    const localBot = makeBot(null, 'bot-1', 'Local Fox', 'fox')
    const wslBot = makeBot(WSL, 'bot-1', 'WSL Fox', 'wsl-fox')
    const byId = { [localBot.id]: localBot, [wslBot.id]: wslBot }
    const homes = { [localBot.id]: null, [wslBot.id]: WSL }

    const fromRaw = resolveRoutineBot({
      hostId: WSL,
      botId: 'bot-1',
      byId,
      homes,
      botsLoaded: true,
    })
    expect(fromRaw).toEqual({
      status: 'resolved',
      bot: wslBot,
      scopedBotId: 'kettu-host:wsl:bot-1',
      missingBot: false,
    })

    const fromQualified = resolveRoutineBot({
      hostId: WSL,
      botId: 'kettu-host:wsl:bot-1',
      byId,
      homes,
      botsLoaded: true,
    })
    expect(fromQualified).toEqual({
      status: 'resolved',
      bot: wslBot,
      scopedBotId: 'kettu-host:wsl:bot-1',
      missingBot: false,
    })
  })

  it('never conflates a local Bot with a remote routine when the Bot only exists locally', () => {
    const localBot = makeBot(null, 'bot-1', 'Local Only', 'local')
    const byId = { [localBot.id]: localBot }
    const homes = { [localBot.id]: null }

    const rawResult = resolveRoutineBot({
      hostId: WSL,
      botId: 'bot-1',
      byId,
      homes,
      botsLoaded: true,
    })
    expect(rawResult).toEqual({
      status: 'missing',
      bot: null,
      scopedBotId: 'kettu-host:wsl:bot-1',
      missingBot: true,
    })

    const qualifiedResult = resolveRoutineBot({
      hostId: WSL,
      botId: 'kettu-host:wsl:bot-1',
      byId,
      homes,
      botsLoaded: true,
    })
    expect(qualifiedResult).toEqual({
      status: 'missing',
      bot: null,
      scopedBotId: 'kettu-host:wsl:bot-1',
      missingBot: true,
    })
  })

  it('rejects cross-host qualified botIds on both local and remote routines without matching same raw ID', () => {
    const localBot = makeBot(null, 'bot-1', 'Local Fox', 'fox')
    const wslBot = makeBot(WSL, 'bot-1', 'WSL Fox', 'wsl-fox')
    const byId = { [localBot.id]: localBot, [wslBot.id]: wslBot }
    const homes = { [localBot.id]: null, [wslBot.id]: WSL }

    expect(
      resolveRoutineBot({
        hostId: null,
        botId: 'kettu-host:wsl:bot-1',
        byId,
        homes,
        botsLoaded: true,
      }),
    ).toEqual({
      status: 'missing',
      bot: null,
      scopedBotId: null,
      missingBot: true,
    })

    expect(
      resolveRoutineBot({
        hostId: WSL,
        botId: `kettu-host:${OTHER}:bot-1`,
        byId,
        homes,
        botsLoaded: true,
      }),
    ).toEqual({
      status: 'missing',
      bot: null,
      scopedBotId: null,
      missingBot: true,
    })
  })

  it('verifies homes ownership and rejects mismatched home entries', () => {
    const misHomed = makeBot(null, 'bot-1', 'Mis-homed', 'bad')
    expect(
      resolveRoutineBot({
        hostId: null,
        botId: 'bot-1',
        byId: { [misHomed.id]: misHomed },
        homes: { [misHomed.id]: WSL },
        botsLoaded: true,
      }),
    ).toEqual({
      status: 'missing',
      bot: null,
      scopedBotId: 'bot-1',
      missingBot: true,
    })
  })

  it('avoids false missingBot while remote host Bots have not finished loading, are reloading, or failed to load', () => {
    const unloaded = resolveRoutineBot({
      hostId: WSL,
      botId: 'kettu-host:wsl:bot-1',
      byId: {},
      homes: {},
      botsLoaded: false,
    })
    expect(unloaded).toEqual({
      status: 'loading',
      bot: null,
      scopedBotId: 'kettu-host:wsl:bot-1',
      missingBot: false,
    })

    const reloadingOnReconnect = resolveRoutineBot({
      hostId: WSL,
      botId: 'kettu-host:wsl:bot-new',
      byId: {},
      homes: {},
      botsLoaded: true,
      botsLoading: true,
    })
    expect(reloadingOnReconnect).toEqual({
      status: 'loading',
      bot: null,
      scopedBotId: 'kettu-host:wsl:bot-new',
      missingBot: false,
    })

    const loadFailed = resolveRoutineBot({
      hostId: WSL,
      botId: 'kettu-host:wsl:bot-1',
      byId: {},
      homes: {},
      botsLoaded: true,
      botsError: true,
    })
    expect(loadFailed).toEqual({
      status: 'loading',
      bot: null,
      scopedBotId: 'kettu-host:wsl:bot-1',
      missingBot: false,
    })
  })

  it('handles offline remote hosts cleanly: resolves cached Bot if present and avoids false missingBot if absent', () => {
    const wslBot = makeBot(WSL, 'bot-1', 'Cached WSL Bot', 'wsl')

    expect(
      resolveRoutineBot({
        hostId: WSL,
        botId: 'kettu-host:wsl:bot-1',
        byId: { [wslBot.id]: wslBot },
        homes: { [wslBot.id]: WSL },
        botsLoaded: true,
        hostOffline: true,
      }),
    ).toEqual({
      status: 'resolved',
      bot: wslBot,
      scopedBotId: 'kettu-host:wsl:bot-1',
      missingBot: false,
    })

    expect(
      resolveRoutineBot({
        hostId: WSL,
        botId: 'kettu-host:wsl:bot-uncached',
        byId: {},
        homes: {},
        botsLoaded: false,
        hostOffline: true,
      }),
    ).toEqual({
      status: 'offline',
      bot: null,
      scopedBotId: 'kettu-host:wsl:bot-uncached',
      missingBot: false,
    })

    expect(
      resolveRoutineBot({
        hostId: WSL,
        botId: 'kettu-host:wsl:bot-uncached',
        byId: {},
        homes: {},
        botsLoaded: true,
        hostOffline: true,
      }),
    ).toEqual({
      status: 'offline',
      bot: null,
      scopedBotId: 'kettu-host:wsl:bot-uncached',
      missingBot: false,
    })
  })

  it('returns status none when routine has no bound Bot', () => {
    expect(
      resolveRoutineBot({
        hostId: WSL,
        botId: null,
        byId: {},
        botsLoaded: true,
      }),
    ).toEqual({
      status: 'none',
      bot: null,
      scopedBotId: null,
      missingBot: false,
    })
  })
})

describe('routineBotHostsToLoad', () => {
  it('collects online local and remote hosts for bot-bound routines while skipping offline, loaded, and in-flight hosts', () => {
    const hostMap: Record<string, string | null> = {
      'r-local': null,
      'r-wsl': WSL,
      'r-offline': 'offline-host',
      'r-loaded': 'loaded-host',
      'r-loading': 'loading-host',
      'r-standalone': OTHER,
    }
    const targets = routineBotHostsToLoad({
      windowHostId: undefined,
      windowHostAway: false,
      routines: [
        { id: 'r-local', botId: 'bot-1' },
        { id: 'r-wsl', botId: 'kettu-host:wsl:bot-1' },
        { id: 'r-offline', botId: 'kettu-host:offline-host:bot-1' },
        { id: 'r-loaded', botId: 'kettu-host:loaded-host:bot-1' },
        { id: 'r-loading', botId: 'kettu-host:loading-host:bot-1' },
        { id: 'r-standalone', botId: null },
      ],
      hostOfRoutine: (id) => hostMap[id] ?? null,
      loadedHosts: { 'loaded-host': true },
      loadingHosts: { 'loading-host': true },
      isHostOffline: (id) => id === 'offline-host',
    })
    expect(targets).toEqual([null, WSL])
  })

  it('includes the narrowed online window host and excludes it when away', () => {
    expect(
      routineBotHostsToLoad({
        windowHostId: WSL,
        windowHostAway: false,
        routines: [],
        hostOfRoutine: () => null,
      }),
    ).toEqual([WSL])

    expect(
      routineBotHostsToLoad({
        windowHostId: WSL,
        windowHostAway: true,
        routines: [],
        hostOfRoutine: () => null,
      }),
    ).toEqual([])
  })
})
