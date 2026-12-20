import { describe, expect, it } from 'vitest'
import {
  INITIAL_MARKETPLACE_COMPUTER_PICK,
  beginThingAskBatch,
  buildItemPresenceCounts,
  buildMatrix,
  buildPluginInstallRetry,
  canRunOn,
  collectNeedsYou,
  combinePluginInstallRetries,
  computeOnOtherComputers,
  countMatrix,
  countUpdates,
  createPluginRetryQueue,
  createPluginRetryRegistry,
  createThingAskQueue,
  defaultPickedIds,
  defaultSetUpPicks,
  endThingAskBatch,
  enqueueThingAsk,
  executePluginInspect,
  expandPluginInstallRetryTargets,
  filterCompareGroups,
  filterRailComputers,
  findOtherComputerOnlyMatches,
  finishThingAsk,
  isIdenticalCompareRow,
  missingOn,
  orderRailComputers,
  pickBestSourceForTarget,
  pickDefaultCompareIds,
  pickMarketplaceComputer,
  pickSetUpGap,
  reconcileMarketplaceComputerPick,
  resolveComputerChoices,
  resolveMultiHostPluginBatchOutcome,
  resolveMarketplaceComputer,
  shapeRailRow,
  shouldLandAfterPluginInstall,
  shouldStayAfterPluginAsk,
  summarizePresence,
  type ComputerFacts,
  type ComputerThing,
  type PluginInstallRetryParams,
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

describe('Multi-host plugin failure retry and plan token lifecycle', () => {
  it('builds pure JSON-serializable plugin retry params without closures', () => {
    const stayFn = () => true
    const retry = buildPluginInstallRetry({
      source: { kind: 'kettu', id: 'acme/helper' },
      targetHostId: 'mini',
      meta: { publisher: 'acme', official: true },
      stay: stayFn,
    })

    expect(retry).toEqual({
      kind: 'plugin',
      source: { kind: 'kettu', id: 'acme/helper' },
      targetHostId: 'mini',
      meta: { publisher: 'acme', official: true },
      stay: true,
    })
    expect(JSON.parse(JSON.stringify(retry))).toEqual(retry)

    const minimal = buildPluginInstallRetry({
      source: { kind: 'github', url: 'https://github.com/acme/helper' },
      targetHostId: null,
    })
    expect(minimal).toEqual({
      kind: 'plugin',
      source: { kind: 'github', url: 'https://github.com/acme/helper' },
      targetHostId: null,
      meta: {},
    })
    expect('stay' in minimal).toBe(false)
  })

  it('routes cross-page retries to the currently mounted host and skips inspect when unmounted', async () => {
    const registry = createPluginRetryRegistry()
    const retry = buildPluginInstallRetry({
      source: { kind: 'kettu', id: 'acme/helper' },
      targetHostId: 'box',
      meta: { publisher: 'acme', official: false },
    })

    // No host mounted yet: dispatch fails cleanly without inspecting any remote host.
    expect(registry.hasHost()).toBe(false)
    expect(await registry.dispatch(retry)).toBe(false)

    // Originating view mounts, records a failure, then unmounts when navigating to Installed.
    const callsFromPage1: PluginInstallRetryParams[] = []
    const unmountPage1 = registry.register((params) => {
      callsFromPage1.push(params)
      return true
    })
    unmountPage1()
    expect(registry.hasHost()).toBe(false)
    expect(await registry.dispatch(retry)).toBe(false)
    expect(callsFromPage1).toEqual([])

    // Live Marketplace host mounts (e.g. Installed view or re-entered detail page) and adopts retry.
    const callsFromLiveHost: PluginInstallRetryParams[] = []
    const unmountLive = registry.register((params) => {
      callsFromLiveHost.push(params)
      return true
    })
    expect(registry.hasHost()).toBe(true)
    expect(await registry.dispatch(retry)).toBe(true)
    expect(callsFromPage1).toEqual([])
    expect(callsFromLiveHost).toEqual([retry])

    // Overlapping mount (StrictMode/re-mount) keeps the newest host active when older unregisters.
    const callsFromNextHost: PluginInstallRetryParams[] = []
    const unmountNext = registry.register((params) => {
      callsFromNextHost.push(params)
      return true
    })
    unmountLive()
    expect(registry.hasHost()).toBe(true)
    expect(await registry.dispatch(retry)).toBe(true)
    expect(callsFromNextHost).toEqual([retry])

    unmountNext()
    expect(registry.hasHost()).toBe(false)
  })

  it('never leaks plan.token when unmounted before inspect, mid-inspect, or when adoption fails', async () => {
    const staged = new Set<string>()
    const inFlight = new Set<string>()
    const errors: unknown[] = []

    // 1. Already unmounted before inspect starts: no remote plugins.inspect call at all.
    let inspectCalls = 0
    const beforeMountOk = await executePluginInspect('box|kettu:acme/helper', {
      isMounted: () => false,
      beginRead: (key) => {
        if (inFlight.has(key)) return false
        inFlight.add(key)
        return true
      },
      endRead: (key) => inFlight.delete(key),
      inspect: async () => {
        inspectCalls += 1
        staged.add('tok-never')
        return { token: 'tok-never' }
      },
      adopt: () => true,
      discard: (token) => staged.delete(token),
      onError: (err) => errors.push(err),
    })
    expect(beforeMountOk).toBe(false)
    expect(inspectCalls).toBe(0)
    expect(staged.size).toBe(0)
    expect(inFlight.size).toBe(0)

    // 2. Host unmounts while plugins.inspect is in flight: staged token is immediately discarded.
    let mounted = true
    let resolveInspect!: (plan: { token: string }) => void
    const adopted: string[] = []
    const midInspectPromise = executePluginInspect('box|kettu:acme/helper', {
      isMounted: () => mounted,
      beginRead: (key) => {
        if (inFlight.has(key)) return false
        inFlight.add(key)
        return true
      },
      endRead: (key) => inFlight.delete(key),
      inspect: () =>
        new Promise<{ token: string }>((resolve) => {
          resolveInspect = resolve
        }),
      adopt: (plan) => {
        adopted.push(plan.token)
        return true
      },
      discard: (token) => staged.delete(token),
      onError: (err) => errors.push(err),
    })

    // Duplicate concurrent read for the same key is deduplicated while the first is in flight.
    const dupOk = await executePluginInspect('box|kettu:acme/helper', {
      isMounted: () => mounted,
      beginRead: (key) => {
        if (inFlight.has(key)) return false
        inFlight.add(key)
        return true
      },
      endRead: (key) => inFlight.delete(key),
      inspect: async () => ({ token: 'tok-dup' }),
      adopt: () => true,
      discard: (token) => staged.delete(token),
      onError: (err) => errors.push(err),
    })
    expect(dupOk).toBe(false)

    // Navigate away (unmount) before inspect resolves.
    mounted = false
    staged.add('tok-mid-unmount')
    resolveInspect({ token: 'tok-mid-unmount' })
    expect(await midInspectPromise).toBe(false)
    expect(adopted).toEqual([])
    expect(staged.has('tok-mid-unmount')).toBe(false)
    expect(inFlight.size).toBe(0)

    // 3. UI refuses adoption even while mounted: staged token is immediately discarded.
    staged.add('tok-unadopted')
    const unadoptedOk = await executePluginInspect('box|kettu:acme/helper', {
      isMounted: () => true,
      beginRead: (key) => {
        if (inFlight.has(key)) return false
        inFlight.add(key)
        return true
      },
      endRead: (key) => inFlight.delete(key),
      inspect: async () => ({ token: 'tok-unadopted' }),
      adopt: () => false,
      discard: (token) => staged.delete(token),
      onError: (err) => errors.push(err),
    })
    expect(unadoptedOk).toBe(false)
    expect(staged.has('tok-unadopted')).toBe(false)
    expect(inFlight.size).toBe(0)

    // 4. Inspect failure reports error and clears in-flight read lock.
    const boom = new Error('network down')
    const failedOk = await executePluginInspect('box|kettu:acme/helper', {
      isMounted: () => true,
      beginRead: (key) => {
        if (inFlight.has(key)) return false
        inFlight.add(key)
        return true
      },
      endRead: (key) => inFlight.delete(key),
      inspect: async () => {
        throw boom
      },
      adopt: () => true,
      discard: (token) => staged.delete(token),
      onError: (err) => errors.push(err),
    })
    expect(failedOk).toBe(false)
    expect(errors).toEqual([boom])
    expect(inFlight.size).toBe(0)
  })

  it('keeps initial host plan.token intact on all-failed multi-host install so re-selecting it succeeds', () => {
    const stagedByHost = new Map<string | null, Set<string>>([[null, new Set(['tok-local'])]])
    const discard = (hostId: string | null, token: string) =>
      stagedByHost.get(hostId)?.delete(token)
    const install = (hostId: string | null, token: string) => {
      const tokens = stagedByHost.get(hostId)
      if (!tokens?.has(token)) throw new Error('plan token not found')
      tokens.delete(token)
    }

    // Problem B repro: initial inspected host (null) is unchecked, host 'mini' is picked and fails.
    const allFailedUnchecked = resolveMultiHostPluginBatchOutcome(null, [
      { hostId: 'mini', ok: false },
    ])
    expect(allFailedUnchecked).toEqual({
      allFailed: true,
      shouldDiscardInitialPlan: false,
      shouldClose: false,
    })
    if (allFailedUnchecked.shouldDiscardInitialPlan) discard(null, 'tok-local')

    // Initial host's token must still be staged so re-checking local host and installing succeeds.
    expect(stagedByHost.get(null)?.has('tok-local')).toBe(true)
    expect(() => install(null, 'tok-local')).not.toThrow()
    expect(stagedByHost.get(null)?.size).toBe(0)

    // All-failed when initial host was also picked still keeps its token alive while modal stays open.
    expect(
      resolveMultiHostPluginBatchOutcome(null, [
        { hostId: null, ok: false },
        { hostId: 'mini', ok: false },
      ]),
    ).toEqual({
      allFailed: true,
      shouldDiscardInitialPlan: false,
      shouldClose: false,
    })

    // Unchecked initial host + another host succeeds: modal closes and unused initial token is discarded.
    expect(resolveMultiHostPluginBatchOutcome(null, [{ hostId: 'mini', ok: true }])).toEqual({
      allFailed: false,
      shouldDiscardInitialPlan: true,
      shouldClose: true,
    })

    // Partial success where initial host succeeded and B failed: token already consumed by install.
    expect(
      resolveMultiHostPluginBatchOutcome(null, [
        { hostId: null, ok: true },
        { hostId: 'mini', ok: false },
      ]),
    ).toEqual({
      allFailed: false,
      shouldDiscardInitialPlan: false,
      shouldClose: true,
    })

    // Partial success where initial host failed and B succeeded: discard unconsumed initial token.
    expect(
      resolveMultiHostPluginBatchOutcome(null, [
        { hostId: null, ok: false },
        { hostId: 'mini', ok: true },
      ]),
    ).toEqual({
      allFailed: false,
      shouldDiscardInitialPlan: true,
      shouldClose: true,
    })

    // All targets succeed including initial host: modal closes, no redundant discard.
    expect(
      resolveMultiHostPluginBatchOutcome(null, [
        { hostId: null, ok: true },
        { hostId: 'mini', ok: true },
      ]),
    ).toEqual({
      allFailed: false,
      shouldDiscardInitialPlan: false,
      shouldClose: true,
    })
  })

  it('retries failed multi-host plugin install after navigating away without leaking plan.token', async () => {
    const registry = createPluginRetryRegistry()
    const stagedByHost = new Map<string | null, Set<string>>([['mini', new Set()]])
    const openedDialogs: { hostId: string | null; token: string; publisher?: string }[] = []
    let tokenSeq = 0

    // Simulate a failed multi-host install on Discover recording serializable retry params.
    const recordedRetry = buildPluginInstallRetry({
      source: { kind: 'kettu', id: 'acme/helper' },
      targetHostId: 'mini',
      meta: { publisher: 'acme', official: true },
    })

    // User switches to Marketplace > Installed: live Marketplace host is mounted.
    let liveMounted = true
    const inFlight = new Set<string>()
    const unregisterLive = registry.register((retry) =>
      executePluginInspect(
        `${retry.targetHostId ?? ''}|kettu:${retry.source.kind === 'kettu' ? retry.source.id : ''}`,
        {
          isMounted: () => liveMounted,
          beginRead: (key) => {
            if (inFlight.has(key)) return false
            inFlight.add(key)
            return true
          },
          endRead: (key) => inFlight.delete(key),
          inspect: async () => {
            const token = `tok-${++tokenSeq}`
            stagedByHost.get(retry.targetHostId)?.add(token)
            return { token }
          },
          adopt: (plan) => {
            if (!liveMounted) return false
            openedDialogs.push({
              hostId: retry.targetHostId,
              token: plan.token,
              publisher: retry.meta.publisher,
            })
            return true
          },
          discard: (token) => stagedByHost.get(retry.targetHostId)?.delete(token),
          onError: () => {},
        },
      ),
    )

    // Clicking Retry on Installed opens the consent dialog on the live host with the staged token.
    expect(await registry.dispatch(recordedRetry)).toBe(true)
    expect(openedDialogs).toEqual([{ hostId: 'mini', token: 'tok-1', publisher: 'acme' }])
    expect(stagedByHost.get('mini')?.has('tok-1')).toBe(true)

    // Leaving Marketplace unmounts the live host: further retries neither inspect nor leak tokens.
    liveMounted = false
    unregisterLive()
    expect(await registry.dispatch(recordedRetry)).toBe(false)
    expect(tokenSeq).toBe(1)
  })

  it('combines multi-host plugin retries for grouped inbox retry with deduplicated hosts', () => {
    expect(combinePluginInstallRetries([])).toBeNull()

    const retryMini = buildPluginInstallRetry({
      source: { kind: 'kettu', id: 'acme/helper' },
      targetHostId: 'mini',
      meta: { publisher: 'acme', official: true },
    })
    const retryBox = buildPluginInstallRetry({
      source: { kind: 'kettu', id: 'acme/helper' },
      targetHostId: 'box',
      meta: { publisher: 'acme', official: true },
    })
    const retryLocal = buildPluginInstallRetry({
      source: { kind: 'kettu', id: 'acme/helper' },
      targetHostId: null,
      meta: { publisher: 'acme', official: true },
    })

    expect(combinePluginInstallRetries([retryMini])).toEqual(retryMini)
    expect(combinePluginInstallRetries([retryMini, retryBox, retryMini, retryLocal])).toEqual({
      kind: 'plugin',
      source: { kind: 'kettu', id: 'acme/helper' },
      targetHostId: 'mini',
      otherHostIds: ['box', null],
      meta: { publisher: 'acme', official: true },
    })
  })

  it('expands grouped plugin retry targets in order while deduplicating repeated host ids', () => {
    const source = { kind: 'kettu' as const, id: 'acme/helper' }
    const expanded = expandPluginInstallRetryTargets({
      kind: 'plugin',
      source,
      targetHostId: 'mini',
      otherHostIds: ['mini', 'box', 'box', null, null, 'mini'],
      meta: { publisher: 'acme', official: true },
      stay: false,
    })

    expect(expanded).toEqual([
      { source, hostId: 'mini', meta: { publisher: 'acme', official: true }, stay: false },
      { source, hostId: 'box', meta: { publisher: 'acme', official: true }, stay: false },
      { source, hostId: null, meta: { publisher: 'acme', official: true }, stay: false },
    ])

    const single = expandPluginInstallRetryTargets(
      buildPluginInstallRetry({ source, targetHostId: null }),
    )
    expect(single).toEqual([{ source, hostId: null, meta: {} }])
    expect('stay' in single[0]!).toBe(false)
  })

  it('dispatches grouped multi-host plugin retries sequentially for every failed computer without dropping otherHostIds', async () => {
    const registry = createPluginRetryRegistry()
    const source = { kind: 'kettu' as const, id: 'acme/helper' }
    const combined = combinePluginInstallRetries([
      buildPluginInstallRetry({
        source,
        targetHostId: 'mini',
        meta: { publisher: 'acme', official: true },
      }),
      buildPluginInstallRetry({
        source,
        targetHostId: 'box',
        meta: { publisher: 'acme', official: true },
      }),
      buildPluginInstallRetry({
        source,
        targetHostId: null,
        meta: { publisher: 'acme', official: true },
      }),
    ])!

    const opened: {
      hostId: string | null
      stayWhileOpen: boolean
      landWhenFinished: () => boolean
      close: () => void
    }[] = []

    const queue = createPluginRetryQueue((target, { stay, onClose }) => {
      opened.push({
        hostId: target.hostId,
        stayWhileOpen: stay(),
        landWhenFinished: () => shouldLandAfterPluginInstall(stay),
        close: onClose,
      })
      return true
    })
    const unregister = registry.register((retry) => queue.enqueue(retry))

    // Grouped dispatch opens the first failed computer immediately and keeps the rest queued.
    expect(await registry.dispatch(combined)).toBe(true)
    expect(opened.map((entry) => entry.hostId)).toEqual(['mini'])
    expect(opened[0]!.stayWhileOpen).toBe(true)
    expect(opened[0]!.landWhenFinished()).toBe(false)

    // Duplicate retry for hosts already active/queued is ignored without opening duplicates.
    expect(
      await registry.dispatch({
        kind: 'plugin',
        source,
        targetHostId: 'mini',
        otherHostIds: ['box', null],
        meta: { publisher: 'acme', official: true },
      }),
    ).toBe(false)
    expect(opened).toHaveLength(1)

    // Closing computer 1 advances to computer 2 (still stays because computer 3 remains queued).
    opened[0]!.close()
    await Promise.resolve()
    expect(opened.map((entry) => entry.hostId)).toEqual(['mini', 'box'])
    expect(opened[1]!.stayWhileOpen).toBe(true)
    expect(opened[1]!.landWhenFinished()).toBe(false)

    // Closing computer 2 advances to computer 3 (final host: respects retry.stay -> allowed to land).
    opened[1]!.close()
    await Promise.resolve()
    expect(opened.map((entry) => entry.hostId)).toEqual(['mini', 'box', null])
    expect(opened[2]!.stayWhileOpen).toBe(false)
    expect(opened[2]!.landWhenFinished()).toBe(true)

    // Closing computer 3 drains the queue; later retries for the same host can run again.
    opened[2]!.close()
    await Promise.resolve()
    expect(await registry.dispatch(buildPluginInstallRetry({ source, targetHostId: 'mini' }))).toBe(
      true,
    )
    expect(opened.map((entry) => entry.hostId)).toEqual(['mini', 'box', null, 'mini'])

    unregister()
    queue.dispose()
  })

  it('deduplicates repeated hosts inside a grouped retry, continues past failed inspections, appends concurrent hosts, and stops on dispose', async () => {
    const source = { kind: 'kettu' as const, id: 'acme/helper' }
    const inspected: (string | null)[] = []
    const activeClosers = new Map<string | null, () => void>()
    const failInspect = new Set<string | null>(['mini'])

    const queue = createPluginRetryQueue(async (target, { onClose }) => {
      inspected.push(target.hostId)
      if (failInspect.has(target.hostId)) return false
      activeClosers.set(target.hostId, onClose)
      return true
    })

    // First host ('mini') fails inspect; queue automatically continues to 'box' and deduplicates
    // duplicate 'mini', 'box', and null entries in otherHostIds.
    expect(
      await queue.enqueue({
        kind: 'plugin',
        source,
        targetHostId: 'mini',
        otherHostIds: ['mini', 'box', 'box', null, null],
        meta: {},
        stay: true,
      }),
    ).toBe(true)
    expect(inspected).toEqual(['mini', 'box'])
    expect(activeClosers.has('box')).toBe(true)

    // Appending a new computer ('studio') while 'box' is open keeps 'box' open and dedupes null.
    expect(
      await queue.enqueue({
        kind: 'plugin',
        source,
        targetHostId: null,
        otherHostIds: ['studio', 'box'],
        meta: {},
      }),
    ).toBe(true)

    // Closing 'box' advances to local (null), not duplicating it.
    activeClosers.get('box')!()
    await Promise.resolve()
    expect(inspected).toEqual(['mini', 'box', null])

    // Disposing on unmount prevents 'studio' from starting even if null closes afterwards.
    queue.dispose()
    activeClosers.get(null)!()
    await Promise.resolve()
    expect(inspected).toEqual(['mini', 'box', null])
    expect(await queue.enqueue(buildPluginInstallRetry({ source, targetHostId: 'studio' }))).toBe(
      false,
    )

    // If every computer in a grouped retry fails inspection, enqueue resolves false after trying all.
    const triedAll: (string | null)[] = []
    const allFailQueue = createPluginRetryQueue(async (target) => {
      triedAll.push(target.hostId)
      return false
    })
    expect(
      await allFailQueue.enqueue({
        kind: 'plugin',
        source,
        targetHostId: 'mini',
        otherHostIds: ['box', null],
        meta: {},
      }),
    ).toBe(false)
    expect(triedAll).toEqual(['mini', 'box', null])
  })
})

describe('Marketplace chosen computer (default, explicit pick, and sidebar reset)', () => {
  it('defaults to the sidebar single computer, or this computer when sidebar shows all computers', () => {
    expect(
      resolveMarketplaceComputer({
        pick: INITIAL_MARKETPLACE_COMPUTER_PICK,
        sidebarHostFilter: 'mini',
        sidebarVisibleHostIds: ['mini'],
        knownHostIds: ['mini', 'box'],
      }),
    ).toBe('mini')

    expect(
      resolveMarketplaceComputer({
        pick: INITIAL_MARKETPLACE_COMPUTER_PICK,
        sidebarHostFilter: null,
        sidebarVisibleHostIds: [null, 'mini', 'box'],
        knownHostIds: ['mini', 'box'],
      }),
    ).toBeNull()
  })

  it('keeps an explicit Marketplace pick (including when offline) until the sidebar scope changes', () => {
    const picked = pickMarketplaceComputer('studio', null)
    expect(
      resolveMarketplaceComputer({
        pick: picked,
        sidebarHostFilter: null,
        sidebarVisibleHostIds: [null, 'mini', 'studio'],
        knownHostIds: ['mini', 'studio'],
      }),
    ).toBe('studio')

    // Changing the sidebar scope resets the explicit pick back to the new sidebar computer.
    const reconciled = reconcileMarketplaceComputerPick(picked, 'mini')
    expect(reconciled.pickedHostId).toBeUndefined()
    expect(
      resolveMarketplaceComputer({
        pick: reconciled,
        sidebarHostFilter: 'mini',
        sidebarVisibleHostIds: ['mini'],
        knownHostIds: ['mini', 'studio'],
      }),
    ).toBe('mini')
  })

  it('ignores stale explicit picks when sidebar scope differs without reconciliation yet', () => {
    const picked = pickMarketplaceComputer('box', null)
    expect(
      resolveMarketplaceComputer({
        pick: picked,
        sidebarHostFilter: 'mini',
        sidebarVisibleHostIds: ['mini'],
        knownHostIds: ['mini', 'box'],
      }),
    ).toBe('mini')
  })

  it('falls back to this computer when a picked host is removed, and honors a known pinnedHostId', () => {
    const picked = pickMarketplaceComputer('removed-host', null)
    expect(
      resolveMarketplaceComputer({
        pick: picked,
        sidebarHostFilter: null,
        sidebarVisibleHostIds: [null, 'mini'],
        knownHostIds: ['mini'],
      }),
    ).toBeNull()

    expect(
      resolveMarketplaceComputer({
        pick: pickMarketplaceComputer('mini', null),
        sidebarHostFilter: null,
        sidebarVisibleHostIds: [null, 'mini', 'box'],
        pinnedHostId: 'box',
        knownHostIds: ['mini', 'box'],
      }),
    ).toBe('box')
  })
})

describe('orderRailComputers and filterRailComputers', () => {
  it('orders this computer first, then online by attention desc then name, then offline by last seen desc', () => {
    const build1: ComputerFacts = { ...BOX, id: 'b1', name: 'build-01' }
    const build2: ComputerFacts = { ...BOX, id: 'b2', name: 'build-02' }
    const offOld: ComputerFacts = { ...STUDIO, id: 'off-old', name: 'build-03', lastOnlineAt: 100 }
    const offNew: ComputerFacts = { ...STUDIO, id: 'off-new', name: 'build-11', lastOnlineAt: 900 }
    const needs = new Map<string | null, number>([
      ['b2', 2],
      ['mini', 1],
    ])

    const ordered = orderRailComputers([offOld, build1, offNew, MINI, build2, MACBOOK], needs)
    expect(ordered.map((c) => c.id)).toEqual([null, 'b2', 'mini', 'b1', 'off-new', 'off-old'])
  })

  it('filters computers by case-insensitive name substring', () => {
    const build1: ComputerFacts = { ...BOX, id: 'b1', name: 'build-01' }
    const build2: ComputerFacts = { ...BOX, id: 'b2', name: 'Build-02' }
    const list = [MACBOOK, MINI, build1, build2]
    expect(filterRailComputers(list, 'BUILD').map((c) => c.id)).toEqual(['b1', 'b2'])
    expect(filterRailComputers(list, '  ').map((c) => c.id)).toEqual([null, 'mini', 'b1', 'b2'])
  })
})

describe('computeOnOtherComputers', () => {
  const linear = thing({ key: 'mcp:linear', name: 'Linear' })
  const notion = thing({ key: 'mcp:notion', name: 'Notion', ask: 'sign-in' })
  const testing = thing({ key: 'skills:testing', kind: 'skills', name: 'Webapp testing' })
  const island = thing({
    key: 'plugins:native:island',
    kind: 'plugins',
    name: 'Dynamic Island',
    desktopOnly: true,
    platforms: ['darwin'],
    remoteInstallable: false,
  })
  const manual = thing({
    key: 'mcp:manual:local',
    name: 'local-api',
    portable: false,
  })
  const studioOnly = thing({ key: 'mcp:studio', name: 'Studio Only' })

  const things = new Map<string | null, ComputerThing[]>([
    [null, [linear, notion, testing, island, manual]],
    ['mini', [linear]],
    ['box', [linear, testing]],
    ['studio', [studioOnly]],
  ])

  it('excludes already installed items, offline computers, and sorts by count desc then installable then name', () => {
    const missing = computeOnOtherComputers(ALL, things, 'mini')
    expect(missing.map((item) => [item.thing.name, item.count, item.installable])).toEqual([
      ['Webapp testing', 2, true],
      ['Notion', 1, true],
      ['Dynamic Island', 1, false],
      ['local-api', 1, false],
    ])
  })

  it('skips items that cannot run on the chosen computer and respects kind filtering', () => {
    const missingOnLinux = computeOnOtherComputers(ALL, things, 'box')
    expect(missingOnLinux.some((item) => item.thing.name === 'Dynamic Island')).toBe(false)

    const onlyMcp = computeOnOtherComputers(ALL, things, 'mini', 'mcp')
    expect(onlyMcp.map((item) => item.thing.name)).toEqual(['Notion', 'local-api'])
  })

  it('marks self-only items as installable when targeting this computer', () => {
    const miniIsland = new Map<string | null, ComputerThing[]>([
      [null, []],
      ['mini', [island]],
    ])
    const items = computeOnOtherComputers([MACBOOK, MINI], miniIsland, null)
    expect(items).toHaveLength(1)
    expect(items[0]!.installable).toBe(true)
  })
})

describe('Compare helpers and pickBestSourceForTarget', () => {
  const a = thing({ key: 'mcp:a', name: 'A' })
  const b = thing({ key: 'mcp:b', name: 'B' })
  const c = thing({ key: 'mcp:c', name: 'C' })
  const things = new Map<string | null, ComputerThing[]>([
    [null, [a, b, c]],
    ['mini', [a, b]],
    ['box', [a]],
    ['studio', []],
  ])

  it('picks the best online source with the most installable missing items for a target', () => {
    expect(pickBestSourceForTarget(ALL, things, 'box')).toBeNull()
    expect(pickBestSourceForTarget(ALL, things, null)).toBe('mini')
  })

  it('picks default compare ids: this computer, chosen computer, and the most-different online computer', () => {
    expect(pickDefaultCompareIds(ALL, things, 'mini')).toEqual([null, 'mini', 'box'])
  })

  it('hides identical clean rows when Only differences is on, while keeping updates and attention visible', () => {
    const same = thing({ key: 'mcp:same', name: 'Same' })
    const outdated = thing({ key: 'mcp:outdated', name: 'Outdated', state: 'update' })
    const cleanOutdated = thing({ key: 'mcp:outdated', name: 'Outdated', state: 'ok' })
    const matrix = buildMatrix(
      [MACBOOK, MINI],
      new Map<string | null, ComputerThing[]>([
        [null, [same, outdated]],
        ['mini', [same, cleanOutdated]],
      ]),
    )
    const rows = matrix[0]!.rows
    expect(
      isIdenticalCompareRow(
        rows.find((r) => r.name === 'Same')!,
        [null, 'mini'],
      ),
    ).toBe(true)
    expect(
      isIdenticalCompareRow(
        rows.find((r) => r.name === 'Outdated')!,
        [null, 'mini'],
      ),
    ).toBe(false)

    const filtered = filterCompareGroups(matrix, [null, 'mini'], true)
    expect(filtered.hiddenCount).toBe(1)
    expect(filtered.shownCount).toBe(1)
    expect(filtered.groups[0]!.rows.map((r) => r.name)).toEqual(['Outdated'])
  })
})

describe('Search presence counts and other-computer-only matches', () => {
  const notion = thing({ key: 'mcp:notion', name: 'Notion' })
  const localNotion = thing({
    key: 'mcp:manual:notion-local',
    name: 'notion-local',
    portable: false,
  })
  const things = new Map<string | null, ComputerThing[]>([
    [null, [notion]],
    ['mini', [notion]],
    ['box', [notion, localNotion]],
  ])

  it('counts total and other computers holding each item', () => {
    const counts = buildItemPresenceCounts([MACBOOK, MINI, BOX], things, 'mini')
    expect(counts.get('mcp:notion')).toEqual({ total: 3, otherCount: 2 })
    expect(counts.get('mcp:manual:notion-local')).toEqual({ total: 1, otherCount: 1 })

    const countsOnBox = buildItemPresenceCounts([MACBOOK, MINI, BOX], things, 'box')
    expect(countsOnBox.get('mcp:manual:notion-local')).toEqual({ total: 1, otherCount: 0 })
  })

  it('finds non-Marketplace items on other computers not present on the chosen computer', () => {
    const matches = findOtherComputerOnlyMatches({
      query: 'notion',
      chosenId: 'mini',
      computers: [MACBOOK, MINI, BOX],
      thingsByComputer: things,
      marketplaceKeys: new Set(['mcp:notion']),
    })
    expect(matches).toEqual([
      {
        hostId: 'box',
        hostName: 'build-box',
        hostOnline: true,
        thingKey: 'mcp:manual:notion-local',
        thingName: 'notion-local',
        kind: 'mcp',
      },
    ])

    // When switched to build-box, notion-local is on the chosen computer so no other-only note appears.
    const matchesOnBox = findOtherComputerOnlyMatches({
      query: 'notion',
      chosenId: 'box',
      computers: [MACBOOK, MINI, BOX],
      thingsByComputer: things,
      marketplaceKeys: new Set(['mcp:notion']),
    })
    expect(matchesOnBox).toEqual([])
  })
})
