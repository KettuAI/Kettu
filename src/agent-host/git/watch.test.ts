import { EventEmitter } from 'node:events'
import { existsSync, type FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Exec, ExecResult } from './exec'
import { createGitService } from './service'
import { WatchedFolderGoneError } from '../watch-until-gone'
import { createGitDirWatchPool, watchGitDir, type GitDirChange, type WatchFn } from './watch'

const OID_1 = '1'.repeat(40)
const OID_2 = '2'.repeat(40)

interface FakeWatcherRecord {
  path: string
  recursive: boolean
  closed: number
  emitter: EventEmitter
  listener: (event: string, filename: string | Buffer | null) => void
}

function createFakeWatch(
  shouldThrow: (path: string, opts: { recursive?: boolean; persistent: boolean }) => Error | null,
) {
  const calls: Array<{ path: string; recursive: boolean }> = []
  const created: FakeWatcherRecord[] = []

  const watch: WatchFn = (path, opts, listener) => {
    const recursive = opts.recursive === true
    calls.push({ path, recursive })
    const err = shouldThrow(path, opts)
    if (err) throw err

    const emitter = new EventEmitter()
    const record: FakeWatcherRecord = { path, recursive, closed: 0, emitter, listener }
    created.push(record)

    return Object.assign(emitter, {
      close() {
        record.closed += 1
      },
      ref() {
        return this
      },
      unref() {
        return this
      },
    }) as unknown as FSWatcher
  }

  return { watch, calls, created }
}

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

function ok(stdout = '', durationMs = 5): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '', durationMs }
}

