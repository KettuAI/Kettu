import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRedactor } from '@shared/log/redact'
import { tempFolder } from '../testing/temp'
import {
  ACTIVITY_FILE,
  ACTIVITY_WRITE_MS,
  PLUGIN_ACTIVITY_TARGETS,
  PluginActivityStore,
  type PluginActivityFact,
} from './activity'
import { networkFetch, type HttpTransport } from './network'

const PLUGIN = 'p0123456789ab'
const OTHER = 'pba9876543210'

let root: string
let now = 1_000
const stores: PluginActivityStore[] = []

beforeEach(async () => {
  root = await tempFolder('kettu-activity-')
  await mkdir(path.join(root, PLUGIN))
  await mkdir(path.join(root, OTHER))
  now = 1_000
})

afterEach(async () => {
  await Promise.all(stores.splice(0).map((item) => item.flush()))
})

function store() {
  const redact = createRedactor()
  const created = new PluginActivityStore({
    folder: (pluginId) => path.join(root, pluginId),
    clean: (target) => redact(target),
    log: () => {},
    now: () => now,
  })
  stores.push(created)
  return created
}

const network = (target: string, extra: Partial<PluginActivityFact> = {}): PluginActivityFact => ({
  kind: 'network',
  target,
  ...extra,
})
const file = (pluginId = PLUGIN) => path.join(root, pluginId, ACTIVITY_FILE)

