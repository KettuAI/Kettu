// Stands in for how Windows watches folders: once one is deleted, its watch reports a rename under
// the full path again and again until it is closed.
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, rmdirSync, type FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchThemeFolder } from '../main/theme-watch'
import { AutoSync } from '../main/sync/auto-sync'
import { FilesWatches } from './files-watch'
import { McpDiscoveryService } from './marketplace/mcp-discovery'
import { watchSettings } from './prepared'
import { ProjectRepositoryIndex } from './project-repositories'
import { UsageLogWatcher } from './usage/watcher'
import {
  RETURN_DELAYS_MS,
  WatchedFolderGoneError,
  supportsBirthtime,
  watchUntilGone,
  whenBack,
} from './watch-until-gone'

type Listener = (event: string, name: string | null) => void
type FakeStatResult = { dev: number; ino: number; birthtimeMs: number }

const { watches, fakeWatch, fakeStat } = vi.hoisted(() => ({
  watches: [] as FakeWatch[],
  fakeWatch: {
    useReal: false,
    open: null as unknown as (dir: string, listener: Listener) => unknown,
  },
  fakeStat: { override: null as ((target: string) => FakeStatResult | null) | null },
}))

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    watch: (dir: string, options: unknown, listener: Listener) =>
      fakeWatch.useReal
        ? (fs.watch as (d: string, o: unknown, l: Listener) => FSWatcher)(dir, options, listener)
        : fakeWatch.open(dir, listener),
    statSync: (target: string, ...rest: unknown[]) =>
      fakeStat.override?.(target) ??
      (fs.statSync as (...args: unknown[]) => unknown)(target, ...rest),
  }
})

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    watch: (...args: Parameters<typeof fs.watch>) => (fakeWatch.useReal ? fs.watch(...args) : []),
    stat: async (target: string, ...rest: unknown[]) =>
      fakeStat.override?.(target) ??
      (fs.stat as (...args: unknown[]) => Promise<unknown>)(target, ...rest),
  }
})

class FakeWatch extends EventEmitter {
  closed = false
  /** How often it reported its own folder as deleted. */
  storm = 0

  constructor(
    readonly dir: string,
    readonly listener: Listener,
  ) {
    super()
  }

  close(): void {
    this.closed = true
  }

  gone(): void {
    if (this.closed) return
    this.storm++
    this.listener('rename', path.toNamespacedPath(this.dir))
    setImmediate(() => this.gone())
  }
}

const open = (dir: string): FakeWatch[] => watches.filter((w) => w.dir === dir && !w.closed)

/** Deletes the folder as Windows reports it: to its parent's watch, and to its own for good. */
async function remove(dir: string): Promise<FakeWatch[]> {
  await rm(dir, { recursive: true })
  const own = watches.filter(
    (w) => !w.closed && (w.dir === dir || w.dir.startsWith(dir + path.sep)),
  )
  for (const w of open(path.dirname(dir))) w.listener('rename', path.basename(dir))
  for (const w of own) w.gone()
  return own
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

let root = ''
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-watch-gone-')))
  fakeWatch.open = (dir, listener) => {
    if (!existsSync(dir)) throw Object.assign(new Error(`no ${dir}`), { code: 'ENOENT' })
    const created = new FakeWatch(dir, listener)
    watches.push(created)
    return created as unknown as FSWatcher
  }
})
afterEach(async () => {
  vi.useRealTimers()
  fakeWatch.useReal = false
  fakeStat.override = null
  for (const w of watches.splice(0)) w.close()
  await rm(root, { recursive: true, force: true })
})

/** Every watch of the deleted folder ended with its first report. */
async function ended(own: FakeWatch[]): Promise<void> {
  expect(own.length).toBeGreaterThan(0)
  await pause(20)
  for (const w of own) {
    expect(w.closed).toBe(true)
    expect(w.storm).toBe(1)
  }
}