describe('watchGitDir synchronous fallback failure handling (#8309)', () => {
  const tempDirs: string[] = []

  async function fakeGitDir(): Promise<string> {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'kettu-watch-refs-')))
    tempDirs.push(root)
    await mkdir(join(root, '.git', 'refs', 'heads'), { recursive: true })
    return join(root, '.git')
  }

  afterEach(async () => {
    vi.useRealTimers()
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('polls after a total synchronous fallback failure without triggering refresh storms', async () => {
    const gitDir = '/mock/repo/.git'
    const errors: Error[] = []
    const dirty: GitDirChange[] = []
    const changes: Array<GitDirChange | undefined> = []

    const fake = createFakeWatch((_path, opts) =>
      opts.recursive
        ? errnoError('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'recursive unsupported')
        : errnoError('ENOSPC', 'ENOSPC: System limit for number of file watchers reached'),
    )

    const handle = await watchGitDir({
      gitDir,
      commonDir: gitDir,
      watch: fake.watch,
      onDirty: (change) => dirty.push(change),
      onChange: (change) => changes.push(change),
      onError: (error) => errors.push(error),
    })

    expect(handle.mode).toBe('polling')
    expect(handle.alive).toBe(false)
    expect(handle.open).toBe(true)
    expect(fake.created).toHaveLength(0)
    // Stops immediately on the first fatal fallback error instead of retrying remaining targets.
    expect(fake.calls).toEqual([
      { path: gitDir, recursive: true },
      { path: gitDir, recursive: false },
    ])
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('ENOSPC')
    expect(dirty).toEqual([])
    expect(changes).toEqual([])

    handle.close()
    expect(handle.alive).toBe(false)
    expect(handle.open).toBe(false)
  })

  it('polls and closes previously opened watchers on partial fallback failure', async () => {
    const gitDir = await fakeGitDir()
    const headsDir = join(gitDir, 'refs', 'heads')
    const errors: Error[] = []
    const dirty: GitDirChange[] = []
    const changes: Array<GitDirChange | undefined> = []

    const fake = createFakeWatch((path, opts) => {
      if (opts.recursive) {
        return errnoError('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'recursive unsupported')
      }
      if (path === headsDir) {
        return errnoError('ENOSPC', 'ENOSPC: System limit for number of file watchers reached')
      }
      return null
    })

    const handle = await watchGitDir({
      gitDir,
      commonDir: gitDir,
      debounceMs: 10,
      watch: fake.watch,
      onDirty: (change) => dirty.push(change),
      onChange: (change) => changes.push(change),
      onError: (error) => errors.push(error),
    })

    expect(handle.mode).toBe('polling')
    expect(handle.alive).toBe(false)
    expect(fake.created.map((record) => record.path)).toEqual([gitDir, join(gitDir, 'refs')])
    expect(fake.created.every((record) => record.closed === 1)).toBe(true)
    // Does not attempt any other folder after refs/heads failed.
    expect(fake.calls).toEqual([
      { path: gitDir, recursive: true },
      { path: gitDir, recursive: false },
      { path: join(gitDir, 'refs'), recursive: false },
      { path: headsDir, recursive: false },
    ])
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('ENOSPC')

    // Late events or errors on the torn-down watcher must be ignored.
    fake.created[0]?.listener('change', 'HEAD')
    fake.created[0]?.emitter.emit('error', new Error('late error'))
    expect(dirty).toEqual([])
    expect(changes).toEqual([])
    expect(errors).toHaveLength(1)
  })

  it('closes all earlier watchers when a remote subdirectory watch throws during fallback', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'kettu-watch-fallback-')))
    tempDirs.push(root)
    const gitDir = join(root, '.git')
    const headsDir = join(gitDir, 'refs', 'heads')
    const remotesDir = join(gitDir, 'refs', 'remotes')
    const originDir = join(remotesDir, 'origin')
    await mkdir(headsDir, { recursive: true })
    await mkdir(originDir, { recursive: true })

    const errors: Error[] = []
    const fake = createFakeWatch((path, opts) => {
      if (opts.recursive) return errnoError('ENOSPC', 'recursive watch failed')
      if (path === originDir) return errnoError('EMFILE', 'EMFILE: too many open files')
      return null
    })

    const handle = await watchGitDir({
      gitDir,
      commonDir: gitDir,
      watch: fake.watch,
      onChange: () => {},
      onError: (error) => errors.push(error),
    })

    expect(handle.mode).toBe('polling')
    expect(handle.alive).toBe(false)
    expect(fake.created.map((record) => record.path)).toEqual(
      expect.arrayContaining([gitDir, join(gitDir, 'refs'), remotesDir]),
    )
    expect(fake.created.every((record) => record.closed === 1)).toBe(true)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('EMFILE')
  })

  it('cleans up both gitDir and commonDir watchers on linked worktree partial fallback failure', async () => {
    const commonDir = await fakeGitDir()
    const gitDir = join(commonDir, 'worktrees', 'wt1')
    const commonHeadsDir = join(commonDir, 'refs', 'heads')
    const errors: Error[] = []

    const fake = createFakeWatch((path, opts) => {
      if (opts.recursive) {
        return errnoError('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'recursive unsupported')
      }
      if (path === commonHeadsDir) {
        return errnoError('EACCES', 'EACCES: permission denied')
      }
      return null
    })

    const handle = await watchGitDir({
      gitDir,
      commonDir,
      watch: fake.watch,
      onChange: () => {},
      onError: (error) => errors.push(error),
    })

    expect(handle.mode).toBe('polling')
    expect(handle.alive).toBe(false)
    expect(fake.created.map((record) => record.path)).toEqual(
      expect.arrayContaining([gitDir, commonDir, join(commonDir, 'refs')]),
    )
    expect(fake.created.every((record) => record.closed === 1)).toBe(true)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('EACCES')
  })

  it('stays dead when the git dir itself is not there', async () => {
    const gitDir = '/mock/gone/.git'
    const errors: Error[] = []
    const fake = createFakeWatch(() => errnoError('ENOENT', 'no such file or directory'))
    const handle = await watchGitDir({
      gitDir,
      commonDir: gitDir,
      watch: fake.watch,
      onChange: () => {},
      onError: (error) => errors.push(error),
    })
    expect(handle.alive).toBe(false)
    expect(handle.open).toBe(false)
    expect(errors).toHaveLength(1)
  })

  it('closes sibling watchers and reports error once on asynchronous watcher failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const gitDir = '/mock/async-err/.git'
    const errors: Error[] = []
    const dirty: GitDirChange[] = []
    const changes: Array<GitDirChange | undefined> = []

    const fake = createFakeWatch((_path, opts) =>
      opts.recursive
        ? errnoError('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'recursive unsupported')
        : null,
    )

    const handle = await watchGitDir({
      gitDir,
      commonDir: gitDir,
      debounceMs: 25,
      watch: fake.watch,
      onDirty: (change) => dirty.push(change),
      onChange: (change) => changes.push(change),
      onError: (error) => errors.push(error),
    })

    expect(handle.alive).toBe(true)
    expect(fake.created.length).toBeGreaterThan(1)

    // The folders of refs that are not there are let go of at once.
    expect(fake.created[0]?.closed).toBe(0)
    fake.created[0]?.emitter.emit('error', errnoError('ENOSPC', 'async watcher error'))
    fake.created[1]?.emitter.emit('error', errnoError('ENOSPC', 'secondary watcher error'))

    expect(handle.alive).toBe(false)
    expect(fake.created.every((record) => record.closed === 1)).toBe(true)
    expect(errors).toHaveLength(1)
    expect(dirty).toEqual([{ refs: true, worktree: true }])

    await vi.advanceTimersByTimeAsync(30)
    expect(changes).toEqual([{ refs: true, worktree: true }])
  })
})