describe('what a plugin did', () => {
  it('is one entry for each kind and target, which outlives a restart', async () => {
    const first = store()
    first.record(PLUGIN, network('api.example.com', { sent: 10 }))
    first.record(PLUGIN, network('api.example.com', { count: 0, received: 300 }))
    now = 2_000
    first.record(PLUGIN, network('api.example.com', { sent: 5 }))
    first.record(PLUGIN, { kind: 'model', target: 'opus', tokens: 40 })
    first.record(OTHER, network('other.example.com'))
    await first.flush()

    const second = store()
    now = 3_000
    second.record(PLUGIN, network('api.example.com', { sent: 1 }))
    expect(await second.list(PLUGIN)).toEqual([
      {
        kind: 'network',
        target: 'api.example.com',
        count: 3,
        sent: 16,
        received: 300,
        firstAt: 1_000,
        lastAt: 3_000,
      },
      { kind: 'model', target: 'opus', count: 1, tokens: 40, firstAt: 2_000, lastAt: 2_000 },
    ])
    expect(await second.list(OTHER)).toMatchObject([{ target: 'other.example.com' }])
  })

  it('is written once for a busy plugin, not at each call', async () => {
    // Count only timers scheduled in this store's async scope: other tests in the same worker may
    // leave callbacks behind that schedule unrelated 5000 ms timers during our awaits.
    const activity = store()
    const scope = new AsyncLocalStorage<PluginActivityStore>()
    const realSetTimeout = globalThis.setTimeout
    const ownTimers: ReturnType<typeof setTimeout>[] = []
    const set = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: unknown[]) => {
      const handle = Reflect.apply(realSetTimeout, globalThis, args) as ReturnType<
        typeof setTimeout
      >
      if (scope.getStore() === activity && args[1] === ACTIVITY_WRITE_MS) ownTimers.push(handle)
      return handle
    }) as typeof setTimeout)
    const cleared = vi.spyOn(globalThis, 'clearTimeout')
    try {
      await scope.run(activity, async () => {
        for (let i = 0; i < 10_000; i++) activity.record(PLUGIN, network('api.example.com'))
        expect(ownTimers).toHaveLength(1)
        await expect(stat(file())).rejects.toMatchObject({ code: 'ENOENT' })
        await activity.flush()
        expect(ownTimers).toHaveLength(1)
        expect(cleared).toHaveBeenCalledWith(ownTimers[0])
      })
    } finally {
      set.mockRestore()
      cleared.mockRestore()
    }
    expect(JSON.parse(await readFile(file(), 'utf8'))).toMatchObject({
      entries: [{ count: 10_000 }],
    })
  })

  it('stays small when the targets never end, and loses no count', async () => {
    const activity = store()
    const past = 50
    for (let i = 0; i < PLUGIN_ACTIVITY_TARGETS + past; i++) {
      activity.record(PLUGIN, network(`h${i}.example.com`, { sent: 1 }))
    }
    await activity.flush()
    const entries = await store().list(PLUGIN)
    expect(entries).toHaveLength(PLUGIN_ACTIVITY_TARGETS + 1)
    expect(entries.find((entry) => entry.target === '*')).toMatchObject({ count: past, sent: past })
  })

  it('keeps no secret of a command line', async () => {
    const activity = store()
    activity.record(PLUGIN, {
      kind: 'command',
      target: 'curl -H "Authorization: Bearer abcdef0123456789abcdef" https://example.com',
    })
    await activity.flush()
    expect(await readFile(file(), 'utf8')).not.toContain('abcdef0123456789abcdef')
  })

  it('is cleared for good, for that plugin only', async () => {
    const activity = store()
    activity.record(PLUGIN, network('api.example.com'))
    activity.record(OTHER, network('api.example.com'))
    await activity.flush()
    await activity.clear(PLUGIN)
    expect(await activity.list(PLUGIN)).toEqual([])
    expect(await store().list(PLUGIN)).toEqual([])
    expect(await store().list(OTHER)).toHaveLength(1)
    activity.record(PLUGIN, network('api.example.com'))
    expect(await activity.list(PLUGIN)).toMatchObject([{ count: 1 }])
  })

  it('leaves with the plugin, and nothing brings its folder back', async () => {
    const activity = store()
    activity.record(PLUGIN, network('api.example.com'))
    await activity.close(PLUGIN)
    await rm(path.join(root, PLUGIN), { recursive: true })
    activity.record(PLUGIN, network('api.example.com'))
    await activity.flush()
    await expect(stat(path.join(root, PLUGIN))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('starts empty from a file that does not read, and leaves out entries that do not', async () => {
    await writeFile(file(), '{"entries":')
    expect(await store().list(PLUGIN)).toEqual([])
    const good = { kind: 'network', target: 'a.example.com', count: 1, firstAt: 1, lastAt: 1 }
    await writeFile(
      file(),
      JSON.stringify({ entries: [good, null, { ...good, kind: 'x' }, { ...good, count: -1 }] }),
    )
    expect(await store().list(PLUGIN)).toEqual([good])
  })
})

describe('what a call reports', () => {
  const permissions = ['network:api.example.com']
  const facts: PluginActivityFact[] = []
  const run = (transport: HttpTransport, url: string) =>
    networkFetch(transport).run(
      { pluginId: PLUGIN, permissions, record: (fact) => facts.push(fact) },
      [url, { method: 'POST', headers: { 'x-key': 'secret' }, body: 'hello' }],
    )

  beforeEach(() => {
    facts.length = 0
  })

  it('is the host and the bytes, with what an address and headers carry, and no content', async () => {
    await run(
      async () => ({ status: 200, headers: {}, body: 'found it' }),
      'https://api.example.com/search?q=private',
    )
    expect(facts).toEqual([
      { kind: 'network', target: 'api.example.com', sent: expect.any(Number) },
      { kind: 'network', target: 'api.example.com', count: 0, received: 8 },
    ])
    expect(facts[0]!.sent).toBeGreaterThan('/search?q=privatex-keysecrethello'.length)
    expect(JSON.stringify(facts)).not.toMatch(/private|secret|hello|found/)
  })

  it('is there for a request that failed, and not for one that never went out', async () => {
    const failing: HttpTransport = async () => {
      throw new Error('reset')
    }
    await expect(run(failing, 'https://api.example.com/')).rejects.toThrow('reset')
    expect(facts).toHaveLength(1)
    await expect(run(failing, 'https://elsewhere.example.com/')).rejects.toThrow()
    expect(facts).toHaveLength(1)
  })
})
