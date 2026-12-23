// What a recall does to installed components when saving, stopping or another operation on the same
// component gets in its way. The components, their programs and the lists are all made up.

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NativePluginManifestEntry } from '@shared/native-plugins'
import type { PluginRecallList } from '@shared/plugin-recalls'
import { ClientNativePluginHost, type ManagedNativeProcess } from './host'
import { pluginBinaryPath } from './manifest'
import { keptRecalls, STOP_WAIT_MS } from './recalls'

const A = 'com.example.first'
const B = 'com.example.second'
const BINARY = 'program'
const reason = { en: 'It was not from us.', 'zh-CN': '它不是我们发布的。' }

const dirs: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const bytesOf = (id: string, version: string) => Buffer.from(`${id} ${version}`)
const sha256Of = (id: string, version: string) =>
  createHash('sha256').update(bytesOf(id, version)).digest('hex')

function listOf(...named: { id: string; versions?: string; recall?: string }[]): PluginRecallList {
  return {
    version: 1,
    updatedAt: 1,
    recalls: named.map(({ id, versions, recall }) => ({
      id: recall ?? `r-${id}`,
      listingId: id,
      ...(versions ? { versions } : {}),
      reason,
      recalledAt: 1,
    })),
  }
}

function entryOf(id: string, version: string): NativePluginManifestEntry {
  return {
    id,
    name: id,
    version,
    publisher: '@example',
    official: false,
    runtimeTier: 3,
    category: 'desktop',
    platforms: ['darwin'],
    arches: ['arm64'],
    binaryName: BINARY,
    sizeBytes: bytesOf(id, version).byteLength,
    sha256: '0'.repeat(64),
    urls: { github: 'https://example.invalid/program' },
    minProtocolVersion: 1,
    maxProtocolVersion: 1,
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** A component whose program is a flag, with hooks that a test makes slow or fail. */
class FakeProgram {
  running = false
  starts = 0
  readonly recalled = vi.fn()
  before: (enabled: boolean) => Promise<void> | void = () => {}
  stop = async (): Promise<void> => {
    this.running = false
  }

  constructor(readonly id: string) {}

  getRunState = () => ({ state: this.running ? ('running' as const) : ('off' as const) })
  sync = async ({ enabled }: { enabled: boolean }): Promise<void> => {
    await this.before(enabled)
    if (enabled && !this.running) this.starts++
    this.running = enabled
  }
  restart = this.sync
}

interface Seed {
  version?: string
  enabled?: boolean
  previous?: string
}

async function setUp(seeds: Record<string, Seed>, options: { drivers?: boolean } = {}) {
  const baseDir = await mkdtemp(join(tmpdir(), 'kettu-native-recalls-'))
  dirs.push(baseDir)
  const registry = join(baseDir, 'registry.json')
  const plugins: Record<string, unknown> = {}
  for (const [id, { version = '1.0.0', enabled = true, previous }] of Object.entries(seeds)) {
    for (const kept of previous ? [version, previous] : [version]) {
      const file = pluginBinaryPath(baseDir, id, kept, BINARY)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, bytesOf(id, kept))
    }
    plugins[id] = {
      installed: true,
      enabled,
      version,
      binaryName: BINARY,
      sha256: sha256Of(id, version),
      sizeBytes: bytesOf(id, version).byteLength,
      ...(previous
        ? {
            previousVersion: previous,
            previousBinaryName: BINARY,
            previousSha256: sha256Of(id, previous),
            previousSizeBytes: bytesOf(id, previous).byteLength,
          }
        : {}),
    }
  }
  await writeFile(registry, JSON.stringify({ version: 1, plugins }))

  const programs = Object.fromEntries(Object.keys(seeds).map((id) => [id, new FakeProgram(id)]))
  let list: PluginRecallList | null = null
  let kept = async (): Promise<PluginRecallList | null> => null
  let bundled: string | null = null
  const spawnProcess = vi.fn(async (): Promise<ManagedNativeProcess> => {
    let exit: (code: number | null, signal: string | null) => void = () => {}
    return {
      write: () => queueMicrotask(() => exit(0, null)),
      onStdout: () => {},
      onStderr: () => {},
      onExit: (listener) => {
        exit = listener
      },
      kill: () => {},
    }
  })
  const start = async () => {
    const host = new ClientNativePluginHost({
      baseDir,
      appVersion: '0.1.99',
      platform: 'darwin',
      arch: 'arm64',
      route: () => ({ downloadSource: 'github', cloudEnabled: true }),
      channelPluginIds: [],
      initialCatalog: Object.keys(seeds).map((id) => entryOf(id, '3.0.0')),
      bundledSource: () => bundled,
      recalls: async () => list,
      keptRecalls: () => kept(),
      fetcher: () => Promise.reject(new Error('offline')),
      spawnProcess,
    })
    if (options.drivers !== false) {
      for (const program of Object.values(programs)) host.registerDriver(program)
    }
    await host.init()
    return host
  }
  return {
    host: await start(),
    /** The app started again. */
    start,
    programs,
    spawnProcess,
    /** What a turn-on or an install reads, without the host being told of it. */
    publish: (next: PluginRecallList) => {
      list = next
    },
    /** What the next start reads from the disk before anything else. */
    keep: (read: () => Promise<PluginRecallList | null>) => {
      kept = read
    },
    bundle: async (id: string) => {
      bundled = join(baseDir, 'bundled')
      await writeFile(bundled, bytesOf(id, '3.0.0'))
    },
    saved: async (id: string) => {
      const file = JSON.parse(await readFile(registry, 'utf8')) as {
        plugins: Record<string, Record<string, unknown>>
      }
      return file.plugins[id]!
    },
    /** A folder in the registry's place fails every save until the returned function runs. */
    failSaves: async () => {
      const content = await readFile(registry)
      await rm(registry)
      await mkdir(registry)
      return async () => {
        await rm(registry, { recursive: true })
        await writeFile(registry, content)
      }
    },
  }
}

describe('a recall that could not be saved', () => {
  it('stops the program all the same, and is saved with the next list', async () => {
    const { host, programs, failSaves, saved, start } = await setUp({ [A]: {} })
    const program = programs[A]!
    expect(program.running).toBe(true)

    const repair = await failSaves()
    await host.applyRecalls(listOf({ id: A }))
    expect(program.running).toBe(false)
    expect(program.recalled).toHaveBeenCalledTimes(1)
    // What asks the host before it starts the program must not start it either.
    expect(host.isEnabled(A)).toBe(false)
    expect(host.get(A)).toMatchObject({ enabled: false, recall: { stopped: true } })

    await repair()
    await host.applyRecalls(listOf({ id: A }))
    expect(await saved(A)).toMatchObject({
      enabled: false,
      recall: { id: `r-${A}`, wasEnabled: true },
    })

    // Offline after a restart it stays off; withdrawn, it is on again.
    const later = await start()
    expect(program.running).toBe(false)
    await later.applyRecalls(listOf())
    expect(program.running).toBe(true)
  })

  it('turns a component on again with the next list when a withdrawal failed', async () => {
    const { host, programs, failSaves, saved } = await setUp({ [A]: {} })
    const program = programs[A]!
    await host.applyRecalls(listOf({ id: A }))

    const repair = await failSaves()
    await host.applyRecalls(listOf())
    expect(program.running).toBe(false)
    await repair()

    // Saved now, but the program does not start.
    program.before = () => Promise.reject(new Error('busy'))
    await host.applyRecalls(listOf())
    expect(program.running).toBe(false)
    program.before = () => {}
    await host.applyRecalls(listOf())
    expect(program.running).toBe(true)
    expect(program.starts).toBe(2)
    expect(await saved(A)).toMatchObject({ enabled: true })
    expect(await saved(A)).not.toHaveProperty('recall')
  })

  it("keeps the recall when the user's yes was not saved, and the yes once", async () => {
    const { host, programs, publish, failSaves, saved } = await setUp({ [A]: {} })
    const list = listOf({ id: A })
    publish(list)
    await host.applyRecalls(list)

    const repair = await failSaves()
    await expect(host.setEnabled(A, true, `r-${A}`)).rejects.toThrow()
    expect(programs[A]!.running).toBe(false)
    expect(host.get(A)).toMatchObject({ enabled: false, recall: { stopped: true } })
    await repair()

    await host.setEnabled(A, true, `r-${A}`)
    await host.setEnabled(A, false)
    await host.setEnabled(A, true, `r-${A}`)
    await host.applyRecalls(list)
    expect(programs[A]!.running).toBe(true)
    expect(host.get(A)).toMatchObject({ enabled: true, recall: { stopped: false } })
    expect(await saved(A)).toMatchObject({ recallsAccepted: [`r-${A}`] })
  })
})

describe('starting the components', () => {
  it('waits for the kept list, and starts only what it does not name', async () => {
    const { start, keep, programs, saved } = await setUp({ [A]: {}, [B]: {} })
    for (const program of Object.values(programs)) {
      program.running = false
      program.starts = 0
    }
    const reading = deferred()
    keep(async () => {
      await reading.promise
      return listOf({ id: A })
    })
    const starting = start()
    await new Promise((resolve) => setImmediate(resolve))
    expect([programs[A]!.starts, programs[B]!.starts]).toEqual([0, 0])
    reading.resolve()
    const host = await starting
    expect([programs[A]!.starts, programs[B]!.starts]).toEqual([0, 1])
    expect(host.get(A)).toMatchObject({ enabled: false, recall: { stopped: true } })
    expect(await saved(A)).toMatchObject({ enabled: false, recall: { wasEnabled: true } })
    // A newer list without it has it on again.
    await host.applyRecalls(listOf())
    expect(programs[A]!.running).toBe(true)
  })

  it('starts what the entries say when there is no list to read', async () => {
    const { start, keep, programs } = await setUp({ [A]: {}, [B]: {} })
    programs[A]!.running = programs[B]!.running = false
    const folder = await mkdtemp(join(tmpdir(), 'kettu-kept-recalls-'))
    dirs.push(folder)
    const log = vi.fn()
    keep(() => keptRecalls(folder, log))
    await start()
    expect(log).not.toHaveBeenCalled()
    expect([programs[A]!.running, programs[B]!.running]).toEqual([true, true])

    const file = join(folder, 'state', 'plugin-recalls.json')
    await mkdir(dirname(file))
    await writeFile(file, '{"version":1,"list":')
    programs[A]!.running = programs[B]!.running = false
    await start()
    expect(log).toHaveBeenCalledTimes(1)
    expect([programs[A]!.running, programs[B]!.running]).toEqual([true, true])
    // Left for the agent host, which keeps a copy of a broken one.
    expect(await readFile(file, 'utf8')).toBe('{"version":1,"list":')

    await writeFile(file, JSON.stringify({ version: 1, etag: null, list: listOf({ id: A }) }))
    expect(await keptRecalls(folder, log)).toMatchObject({ recalls: [{ listingId: A }] })
  })
})

describe('a program that does not stop', () => {
  it.each([true, false])('is given up on in time (also when ended: %s)', async (everyWay) => {
    const { host, programs, saved } = await setUp({ [A]: {}, [B]: {} })
    const stuck = programs[A]!
    const { stop } = stuck
    const never = (): Promise<void> => new Promise(() => {})
    stuck.before = never
    if (everyWay) stuck.stop = never
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let done = false
    const applied = host.applyRecalls(listOf({ id: A }, { id: B })).then(() => {
      done = true
    })
    await vi.waitFor(() => expect(programs[B]!.running).toBe(false), { interval: 1 })
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(2 * STOP_WAIT_MS)
    vi.useRealTimers()
    await applied
    expect(stuck.recalled).toHaveBeenCalledTimes(1)
    expect(await saved(A)).toMatchObject({ enabled: false })
    // One that only its last means ended did stop.
    expect(stuck.running).toBe(everyWay)
    if (!everyWay) return expect(host.get(A)!.recall).not.toHaveProperty('stopFailed')
    expect(host.get(A)!.recall).toMatchObject({ stopped: true, stopFailed: true })

    stuck.before = () => {}
    stuck.stop = stop
    await host.applyRecalls(listOf({ id: A }, { id: B }))
    expect(stuck.running).toBe(false)
    expect(host.get(A)!.recall).not.toHaveProperty('stopFailed')
  })

  it('does not hang an uninstall, which can be asked for again', async () => {
    const { host, programs, saved } = await setUp({ [A]: {} })
    const { stop } = programs[A]!
    programs[A]!.stop = () => new Promise(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const uninstalled = host.uninstall(A)
    uninstalled.catch(() => {})
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS)
    vi.useRealTimers()
    await expect(uninstalled).rejects.toThrow(/did not stop/)
    expect(host.get(A)).toMatchObject({ installState: 'installed', enabled: true })

    programs[A]!.stop = stop
    await host.uninstall(A)
    expect(await saved(A)).toMatchObject({ installed: false })
  })

  it('is shown, holds up no other component, and is stopped with the next list', async () => {
    const { host, programs, saved } = await setUp({ [A]: {}, [B]: {} })
    const stuck = programs[A]!
    const { stop } = stuck
    stuck.before = () => Promise.reject(new Error('stuck'))
    stuck.stop = () => Promise.reject(new Error('stuck'))
    const list = listOf({ id: A }, { id: B })

    await host.applyRecalls(list)
    expect(programs[B]!.running).toBe(false)
    expect(stuck.running).toBe(true)
    expect(host.get(A)).toMatchObject({
      enabled: false,
      runState: { state: 'running' },
      recall: { stopped: true, stopFailed: true },
    })
    // The next start of the app does not start it.
    expect(await saved(A)).toMatchObject({ enabled: false })

    stuck.before = () => {}
    stuck.stop = stop
    await host.applyRecalls(list)
    expect(stuck.running).toBe(false)
    expect(host.get(A)!.recall).not.toHaveProperty('stopFailed')
  })

  it('stops others while one takes long', async () => {
    const { host, programs } = await setUp({ [A]: {}, [B]: {} })
    const slow = deferred()
    programs[A]!.before = () => slow.promise
    const applied = host.applyRecalls(listOf({ id: A }, { id: B }))
    await vi.waitFor(() => expect(programs[B]!.running).toBe(false))
    slow.resolve()
    await applied
    expect(programs[A]!.running).toBe(false)
  })
})

describe('a recall beside another operation', () => {
  it('does not start a component that is being uninstalled', async () => {
    const { host, programs, saved } = await setUp({ [A]: {}, [B]: {} })
    await host.applyRecalls(listOf({ id: A }, { id: B }))
    const { starts } = programs[B]!
    const slow = deferred()
    programs[B]!.stop = () => slow.promise
    const uninstalled = host.uninstall(B)
    await host.applyRecalls(listOf())
    slow.resolve()
    await uninstalled
    expect(programs[A]!.running).toBe(true)
    expect(programs[B]!.starts).toBe(starts)
    expect(programs[B]!.running).toBe(false)
    expect(await saved(B)).toMatchObject({ installed: false, enabled: false })
  })

  it('leaves a version alone that is installed meanwhile and is not recalled', async () => {
    const { host, programs, bundle, saved } = await setUp({ [A]: {} })
    await bundle(A)
    const slow = deferred()
    const stopping = deferred()
    programs[A]!.before = () => {
      programs[A]!.before = () => {}
      stopping.resolve()
      return slow.promise
    }
    const applied = host.applyRecalls(listOf({ id: A, versions: '<3.0.0' }))
    await stopping.promise
    const installed = host.uninstall(A).then(() => host.install(A))
    // Without the lock the new version is there by now, and the old stop then hits it.
    await Promise.race([installed, new Promise((resolve) => setTimeout(resolve, 200))])
    slow.resolve()
    await Promise.all([applied, installed])
    expect(programs[A]!.running).toBe(true)
    expect(await saved(A)).toMatchObject({ version: '3.0.0', enabled: true })
    expect(await saved(A)).not.toHaveProperty('recall')
  })

  it('stops a component whose turn-on was under way when the recall came', async () => {
    const { host, programs } = await setUp({ [A]: { enabled: false } })
    const slow = deferred()
    const starting = deferred()
    programs[A]!.before = (enabled) => {
      if (!enabled) return
      starting.resolve()
      return slow.promise
    }
    const turnedOn = host.setEnabled(A, true)
    await starting.promise
    await host.applyRecalls(listOf({ id: A }))
    slow.resolve()
    await turnedOn
    expect(programs[A]!.running).toBe(false)
    expect(host.isEnabled(A)).toBe(false)
  })
})

describe('a rollback from a recalled version', () => {
  const seed = { version: '2.0.0', previous: '1.0.0' }
  const list = listOf({ id: A, versions: '2.0.0' })

  it('lets go of the recall and starts the version before', async () => {
    const { host, programs, publish, saved } = await setUp({ [A]: seed })
    publish(list)
    await host.applyRecalls(list)
    expect(programs[A]!.running).toBe(false)

    const record = await host.rollback(A)
    expect(record).toMatchObject({ installedVersion: '1.0.0', enabled: true, recall: null })
    expect(programs[A]!.running).toBe(true)
    expect(await saved(A)).not.toHaveProperty('recall')
    // Forward again is what the recall names.
    await expect(host.rollback(A)).rejects.toThrow(reason.en)
  })

  it('starts a program of the generic guard as well', async () => {
    const { host, spawnProcess } = await setUp({ [A]: seed }, { drivers: false })
    await host.applyRecalls(list)
    expect(host.get(A)!.runState.state).toBe('off')
    await host.rollback(A)
    expect(host.get(A)).toMatchObject({ runState: { state: 'running' }, recall: null })
    expect(spawnProcess).toHaveBeenCalledTimes(2)
    await host.dispose()
  })

  it('leaves off one that was off before the recall', async () => {
    const { host, programs } = await setUp({ [A]: { ...seed, enabled: false } })
    await host.applyRecalls(list)
    const record = await host.rollback(A)
    expect(record).toMatchObject({ enabled: false, recall: null })
    expect(programs[A]!.running).toBe(false)
  })
})
