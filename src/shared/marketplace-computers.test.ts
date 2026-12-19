import { describe, expect, it } from 'vitest'
import {
  beginThingAskBatch,
  buildMatrix,
  canRunOn,
  collectNeedsYou,
  countMatrix,
  countUpdates,
  createThingAskQueue,
  defaultPickedIds,
  defaultSetUpPicks,
  endThingAskBatch,
  enqueueThingAsk,
  finishThingAsk,
  missingOn,
  pickSetUpGap,
  resolveComputerChoices,
  shapeRailRow,
  shouldLandAfterPluginInstall,
  shouldStayAfterPluginAsk,
  summarizePresence,
  type ComputerFacts,
  type ComputerThing,
  type RailInput,
} from './marketplace-computers'

const MACBOOK: ComputerFacts = {
  id: null,
  name: 'MacBook Pro',
  platform: 'darwin',
  thisComputer: true,
  online: true,
  connecting: false,
  lastOnlineAt: null,
  desktop: true,
  owned: true,
}
const MINI: ComputerFacts = {
  id: 'mini',
  name: 'Mac mini',
  platform: 'darwin',
  thisComputer: false,
  online: true,
  connecting: false,
  lastOnlineAt: 1000,
  desktop: true,
  owned: true,
}
const BOX: ComputerFacts = {
  id: 'box',
  name: 'build-box',
  platform: 'linux',
  thisComputer: false,
  online: true,
  connecting: false,
  lastOnlineAt: 1000,
  desktop: false,
  owned: true,
}
const STUDIO: ComputerFacts = {
  id: 'studio',
  name: 'Studio PC',
  platform: 'win32',
  thisComputer: false,
  online: false,
  connecting: false,
  lastOnlineAt: 500,
  desktop: null,
  owned: true,
}
const ALL = [MACBOOK, MINI, BOX, STUDIO]

describe('resolveComputerChoices', () => {
  it('picks every online computer that runs the item and does not have it', () => {
    const choices = resolveComputerChoices(ALL, {}, new Set(['mini']))
    expect(defaultPickedIds(choices)).toEqual([null, 'box'])
    expect(choices.find((c) => c.id === 'mini')!.why).toEqual([{ kind: 'installed' }])
    expect(choices.find((c) => c.id === 'studio')!.why).toEqual([
      { kind: 'offline', lastOnlineAt: 500 },
    ])
  })

  it('greys a computer without the desktop app for a desktop-only item', () => {
    const choices = resolveComputerChoices(ALL, { desktopOnly: true }, new Set())
    const box = choices.find((c) => c.id === 'box')!
    expect(box.picked).toBe(false)
    expect(box.cannotRun).toBe(true)
    expect(box.why).toEqual([{ kind: 'needs-desktop' }])
    expect(defaultPickedIds(choices)).toEqual([null, 'mini'])
  })

  it('names the system when the item runs on others only, with the offline reason first', () => {
    const choices = resolveComputerChoices(
      ALL,
      { desktopOnly: true, platforms: ['darwin'] },
      new Set(),
    )
    expect(choices.find((c) => c.id === 'studio')!.why).toEqual([
      { kind: 'offline', lastOnlineAt: 500 },
      { kind: 'platform', platforms: ['darwin'] },
    ])
  })

  it('does not treat an unknown desktop state as a refusal', () => {
    expect(canRunOn({ ...MINI, desktop: null }, { desktopOnly: true })).toBe(true)
  })

  it('leaves out a computer that belongs to someone else and one still connecting', () => {
    const choices = resolveComputerChoices(
      [MACBOOK, { ...MINI, owned: false }, { ...BOX, online: false, connecting: true }],
      {},
      new Set(),
    )
    expect(defaultPickedIds(choices)).toEqual([null])
    expect(choices[1]!.why).toEqual([{ kind: 'not-yours' }])
    expect(choices[2]!.why).toEqual([{ kind: 'connecting' }])
  })

  it('offers only this computer for an item Kettu cannot put elsewhere from here', () => {
    const choices = resolveComputerChoices(ALL, { remoteInstallable: false }, new Set())
    expect(defaultPickedIds(choices)).toEqual([null])
    expect(choices.find((c) => c.id === 'mini')!.why).toEqual([{ kind: 'from-there' }])
  })

  it('greys an online computer the caller knows cannot take it, using the words the caller gives', () => {
    const conflicts = new Map([
      ['mini', 'Another skill is called that here'],
      ['studio', 'ignored while offline'],
    ])
    const choices = resolveComputerChoices(ALL, {}, new Set(), conflicts)
    expect(choices.find((c) => c.id === 'mini')!.why).toEqual([
      { kind: 'conflict', text: 'Another skill is called that here' },
    ])
    expect(choices.find((c) => c.id === 'studio')!.why).toEqual([
      { kind: 'offline', lastOnlineAt: 500 },
    ])
    expect(defaultPickedIds(choices)).toEqual([null, 'box'])
  })

  it('starts with one computer picked for an item that is set up one computer at a time', () => {
    const choices = resolveComputerChoices(ALL, { oneAtATime: true }, new Set())
    expect(defaultPickedIds(choices)).toEqual([null])
    expect(choices.find((c) => c.id === 'mini')!.why).toEqual([])
  })

  it('shows the installed reason, not the conflict, where the item is already there', () => {
    const conflicts = new Map([['mini', 'Another skill is called that here']])
    const choices = resolveComputerChoices(ALL, {}, new Set(['mini']), conflicts)
    expect(choices.find((c) => c.id === 'mini')!.why).toEqual([{ kind: 'installed' }])
  })
})

