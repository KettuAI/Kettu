import { describe, expect, it } from 'vitest'
import {
  botsWithTool,
  botToolOf,
  carriesTool,
  changeBotTools,
  normalizeBotTools,
  parseBotToolSet,
  resolveBotTools,
  storedBotTools,
  syncBotTools,
  syncedBotTools,
  turnedOnForBots,
  uninstalledWith,
  type BotToolFields,
  type BotToolItem,
} from './bot-tools'
import type { MarketServer, MarketSkill } from './marketplace'

const skill = (id: string, over: Partial<MarketSkill> = {}): MarketSkill =>
  ({ id, name: id, source: 'catalog', origin: '', agents: 'all', on: true, ...over }) as MarketSkill
const server = (id: string, over: Partial<MarketServer> = {}): MarketServer =>
  ({
    id,
    name: id,
    title: id,
    source: 'registry',
    agents: 'all',
    on: true,
    ...over,
  }) as MarketServer
const item = (id: string, over: Partial<BotToolItem> = {}): BotToolItem => ({
  kind: 'skill',
  id,
  name: id,
  source: 'catalog',
  ...over,
})

describe('what a session carries', () => {
  const library = {
    skills: [skill('everyone'), skill('chosen', { agents: [] }), skill('off', { on: false })],
    mcp: [
      server('one-agent', { agents: ['codex'] }),
      server('one-project', { projects: { mode: 'only', paths: ['/a'] } }),
    ],
  }
  const carried = (items: BotToolItem[] | null, installed: boolean, project = '/b') => {
    const carry = items && resolveBotTools({ items, installed }, library)
    return [
      ...library.skills.filter((s) => carriesTool('skill', s, carry, 'claude-code')),
      ...library.mcp.filter((s) => carriesTool('mcp', s, carry, 'claude-code', project)),
    ].map((kept) => kept.id)
  }

  it('gives an ordinary session what is for all of them, and never what is a Bot’s', () => {
    expect(carried(null, true)).toEqual(['everyone'])
    expect(carried(null, true, '/a')).toEqual(['everyone', 'one-project'])
  })

  it('adds the list whatever agent and project its items are for, and keeps one that is off out', () => {
    const list = [
      item('chosen'),
      item('off'),
      item('one-agent', { kind: 'mcp', source: 'registry' }),
      item('one-project', { kind: 'mcp', source: 'registry' }),
    ]
    expect(carried(list, true)).toEqual(['everyone', 'chosen', 'one-agent', 'one-project'])
    expect(carried(list, false)).toEqual(['chosen', 'one-agent', 'one-project'])
    expect(carried([], false)).toEqual([])
  })

  it('finds an item of another computer by source and name, and names the ones missing', () => {
    const carry = resolveBotTools(
      {
        items: [
          item('elsewhere:1', { name: 'chosen' }),
          item('chosen', { source: 'kettu', id: 'x' }),
        ],
        installed: true,
      },
      library,
    )
    expect([...carry.skills]).toEqual(['chosen'])
    expect(carry.missing.map((missing) => missing.id)).toEqual(['x'])
  })
})

describe('what a Bot stores', () => {
  it('reads a Bot from before as an empty list with the switch on, and leaves no trace of that', () => {
    expect(storedBotTools({})).toEqual({})
    expect(storedBotTools({ ownTools: [], installedTools: true })).toEqual({})
    // The fields of a removed feature share nothing with these.
    expect(storedBotTools({ skills: ['pdf'], mcp: ['exa'] } as never)).toEqual({})
    expect(normalizeBotTools([null, { kind: 'plugin', id: 'a' }, item('a'), item('a')])).toEqual([
      item('a'),
    ])
  })

  it('changes item by item', () => {
    const bot: BotToolFields = { ownTools: [item('a'), item('b')] }
    changeBotTools(bot, { toolsEdit: { put: [item('c')], remove: [{ kind: 'skill', id: 'a' }] } })
    expect(bot).toEqual({ ownTools: [item('b'), item('c')] })
    changeBotTools(bot, { installedTools: false })
    expect(bot.installedTools).toBe(false)
    changeBotTools(bot, { installedTools: true })
    expect(bot).toEqual({ ownTools: [item('b'), item('c')] })
  })

  it('syncs both fields, and an older Kettu’s copy without them changes neither', () => {
    const bot: BotToolFields = { ownTools: [item('a')], installedTools: false }
    const copy: BotToolFields = {}
    syncBotTools(copy, syncedBotTools(bot))
    expect(copy).toEqual(bot)
    syncBotTools(copy, {})
    expect(copy).toEqual(bot)
    syncBotTools(copy, syncedBotTools({}))
    expect(copy).toEqual({})
  })

  it('refuses a set that is not one', () => {
    expect(parseBotToolSet({ items: [item('a')], installed: false })).toEqual({
      items: [item('a')],
      installed: false,
    })
    expect(parseBotToolSet({ items: [] })).toBeUndefined()
    expect(parseBotToolSet('all')).toBeUndefined()
  })
})

describe('what leaves the computer with a Bot', () => {
  const library = {
    skills: [
      skill('alone', { agents: [] }),
      skill('shared', { agents: [] }),
      skill('everyone'),
      skill('written', { agents: [], source: 'local' }),
    ],
    mcp: [server('typed', { agents: [], source: 'manual' })],
  }
  const items = [
    item('alone'),
    item('shared'),
    item('everyone', { via: 'computer' }),
    item('written', { source: 'local', via: 'self' }),
    item('typed', { kind: 'mcp', source: 'manual' }),
  ]
  const others = [{ ownTools: [item('shared')] }]

  it('is what no other Bot and no ordinary session has, but never the only copy of a skill', () => {
    const ids = (files?: boolean) =>
      uninstalledWith(items, library, others, files).map((gone) => gone.id)
    expect(ids()).toEqual(['alone', 'typed'])
    expect(ids(true)).toEqual(['alone', 'written', 'typed'])
  })

  it('turns on an item that is off for its Bots alone', () => {
    const off = skill('off', { on: false })
    expect(turnedOnForBots([item('off')], [off, skill('on')])).toEqual([
      { ...off, on: true, agents: [] },
    ])
  })

  it('names the Bots that have an item', () => {
    const bots = [{ id: 'a', ownTools: [item('alone')] }, { id: 'b' }]
    expect(botsWithTool(bots, 'skill', library.skills[0]!).map((bot) => bot.id)).toEqual(['a'])
    expect(botToolOf('skill', library.skills[0]!, 'self')).toMatchObject({ via: 'self' })
  })
})