describe('watchUntilGone', () => {
  it('passes on what changes in the folder, and fails once with ENOENT when it is deleted', async () => {
    const seen: (string | null)[] = []
    const errors: Error[] = []
    const watcher = watchUntilGone(root, {}, (_event, name) => seen.push(name))
    watcher.on('error', (error) => errors.push(error))
    const fake = watches[0]!
    for (const name of ['a.txt', path.join('dist', 'b.js'), null, '']) {
      fake.listener('rename', name)
    }
    expect(seen).toEqual(['a.txt', path.join('dist', 'b.js'), null, ''])
    expect(fake.closed).toBe(false)

    fake.gone()
    // One that was already on its way when the watch closed.
    fake.listener('rename', path.toNamespacedPath(root))
    await ended([fake])
    expect(seen).toHaveLength(4)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(WatchedFolderGoneError)
    expect(errors[0]).toMatchObject({ code: 'ENOENT' })
  })

  it.skipIf(process.platform === 'win32')(
    'detects deleted or replaced folders on non-Windows rename events and ignores ordinary renames (#11964)',
    async () => {
      const dir = path.join(root, 'themes-linux')
      await mkdir(dir)
      const errors: Error[] = []
      const watcher = watchUntilGone(dir, { recursive: true }, () => {})
      watcher.on('error', (error) => errors.push(error))
      const fake = watches[0]!

      // Ordinary file edits/renames (which advance directory ctime) and self-events while the
      // folder is intact must not trigger gone.
      await pause(30)
      await writeFile(path.join(dir, 'other.json'), '{}')
      fake.listener('rename', 'other.json')
      fake.listener('rename', '')
      await pause(30)
      expect(errors).toEqual([])
      expect(fake.closed).toBe(false)

      // Deleting the folder and reporting an empty name (Linux inotify) triggers gone once.
      await rm(dir, { recursive: true })
      for (let i = 0; i < 10; i++) fake.listener('rename', '')
      await vi.waitFor(() => expect(errors).toHaveLength(1))
      expect(errors[0]).toBeInstanceOf(WatchedFolderGoneError)
      expect(fake.closed).toBe(true)

      // Delete + immediate recreate: even when Linux ext4 reuses the freed inode, waiting past
      // coarse timestamp granularity ensures birthtimeMs differs so watchers re-attach.
      await mkdir(dir)
      const errors2: Error[] = []
      const watcher2 = watchUntilGone(dir, { recursive: true }, () => {})
      watcher2.on('error', (error) => errors2.push(error))
      const fake2 = watches[1]!
      await pause(40)
      await rm(dir, { recursive: true })
      await mkdir(dir)
      fake2.listener('rename', path.basename(dir))
      await vi.waitFor(() => expect(errors2).toHaveLength(1))
      expect(errors2[0]).toBeInstanceOf(WatchedFolderGoneError)
      expect(fake2.closed).toBe(true)

      // Replacing the folder with a distinct inode via rename also triggers gone (#11978).
      const errorsRename: Error[] = []
      const watcherRename = watchUntilGone(dir, { recursive: true }, () => {})
      watcherRename.on('error', (error) => errorsRename.push(error))
      const fakeRename = watches[2]!
      const replacement = path.join(root, 'themes-linux-replacement')
      await mkdir(replacement)
      await rm(dir, { recursive: true })
      await rename(replacement, dir)
      fakeRename.listener('rename', path.basename(dir))
      await vi.waitFor(() => expect(errorsRename).toHaveLength(1))
      expect(errorsRename[0]).toBeInstanceOf(WatchedFolderGoneError)
      expect(fakeRename.closed).toBe(true)

      // Closing the watcher before the check settles prevents emitting gone.
      const errors3: Error[] = []
      const watcher3 = watchUntilGone(dir, { recursive: true }, () => {})
      watcher3.on('error', (error) => errors3.push(error))
      const fake3 = watches[3]!
      await rm(dir, { recursive: true })
      fake3.listener('rename', '')
      watcher3.close()
      await pause(30)
      expect(errors3).toEqual([])
    },
  )

  it.skipIf(process.platform === 'win32')(
    'emits WatchedFolderGoneError on a real fs.watch when the folder is deleted and immediately recreated (#11964)',
    async () => {
      for (const recursive of [true, false]) {
        const dir = path.join(root, `real-recreate-${recursive ? 'rec' : 'flat'}`)
        await mkdir(dir)
        if (process.platform !== 'linux') await pause(40)
        fakeWatch.useReal = true
        const watcher = watchUntilGone(dir, { recursive, persistent: false }, () => {})
        try {
          const goneError = new Promise<Error>((resolve, reject) => {
            const timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `Timed out waiting for WatchedFolderGoneError (recursive=${String(recursive)})`,
                  ),
                ),
              3_000,
            )
            watcher.on('error', (error) => {
              clearTimeout(timer)
              resolve(error)
            })
          })
          if (process.platform !== 'linux') await pause(40)
          // Replace the folder before the event loop can report its absence.
          rmdirSync(dir)
          mkdirSync(dir)
          const error = await goneError
          expect(error).toBeInstanceOf(WatchedFolderGoneError)
        } finally {
          watcher.close()
          fakeWatch.useReal = false
        }
      }
    },
    10_000,
  )

  it.skipIf(process.platform === 'win32')(
    'uses trusted birthtimeMs when dev and ino are reused and ignores untrusted birth times (#11964)',
    async () => {
      const dir = path.join(root, 'fake-stat-dir')
      await mkdir(dir)

      const runCase = async (
        first: FakeStatResult,
        second: FakeStatResult,
      ): Promise<{ errors: Error[]; closed: boolean }> => {
        let current = first
        fakeStat.override = (target) => (target === dir ? current : null)
        const errors: Error[] = []
        const watcher = watchUntilGone(dir, { recursive: true }, () => {})
        watcher.on('error', (error) => errors.push(error))
        const fake = watches.at(-1)!
        current = second
        fake.listener('rename', '')
        await pause(30)
        const closed = fake.closed
        watcher.close()
        fakeStat.override = null
        return { errors, closed }
      }

      // Same dev/ino, different valid birthtimeMs -> gone.
      const replaced = await runCase(
        { dev: 1, ino: 42, birthtimeMs: 1_700_000_000_000 },
        { dev: 1, ino: 42, birthtimeMs: 1_700_000_000_050 },
      )
      expect(replaced.errors).toHaveLength(1)
      expect(replaced.errors[0]).toBeInstanceOf(WatchedFolderGoneError)
      expect(replaced.closed).toBe(true)

      // Same dev, ino, and birthtimeMs -> not gone.
      const unchanged = await runCase(
        { dev: 1, ino: 42, birthtimeMs: 1_700_000_000_000 },
        { dev: 1, ino: 42, birthtimeMs: 1_700_000_000_000 },
      )
      expect(unchanged.errors).toEqual([])
      expect(unchanged.closed).toBe(false)

      // Untrusted birthtimeMs (0, negative, or NaN on either stat) -> not gone.
      for (const [first, second] of [
        [
          { dev: 1, ino: 42, birthtimeMs: 0 },
          { dev: 1, ino: 42, birthtimeMs: 1_700_000_000_050 },
        ],
        [
          { dev: 1, ino: 42, birthtimeMs: 1_700_000_000_000 },
          { dev: 1, ino: 42, birthtimeMs: 0 },
        ],
        [
          { dev: 1, ino: 42, birthtimeMs: 0 },
          { dev: 1, ino: 42, birthtimeMs: 0 },
        ],
        [
          { dev: 1, ino: 42, birthtimeMs: -1 },
          { dev: 1, ino: 42, birthtimeMs: 1_700_000_000_050 },
        ],
        [
          { dev: 1, ino: 42, birthtimeMs: Number.NaN },
          { dev: 1, ino: 42, birthtimeMs: 1_700_000_000_050 },
        ],
      ] as const) {
        const res = await runCase(first, second)
        expect(res.errors).toEqual([])
        expect(res.closed).toBe(false)
      }

      // Platform birth-time trust check: Linux without statx copies ctime into /proc/self.
      expect(supportsBirthtime('linux', () => ({ birthtimeMs: 0 }))).toBe(true)
      expect(supportsBirthtime('linux', () => ({ birthtimeMs: 1_700_000_000_000 }))).toBe(false)
      expect(supportsBirthtime('darwin')).toBe(true)
      expect(supportsBirthtime('openbsd')).toBe(false)
    },
  )

  it.skipIf(process.platform === 'win32')(
    'recovers watchThemeFolder after Linux-style delete and recreate (#11964)',
    async () => {
      const dir = path.join(root, 'themes-recreate')
      const read = vi.fn(async () => {})
      const stop = watchThemeFolder(dir, read)
      await vi.waitFor(() => expect(open(dir)).toHaveLength(1))
      const first = open(dir)[0]!

      await rm(dir, { recursive: true })
      first.listener('rename', '')
      await vi.waitFor(() => expect(first.closed).toBe(true))
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))

      await mkdir(dir)
      await vi.waitFor(() => expect(open(dir)).toHaveLength(1))
      const second = open(dir)[0]!
      expect(second).not.toBe(first)
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))

      second.listener('change', 'custom.json')
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3))
      stop()
    },
  )

  it.skipIf(process.platform === 'win32')(
    're-watches synced folders in AutoSync after delete and recreate (#11964)',
    async () => {
      const dir = path.join(root, 'sync-folder')
      await mkdir(dir)
      const auto = new AutoSync({
        folders: [dir],
        enabled: () => true,
        online: () => true,
        hostReady: () => false,
        ready: async () => false,
        changes: async () => null,
        handOver: async () => {},
        sync: async () => {},
        warn: () => {},
      })
      auto.update()
      expect(open(dir)).toHaveLength(1)
      const first = open(dir)[0]!

      await rm(dir, { recursive: true })
      first.listener('rename', '')
      await vi.waitFor(() => expect(first.closed).toBe(true))

      await mkdir(dir)
      await vi.waitFor(() => expect(open(dir)).toHaveLength(1))
      expect(open(dir)[0]).not.toBe(first)
      auto.stop()
    },
  )

  it('takes the path Windows reports for an absolute one', () => {
    expect(path.win32.isAbsolute('\\\\?\\C:\\work\\project\\dist')).toBe(true)
    expect(path.win32.isAbsolute('dist\\index.js')).toBe(false)
  })
})