describe('summarizePresence', () => {
  it('counts the computers that run the item and belong to the person', () => {
    expect(summarizePresence(ALL, {}, new Set([null, 'mini']))).toEqual({
      installed: 2,
      total: 4,
      state: 'some',
    })
    expect(
      summarizePresence([MACBOOK, MINI, BOX], {}, new Set([null, 'mini', 'box'])),
    ).toMatchObject({ installed: 3, total: 3, state: 'all' })
  })

  it('leaves out the computers that cannot run it or belong to someone else', () => {
    expect(
      summarizePresence(
        [MACBOOK, MINI, BOX, { ...STUDIO, owned: false }],
        { desktopOnly: true },
        new Set([null]),
      ),
    ).toEqual({ installed: 1, total: 2, state: 'some' })
    expect(summarizePresence(ALL, {}, new Set())).toMatchObject({ state: 'none' })
  })
})

describe('shapeRailRow', () => {
  const base: RailInput = {
    installed: false,
    version: null,
    latest: null,
    account: null,
    failure: null,
    busy: false,
  }
  const row = (computer: ComputerFacts, input: Partial<RailInput>, item = {}, has = false) => {
    const choice = resolveComputerChoices([computer], item, new Set(has ? [computer.id] : []))[0]!
    return shapeRailRow(choice, computer, { ...base, ...input })
  }

  it('says how an installed copy is doing', () => {
    expect(row(MACBOOK, { installed: true, version: '2.4.1', account: 'alex' }, {}, true)).toEqual({
      kind: 'ready',
      version: '2.4.1',
      account: 'alex',
    })
    expect(row(MINI, { installed: true, version: '2.4.0', latest: '2.4.1' }, {}, true)).toEqual({
      kind: 'update',
      version: '2.4.0',
      latest: '2.4.1',
    })
  })

  it('puts a sign-in or a broken connection ahead of an update', () => {
    expect(
      row(
        MACBOOK,
        { installed: true, version: '2.4.0', latest: '2.4.1', attention: 'sign-in' },
        {},
        true,
      ),
    ).toEqual({ kind: 'attention', state: 'sign-in', version: '2.4.0' })
  })

  it('keeps a failure with its cause until the next try', () => {
    expect(row(BOX, { failure: { reason: 'cannot reach the server' } })).toEqual({
      kind: 'failed',
      reason: 'cannot reach the server',
    })
    expect(
      row(BOX, { failure: { reason: 'x' }, installed: true, version: '1' }, {}, true).kind,
    ).toBe('ready')
  })

  it('shows an offline computer as offline whether or not it has the item', () => {
    expect(row(STUDIO, {})).toEqual({
      kind: 'offline',
      installed: false,
      version: null,
      lastOnlineAt: 500,
    })
    expect(row(STUDIO, { installed: true, version: '1.0.0' }, {}, true)).toMatchObject({
      kind: 'offline',
      installed: true,
      version: '1.0.0',
    })
  })

  it('names why a computer cannot take the item', () => {
    expect(row(BOX, {}, { desktopOnly: true })).toEqual({
      kind: 'cannot',
      why: { kind: 'needs-desktop' },
    })
    expect(row(MINI, {})).toEqual({ kind: 'missing' })
    expect(row(MINI, { busy: true })).toEqual({ kind: 'busy' })
  })
})