describe('createGitDirWatchPool and GitService recovery after fallback failure (#8309)', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('shares a watch that polls and has it try again on the next acquire', async () => {
    const gitDir = '/mock/pool-retry/.git'
    let failWatches = true
    const errors: Error[] = []

    const fake = createFakeWatch(() =>
      failWatches ? errnoError('ENOSPC', 'ENOSPC: no space left on device') : null,
    )
    const pool = createGitDirWatchPool(watchGitDir)

    const first = await pool.acquire({
      gitDir,
      commonDir: gitDir,
      watch: fake.watch,
      onChange: () => {},
      onError: (error) => errors.push(error),
    })

    expect(first.mode).toBe('polling')
    expect(first.alive).toBe(false)
    expect(errors).toHaveLength(1)
    expect(pool.size()).toBe(1)

    failWatches = false
    const recovered = await pool.acquire({
      gitDir,
      commonDir: gitDir,
      watch: fake.watch,
      onChange: () => {},
      onError: (error) => errors.push(error),
    })

    expect(recovered.mode).toBe('recursive')
    expect(recovered.alive).toBe(true)
    expect(pool.size()).toBe(1)

    expect(first.alive).toBe(true)
    first.close()
    expect(recovered.alive).toBe(true)
    expect(pool.size()).toBe(1)

    recovered.close()
    expect(recovered.alive).toBe(false)
    expect(pool.size()).toBe(0)
  })

  it('invalidates cached status and base refs after synchronous fallback failure and retries watching', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'kettu-watch-stale-')))
    tempDirs.push(root)
    const gitDir = join(root, '.git')
    const originMainRef = join(gitDir, 'refs', 'remotes', 'origin', 'main')
    await mkdir(join(gitDir, 'refs', 'heads'), { recursive: true })
    await mkdir(join(gitDir, 'refs', 'remotes', 'origin'), { recursive: true })
    await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/feat\n')
    await writeFile(join(gitDir, 'refs', 'heads', 'main'), `${OID_1}\n`)
    await writeFile(originMainRef, `${OID_1}\n`)

    let clock = 1_000_000
    let failWatches = true
    let watchAttempts = 0
    let fallbackFailures = 0
    let recoveredWatchers = 0
    let statusCalls = 0
    let revListCalls = 0
    let behindCount = 0

    const watch: WatchFn = (path, opts, listener) => {
      if (opts.recursive) watchAttempts += 1
      if (failWatches) {
        if (opts.recursive) {
          throw errnoError('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'recursive unsupported')
        }
        if (path === join(gitDir, 'refs', 'heads')) {
          fallbackFailures += 1
          throw errnoError('ENOSPC', 'ENOSPC: watch limit reached')
        }
      } else if (opts.recursive) {
        recoveredWatchers += 1
      }
      const emitter = new EventEmitter()
      void listener
      return Object.assign(emitter, {
        close() {},
        ref() {
          return this
        },
        unref() {
          return this
        },
      }) as unknown as FSWatcher
    }

    const exec: Exec = async (_file, args) => {
      const cmd = args[0]
      if (cmd === 'rev-parse') return ok(`${root}\n${gitDir}\n${gitDir}\n`)
      if (cmd === 'status') {
        statusCalls += 1
        return ok(`# branch.oid ${OID_2}\0# branch.head feat\0`, 50)
      }
      if (cmd === 'config') return ok('remote.origin.url\ngit@github.com:KettuAI/Kettu.git\0')
      if (cmd === 'for-each-ref') return ok('refs/remotes/origin/main\0\n')
      if (cmd === 'rev-list') {
        if (args.includes('--left-right')) {
          revListCalls += 1
          return ok(`${behindCount}\t1\n`)
        }
        return ok(`${OID_2}\n`)
      }
      if (cmd === 'log') return ok(`${OID_2}\x00feat commit\x001700000000\n`)
      return ok('')
    }

    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch, debounceMs: 10, now: () => clock },
    )

    service.retain(root, 'win-1')
    const initial = await service.status(root)
    expect(initial.base).toEqual({ name: 'origin/main', ahead: 1, behind: 0 })
    await vi.waitFor(() => expect(fallbackFailures).toBe(1))
    await new Promise<void>((resolve) => setImmediate(resolve))

    // External fetch updates origin/main without changing HEAD or FETCH_HEAD, inside statusFreshMs.
    clock += 200
    behindCount = 3
    await writeFile(originMainRef, `${OID_2}\nupdated\n`)
    const bumpedTime = new Date(Date.now() + 10_000)
    await utimes(originMainRef, bumpedTime, bumpedTime)

    const refreshed = await service.status(root)
    expect(statusCalls).toBe(2)
    expect(revListCalls).toBe(2)
    expect(refreshed.base).toEqual({ name: 'origin/main', ahead: 1, behind: 3 })
    // ensureWatcher retried acquiring the watcher instead of trusting the dead fallback handle.
    await vi.waitFor(() => expect(fallbackFailures).toBe(2))
    await new Promise<void>((resolve) => setImmediate(resolve))

    // Once watch capacity recovers, the next refresh attaches a live watcher and restores caching.
    failWatches = false
    clock += 200
    await service.status(root)
    expect(statusCalls).toBe(3)
    await vi.waitFor(() => expect(recoveredWatchers).toBe(1))
    expect(watchAttempts).toBe(3)

    // Once it watches again, what was read is kept.
    await vi.waitFor(async () => {
      const before = statusCalls
      clock += 200
      await service.status(root)
      expect(statusCalls).toBe(before)
    })

    await service.dispose()
  })

  it('watches a git dir again that was deleted and then created again', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'kettu-watch-back-')))
    tempDirs.push(root)
    const gitDir = join(root, '.git')
    const create = async (): Promise<void> => {
      await mkdir(gitDir)
      await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    }
    await create()
    const fake = createFakeWatch(() => null)
    const exec: Exec = async (_file, args) => {
      if (!existsSync(gitDir)) {
        const stderr = 'fatal: not a git repository (or any of the parent directories): .git'
        return { ...ok(), code: 128, stderr, message: stderr }
      }
      if (args[0] === 'rev-parse') return ok(`${root}\n${gitDir}\n${gitDir}\n`)
      if (args[0] === 'status') return ok(`# branch.oid ${OID_2}\0# branch.head main\0`)
      return ok('')
    }
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: fake.watch, debounceMs: 10 },
    )
    try {
      service.retain(root, 'win-1')
      await service.status(root)
      await vi.waitFor(() => expect(fake.created).toHaveLength(1))
      await new Promise<void>((resolve) => setImmediate(resolve))

      await rm(gitDir, { recursive: true })
      fake.created[0]!.emitter.emit('error', new WatchedFolderGoneError(gitDir))
      expect(fake.created[0]!.closed).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(fake.created).toHaveLength(1)

      await create()
      await vi.waitFor(() => expect(fake.created).toHaveLength(2))
      expect(fake.created[1]!.closed).toBe(0)
    } finally {
      await service.dispose()
    }
  })
})