describe('whenBack', () => {
  it('looks at growing intervals and gives up after the last', async () => {
    vi.useFakeTimers()
    const wanted = vi.fn(() => true)
    const back = vi.fn()
    whenBack(path.join(root, 'never'), wanted, back)
    for (const [index, delayMs] of RETURN_DELAYS_MS.entries()) {
      if (index > 0) expect(delayMs).toBeGreaterThan(RETURN_DELAYS_MS[index - 1]!)
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      await vi.advanceTimersByTimeAsync(delayMs)
      expect(wanted).toHaveBeenCalledTimes(index + 1)
    }
    vi.useRealTimers()
    await pause(50)
    expect(wanted).toHaveBeenCalledTimes(RETURN_DELAYS_MS.length)
    expect(back).not.toHaveBeenCalled()
  })
})

describe('a watched folder that is deleted and created again', () => {
  it('is followed again by the Files pane', async () => {
    const project = path.join(root, 'project')
    await mkdir(project)
    const changed = vi.fn()
    const files = new FilesWatches({
      platform: 'win32',
      recursive: true,
      debounceMs: 5,
      intervalMs: 5,
      changed,
      log: () => {},
    })
    files.add(project, 'port', project)
    await ended(await remove(project))
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith('port', project, null))
    changed.mockClear()

    await mkdir(project)
    await vi.waitFor(() => expect(open(project)).toHaveLength(1))
    expect(changed).toHaveBeenCalledWith('port', project, null)
    open(project)[0]!.listener('change', 'a.txt')
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith('port', project, ['a.txt']))
    files.stop()
  })

  it('is no longer waited for once nobody watches it', async () => {
    const project = path.join(root, 'project')
    await mkdir(project)
    const files = new FilesWatches({
      platform: 'win32',
      recursive: true,
      changed: () => {},
      log: () => {},
    })
    files.add(project, 'port', project)
    await remove(project)
    files.remove(project, 'port')
    await mkdir(project)
    await pause(RETURN_DELAYS_MS[0]! + 200)
    expect(open(project)).toHaveLength(0)
  })

  it('is scanned again for repositories, a subfolder as well as the project', async () => {
    const project = path.join(root, 'project')
    const dist = path.join(project, 'dist')
    await mkdir(dist, { recursive: true })
    const index = new ProjectRepositoryIndex({
      platform: process.platform,
      debounceMs: 10,
      onChange: () => {},
    })
    await index.get(project, {})
    expect(open(dist)).toHaveLength(1)

    await ended(await remove(dist))
    // The scan that follows watches the project anew.
    await vi.waitFor(() => expect(watches.filter((w) => w.dir === project)).toHaveLength(2))
    await mkdir(dist)
    for (const w of open(project)) w.listener('rename', 'dist')
    await vi.waitFor(() => expect(open(dist)).toHaveLength(1))

    await ended(await remove(project))
    await mkdir(dist, { recursive: true })
    await vi.waitFor(() => {
      expect(open(project)).toHaveLength(1)
      expect(open(dist)).toHaveLength(1)
    })
    index.dispose()
  })

  it('has its settings read again', async () => {
    const dir = path.join(root, 'agent')
    const file = path.join(dir, 'settings.json')
    await mkdir(dir)
    await writeFile(file, '{}')
    const changed = vi.fn()
    const stop = watchSettings([{ dir, names: ['settings.json'] }], changed, 10, () => {})
    await ended(await remove(dir))
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))

    await mkdir(dir)
    await writeFile(file, '{"model":"a"}')
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2))
    expect(open(dir)).toHaveLength(1)
    stop()
  })

  it('has its MCP servers looked for again', async () => {
    const dir = path.join(root, 'agent')
    const file = path.join(dir, 'mcp.json')
    await mkdir(dir)
    await writeFile(file, '{}')
    const service: McpDiscoveryService = new McpDiscoveryService({
      files: () => [{ path: file, layout: 'standard', agentId: 'antigravity' }],
      library: () => [],
      changed: () => void service.scan(),
    })
    await service.scan()
    expect(open(dir)).toHaveLength(1)
    const own = open(dir)
    // Only the folder's own watch tells: nothing watches its parent yet.
    await ended(await remove(dir))
    expect(own[0]!.closed).toBe(true)
    await vi.waitFor(() => expect(open(root)).toHaveLength(1))

    await mkdir(dir)
    open(root)[0]!.listener('rename', 'agent')
    await vi.waitFor(() => expect(open(dir)).toHaveLength(1))
    service.stop()
  })

  it('is followed again for themes', async () => {
    const dir = path.join(root, 'themes')
    const read = vi.fn(async () => {})
    const stop = watchThemeFolder(dir, read)
    await vi.waitFor(() => expect(open(dir)).toHaveLength(1))
    await ended(await remove(dir))
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))

    await mkdir(dir)
    await vi.waitFor(() => expect(open(dir)).toHaveLength(1))
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    stop()
    expect(open(dir)).toHaveLength(0)
  })

  it('is watched for usage again with the next scan', async () => {
    const dir = path.join(root, 'agent', 'logs')
    await mkdir(dir, { recursive: true })
    const usage = new UsageLogWatcher({
      home: root,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      debounceMs: 10,
      onAgentsChanged: () => {},
    })
    const targets = new Map([['codex' as const, [dir]]])
    usage.update(targets)
    await ended(await remove(dir))
    await mkdir(dir)
    usage.update(targets)
    expect(open(dir)).toHaveLength(1)
    usage.close()
  })

  it('has its usage logs walked unless every change since the last scan was named', async () => {
    const dir = path.join(root, 'agent', 'logs')
    const other = path.join(root, 'other', 'logs')
    for (const folder of [dir, other]) await mkdir(folder, { recursive: true })
    const usage = new UsageLogWatcher({
      home: root,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      debounceMs: 10,
      onAgentsChanged: () => {},
    })
    const named = (name: string) => ({ paths: [path.join(dir, name)], followed: true })
    const change = (name: string | null): void => open(dir)[0]!.listener('change', name)
    const targets = new Map([['codex' as const, [dir]]])
    usage.update(targets)
    expect(usage.take('codex')).toBeNull()
    // A folder on a network drive may never report anything.
    expect(usage.take('codex')).toBeNull()
    change('a.jsonl')
    expect(usage.take('codex')).toEqual(named('a.jsonl'))
    usage.update(targets)
    expect(usage.take('codex')).toEqual({ paths: [], followed: true })

    change('a.jsonl')
    change(null)
    expect(usage.take('codex')).toBeNull()
    change('b.jsonl')
    expect(usage.take('codex')).toEqual(named('b.jsonl'))

    // The folder is another one now, as when a link leads elsewhere.
    await rename(dir, `${dir}-old`)
    await rename(other, dir)
    usage.update(targets)
    change('a.jsonl')
    expect(usage.take('codex')).toBeNull()
    change('b.jsonl')
    expect(usage.take('codex')).toEqual(named('b.jsonl'))

    await ended(await remove(dir))
    expect(usage.take('codex')).toBeNull()
    usage.close()
  })
})