function thing(
  partial: Partial<ComputerThing> & Pick<ComputerThing, 'key' | 'name'>,
): ComputerThing {
  return {
    kind: 'mcp',
    meta: '',
    state: 'ok',
    version: '1.0.0',
    portable: true,
    ...partial,
  }
}

describe('buildMatrix', () => {
  const island = thing({
    key: 'plugins:native:island',
    kind: 'plugins',
    name: 'Dynamic Island',
    desktopOnly: true,
    platforms: ['darwin'],
    remoteInstallable: false,
  })
  const github = thing({ key: 'mcp:registry:github', name: 'GitHub' })
  const linear = thing({ key: 'mcp:registry:linear', name: 'Linear', state: 'sign-in' })
  const local = thing({
    key: 'skills:local:abc',
    kind: 'skills',
    name: 'My notes',
    portable: false,
  })
  const byComputer = new Map<string | null, ComputerThing[]>([
    [null, [github, linear, island, local]],
    ['mini', [github]],
    ['box', []],
    ['studio', [{ ...github, state: 'ok' }]],
  ])

  it('groups by kind in a fixed order, sorted by name inside each', () => {
    const groups = buildMatrix(ALL, byComputer)
    expect(groups.map((g) => g.kind)).toEqual(['plugins', 'mcp', 'skills'])
    expect(groups[1]!.rows.map((r) => r.name)).toEqual(['GitHub', 'Linear'])
  })

  it('shows what each computer has: a plus, a dash or nothing', () => {
    const groups = buildMatrix(ALL, byComputer)
    const mcp = groups.find((g) => g.kind === 'mcp')!.rows
    const linearRow = mcp.find((r) => r.name === 'Linear')!
    expect(linearRow.cells.get(null)).toEqual({ kind: 'has', state: 'sign-in', version: '1.0.0' })
    expect(linearRow.cells.get('mini')).toEqual({ kind: 'add' })
    expect(linearRow.cells.get('box')).toEqual({ kind: 'add' })
    expect(linearRow.cells.get('studio')).toEqual({ kind: 'none' })

    const islandRow = groups.find((g) => g.kind === 'plugins')!.rows[0]!
    expect(islandRow.cells.get('mini')).toEqual({ kind: 'none' })
    expect(islandRow.cells.get('box')).toEqual({ kind: 'cannot' })
    expect(islandRow.cells.get('studio')).toEqual({ kind: 'cannot' })

    const localRow = groups.find((g) => g.kind === 'skills')!.rows[0]!
    expect(localRow.cells.get('mini')).toEqual({ kind: 'none' })
  })

  it('keeps the copy on an offline computer and never offers it a plus', () => {
    const groups = buildMatrix(ALL, byComputer)
    const githubRow = groups.find((g) => g.kind === 'mcp')!.rows[0]!
    expect(githubRow.cells.get('studio')).toMatchObject({ kind: 'has' })
    expect(githubRow.cells.get('box')).toEqual({ kind: 'add' })
  })

  it('counts things once however many computers hold them', () => {
    expect(countMatrix(buildMatrix(ALL, byComputer), ALL)).toEqual({ things: 4, computers: 4 })
  })
})

describe('countUpdates', () => {
  it('counts the copies with an update on computers that are online', () => {
    const outdated = thing({ key: 'mcp:a', name: 'A', state: 'update' })
    const groups = buildMatrix(
      ALL,
      new Map([
        [null, [outdated, thing({ key: 'skills:b', kind: 'skills', name: 'B', state: 'update' })]],
        ['mini', [outdated]],
        ['box', [thing({ key: 'mcp:a', name: 'A' })]],
        ['studio', [outdated]],
      ]),
    )
    // The copy on Studio PC is out of date too, but that computer is away.
    expect(countUpdates(groups, ALL)).toBe(3)
  })
})

describe('collectNeedsYou', () => {
  const linear = thing({ key: 'mcp:linear', name: 'Linear', meta: 'Linear', state: 'sign-in' })
  const github = thing({ key: 'mcp:github', name: 'GitHub', meta: 'GitHub' })
  const things = new Map<string | null, ComputerThing[]>([
    [null, [linear, thing({ key: 'skills:pdf', kind: 'skills', name: 'PDF', state: 'update' })]],
    ['mini', [{ ...github, state: 'failed' }]],
    ['box', []],
    ['studio', [{ ...linear, state: 'failed' }]],
  ])
  const failure = (hostId: string | null, key: string) => ({
    hostId,
    key,
    kind: 'mcp' as const,
    name: 'GitHub',
    meta: 'GitHub',
    reason: 'cannot reach the server',
  })

  it('lists what is not working, each with its computer, in the order of the computers', () => {
    const items = collectNeedsYou(ALL, things, [failure('box', 'mcp:github')])
    expect(items.map((i) => [i.hostId, i.name, i.why, i.notInstalled])).toEqual([
      [null, 'Linear', 'sign-in', false],
      ['mini', 'GitHub', 'failed', false],
      ['box', 'GitHub', 'failed', true],
    ])
    expect(items[2]!.reason).toBe('cannot reach the server')
  })

  it('asks about a held update or a change of tools, not about a routine update', () => {
    const items = collectNeedsYou(
      [MACBOOK, MINI],
      new Map<string | null, ComputerThing[]>([
        [
          null,
          [
            thing({ key: 'mcp:a', name: 'A', state: 'review' }),
            thing({ key: 'skills:b', kind: 'skills', name: 'B', state: 'update' }),
          ],
        ],
        ['mini', []],
      ]),
      [],
    )
    expect(items.map((i) => [i.name, i.why])).toEqual([['A', 'review']])
  })

  it('leaves out a computer that is away, and a failure for what got installed since', () => {
    const items = collectNeedsYou(ALL, things, [
      failure('studio', 'mcp:github'),
      failure('mini', 'mcp:github'),
    ])
    expect(items.some((i) => i.hostId === 'studio')).toBe(false)
    expect(items.filter((i) => i.hostId === 'mini')).toHaveLength(1)
  })
})

describe('Set up like', () => {
  const telegram = thing({
    key: 'plugins:kettu:telegram',
    kind: 'plugins',
    name: 'Telegram Bot',
    ownToken: true,
  })
  const context7 = thing({ key: 'mcp:registry:context7', name: 'Context7' })
  const github = thing({ key: 'mcp:registry:github', name: 'GitHub' })
  const manual = thing({ key: 'mcp:manual:x', name: 'Mine', portable: false })
  const byComputer = new Map<string | null, ComputerThing[]>([
    [null, [telegram, context7, github, manual]],
    ['mini', [github]],
    ['box', [github, context7]],
    ['studio', []],
  ])

  it('lists what the other computer has that this one lacks and can take', () => {
    const missing = missingOn(byComputer.get(null)!, byComputer.get('mini')!, MINI)
    expect(missing.map((t) => t.name)).toEqual(['Telegram Bot', 'Context7'])
  })

  it('offers nothing to a computer that is offline or belongs to someone else', () => {
    expect(missingOn(byComputer.get(null)!, [], STUDIO)).toEqual([])
    expect(missingOn(byComputer.get(null)!, [], { ...MINI, owned: false })).toEqual([])
  })

  it('skips what the computer cannot run', () => {
    const island = thing({
      key: 'plugins:native:island',
      kind: 'plugins',
      name: 'Dynamic Island',
      desktopOnly: true,
      remoteInstallable: false,
    })
    expect(missingOn([island], [], BOX)).toEqual([])
    expect(missingOn([island], [], MINI)).toEqual([])
    expect(missingOn([island], [], MACBOOK)).toHaveLength(1)
  })

  it('picks the online computer missing the most from the richest one', () => {
    const gap = pickSetUpGap(ALL, byComputer)
    expect(gap?.to).toBe('mini')
    expect(gap?.from).toBeNull()
    expect(gap?.missing.map((t) => t.name)).toEqual(['Telegram Bot', 'Context7'])
  })

  it('finds no gap when every online computer has what the others have', () => {
    const same = new Map<string | null, ComputerThing[]>([
      [null, [github]],
      ['mini', [github]],
    ])
    expect(pickSetUpGap([MACBOOK, MINI], same)).toBeNull()
  })

  it('leaves a thing that needs its own token for the person to pick', () => {
    const missing = missingOn(byComputer.get(null)!, byComputer.get('mini')!, MINI)
    expect(defaultSetUpPicks(missing)).toEqual(['mcp:registry:context7'])
  })
})

describe('Set up like ask queue and plugin landing', () => {
  it('lands on the plugin page for non-queued single installs unless stay is requested', () => {
    expect(shouldLandAfterPluginInstall()).toBe(true)
    expect(shouldLandAfterPluginInstall(false)).toBe(true)
    expect(shouldLandAfterPluginInstall(() => false)).toBe(true)
    expect(shouldLandAfterPluginInstall(true)).toBe(false)
    expect(shouldLandAfterPluginInstall(() => true)).toBe(false)
  })

  it('stays on Installed while multi-plugin asks remain and lands only when the queue ends', () => {
    let queue = beginThingAskBatch(createThingAskQueue<{ kind: 'plugin' | 'mcp'; id: string }>())
    const first = enqueueThingAsk(queue, { kind: 'plugin', id: 'plugin-a' })
    queue = first.state
    const second = enqueueThingAsk(queue, { kind: 'plugin', id: 'plugin-b' })
    queue = second.state
    queue = endThingAskBatch(queue)

    expect(queue.entries.map((entry) => entry.value.id)).toEqual(['plugin-a', 'plugin-b'])

    // Installing the first plugin must stay so the second consent stays mounted.
    const stayForFirst = () => shouldStayAfterPluginAsk(queue, first.entry.id)
    expect(shouldLandAfterPluginInstall(stayForFirst)).toBe(false)

    // Finishing the first ask advances the queue head to the second plugin.
    queue = finishThingAsk(queue, first.entry.id)
    expect(queue.entries.map((entry) => entry.value.id)).toEqual(['plugin-b'])

    // Once the last queued plugin installs with no pending batch, landing is allowed.
    const stayForSecond = () => shouldStayAfterPluginAsk(queue, second.entry.id)
    expect(shouldLandAfterPluginInstall(stayForSecond)).toBe(true)
  })

  it('keeps the queue mounted when a plugin precedes an interactive MCP ask', () => {
    let queue = beginThingAskBatch(createThingAskQueue<{ kind: 'plugin' | 'mcp'; id: string }>())
    const plugin = enqueueThingAsk(queue, { kind: 'plugin', id: 'plugin-a' })
    queue = plugin.state
    const mcp = enqueueThingAsk(queue, { kind: 'mcp', id: 'linear' })
    queue = mcp.state
    queue = endThingAskBatch(queue)

    expect(shouldStayAfterPluginAsk(queue, plugin.entry.id)).toBe(true)
    queue = finishThingAsk(queue, plugin.entry.id)
    expect(queue.entries.map((entry) => entry.value)).toEqual([{ kind: 'mcp', id: 'linear' }])
  })

  it('lands when a plugin is the sole queued item or finishes after an earlier MCP ask', () => {
    let single = createThingAskQueue<{ kind: 'plugin' | 'mcp'; id: string }>()
    const only = enqueueThingAsk(single, { kind: 'plugin', id: 'plugin-solo' })
    single = only.state
    expect(shouldStayAfterPluginAsk(single, only.entry.id)).toBe(false)
    expect(
      shouldLandAfterPluginInstall(() => shouldStayAfterPluginAsk(single, only.entry.id)),
    ).toBe(true)

    let mixed = beginThingAskBatch(createThingAskQueue<{ kind: 'plugin' | 'mcp'; id: string }>())
    const mcp = enqueueThingAsk(mixed, { kind: 'mcp', id: 'linear' })
    mixed = mcp.state
    const plugin = enqueueThingAsk(mixed, { kind: 'plugin', id: 'plugin-last' })
    mixed = plugin.state
    mixed = endThingAskBatch(mixed)

    mixed = finishThingAsk(mixed, mcp.entry.id)
    expect(shouldStayAfterPluginAsk(mixed, plugin.entry.id)).toBe(false)
    expect(
      shouldLandAfterPluginInstall(() => shouldStayAfterPluginAsk(mixed, plugin.entry.id)),
    ).toBe(true)
  })

  it('stays while a batch is still enqueueing subsequent targets across async installs', () => {
    let queue = beginThingAskBatch(createThingAskQueue<string>())
    const first = enqueueThingAsk(queue, 'plugin-a')
    queue = first.state

    // Even when only one ask has been queued so far, an active batch may enqueue more after an
    // async non-interactive install finishes, so the first plugin must not unmount the queue.
    const landFirst = () =>
      shouldLandAfterPluginInstall(() => shouldStayAfterPluginAsk(queue, first.entry.id))
    expect(landFirst()).toBe(false)

    queue = finishThingAsk(queue, first.entry.id)
    expect(queue.entries).toEqual([])

    const second = enqueueThingAsk(queue, 'plugin-b')
    queue = second.state
    expect(shouldStayAfterPluginAsk(queue, second.entry.id)).toBe(true)

    queue = endThingAskBatch(queue)
    expect(shouldStayAfterPluginAsk(queue, second.entry.id)).toBe(false)
    expect(
      shouldLandAfterPluginInstall(() => shouldStayAfterPluginAsk(queue, second.entry.id)),
    ).toBe(true)
  })

  it('tracks nested batches safely and ignores duplicate finish calls', () => {
    let queue = createThingAskQueue<string>()
    expect(endThingAskBatch(queue)).toBe(queue)

    queue = beginThingAskBatch(beginThingAskBatch(queue))
    const item = enqueueThingAsk(queue, 'plugin-a')
    queue = item.state
    expect(queue.pendingBatches).toBe(2)

    queue = endThingAskBatch(queue)
    expect(shouldStayAfterPluginAsk(queue, item.entry.id)).toBe(true)

    queue = endThingAskBatch(queue)
    expect(shouldStayAfterPluginAsk(queue, item.entry.id)).toBe(false)

    const cleared = finishThingAsk(queue, item.entry.id)
    expect(cleared.entries).toEqual([])
    expect(finishThingAsk(cleared, item.entry.id)).toBe(cleared)
  })
})
