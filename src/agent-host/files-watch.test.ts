import { EventEmitter } from 'node:events'
import type { FSWatcher } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FilesWatches } from './files-watch'

type Listener = (event: string, name: string | null) => void

class FakeWatcher extends EventEmitter {
  closed = false

  constructor(
    readonly dir: string,
    readonly listener: Listener,
  ) {
    super()
  }

  close(): void {
    this.closed = true
  }
}

function createFakeWatch(root: string) {
  const open = new Map<string, FakeWatcher>()
  let watchCalls = 0
  let closeCalls = 0

  const rel = (dir: string): string => {
    const r = path.relative(root, dir).split(path.sep).join('/')
    return r === '.' ? '' : r
  }

  const watch = (dir: string, _options: unknown, listener: Listener): FSWatcher => {
    watchCalls += 1
    const key = rel(dir)
    const watcher = new FakeWatcher(key, listener)
    const origClose = watcher.close.bind(watcher)
    watcher.close = () => {
      if (!watcher.closed) {
        closeCalls += 1
        if (open.get(key) === watcher) open.delete(key)
      }
      origClose()
    }
    open.set(key, watcher)
    return watcher as unknown as FSWatcher
  }

  return {
    watch,
    open,
    stats: () => ({ watchCalls, closeCalls }),
  }
}

describe('FilesWatches bounded readFolders and incremental watching', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('handles 8000 distinct read folders incrementally with linear work and watches recent folders', () => {
    vi.useFakeTimers()
    const root = '/project'
    const fake = createFakeWatch(root)
    const changed = vi.fn()
    const files = new FilesWatches({
      platform: 'linux',
      recursive: false,
      folderLimit: 2000,
      debounceMs: 10,
      intervalMs: 10,
      watch: fake.watch,
      changed,
      log: () => {},
    })

    files.add(root, 'p1', root)
    expect(fake.open.has('')).toBe(true)

    const sortSpy = vi.spyOn(Array.prototype, 'sort')
    const total = 8000
    for (let i = 0; i < total; i++) {
      files.read(root, `dir/${String(i).padStart(4, '0')}`)
    }
    expect(sortSpy).toHaveBeenCalledTimes(0)
    sortSpy.mockRestore()

    const { watchCalls, closeCalls } = fake.stats()
    // 1 root watcher + 1 watcher per distinct read folder, strictly linear in N.
    expect(watchCalls).toBe(total + 1)
    expect(closeCalls).toBe(total - 1999)
    expect(fake.open.size).toBe(2000)
    expect(fake.open.has('')).toBe(true)
    expect(fake.open.has('dir/0000')).toBe(false)
    expect(fake.open.has('dir/7999')).toBe(true)

    // Most recently read folder still reports changes.
    fake.open.get('dir/7999')!.listener('change', 'file.ts')
    vi.advanceTimersByTime(20)
    expect(changed).toHaveBeenCalledWith('p1', root, ['dir/7999/file.ts'])

    files.stop()
    expect(fake.open.size).toBe(0)
  })

  it('treats re-reading a folder as recently used when evicting read folders', () => {
    const root = '/project'
    const fake = createFakeWatch(root)
    const files = new FilesWatches({
      platform: 'linux',
      recursive: false,
      folderLimit: 4, // root + 3 folders
      watch: fake.watch,
      changed: () => {},
      log: () => {},
    })

    files.add(root, 'p1', root)
    files.read(root, 'a')
    files.read(root, 'b')
    files.read(root, 'c')
    expect([...fake.open.keys()].sort()).toEqual(['', 'a', 'b', 'c'])

    // Touch 'a' so 'b' becomes the least recently used.
    files.read(root, 'a')
    files.read(root, 'd')
    expect([...fake.open.keys()].sort()).toEqual(['', 'a', 'c', 'd'])
    expect(fake.open.has('b')).toBe(false)

    files.stop()
  })

  it('evicts the deepest listed-only folder before shallow listed folders when read folders fill the limit', () => {
    const root = '/project'
    const fake = createFakeWatch(root)
    const files = new FilesWatches({
      platform: 'linux',
      recursive: false,
      folderLimit: 4, // root + 3 folders
      watch: fake.watch,
      changed: () => {},
      log: () => {},
    })

    files.add(root, 'p1', root)
    files.listed(root, {
      paths: [],
      folders: ['alpha', 'beta', 'alpha/sub', 'alpha/sub/deep'],
      truncated: false,
    })
    // Shallow first: '', 'alpha', 'beta', 'alpha/sub'.
    expect([...fake.open.keys()].sort()).toEqual(['', 'alpha', 'alpha/sub', 'beta'])

    // Opening a deep folder evicts the deepest listed-only folder ('alpha/sub'), keeping shallow ones.
    files.read(root, 'alpha/sub/deep')
    expect([...fake.open.keys()].sort()).toEqual(['', 'alpha', 'alpha/sub/deep', 'beta'])

    // Opening another folder evicts the remaining listed-only folder ('beta').
    files.read(root, 'ignored/pkg')
    expect([...fake.open.keys()].sort()).toEqual(['', 'alpha', 'alpha/sub/deep', 'ignored/pkg'])

    files.stop()
  })

  it('bounds readFolders by LRU on recursive platforms too', () => {
    vi.useFakeTimers()
    const root = '/project'
    const fake = createFakeWatch(root)
    const changed = vi.fn()
    const files = new FilesWatches({
      platform: 'darwin',
      recursive: true,
      folderLimit: 3,
      debounceMs: 10,
      intervalMs: 10,
      watch: fake.watch,
      changed,
      log: () => {},
    })

    files.add(root, 'p1', root)
    files.listed(root, {
      paths: [],
      folders: [],
      ignoredFolders: ['ignored'],
      truncated: false,
    })

    files.read(root, 'ignored/a')
    files.read(root, 'ignored/b')
    files.read(root, 'ignored/c')
    // Touch 'ignored/a' so 'ignored/b' is evicted when 'ignored/d' is read.
    files.read(root, 'ignored/a')
    files.read(root, 'ignored/d')

    const rootWatcher = fake.open.get('')!
    rootWatcher.listener('change', 'ignored/b/file.txt')
    vi.advanceTimersByTime(20)
    expect(changed).not.toHaveBeenCalled()

    rootWatcher.listener('change', 'ignored/a/file.txt')
    rootWatcher.listener('change', 'ignored/d/file.txt')
    vi.advanceTimersByTime(20)
    expect(changed).toHaveBeenCalledWith(
      'p1',
      root,
      expect.arrayContaining(['ignored/a/file.txt', 'ignored/d/file.txt']),
    )

    files.stop()
  })

  it('ignores .git folders passed to read without taking a watch slot', () => {
    const root = '/project'
    const fake = createFakeWatch(root)
    const files = new FilesWatches({
      platform: 'linux',
      recursive: false,
      folderLimit: 3,
      watch: fake.watch,
      changed: () => {},
      log: () => {},
    })

    files.add(root, 'p1', root)
    files.read(root, '.git/objects')
    files.read(root, 'src')
    expect([...fake.open.keys()].sort()).toEqual(['', 'src'])

    files.stop()
  })

  it('suppresses events inside unread partialFolders until opened and fires onDirty immediately', () => {
    vi.useFakeTimers()
    const root = '/bot/workspace'
    const fake = createFakeWatch(root)
    const changed = vi.fn()
    const dirty = vi.fn()
    const files = new FilesWatches({
      platform: 'darwin',
      recursive: true,
      debounceMs: 200,
      intervalMs: 200,
      watch: fake.watch,
      changed,
      onDirty: dirty,
      log: () => {},
    })

    expect(files.isWatching(root)).toBe(false)
    files.add(root, 'p1', root)
    expect(files.isWatching(root)).toBe(true)

    files.listed(root, {
      paths: ['notes/a.md', 'partial-with-files/shown.ts'],
      folders: [],
      partialFolders: ['tmp', 'partial-with-files'],
      truncated: false,
    })

    const rootWatcher = fake.open.get('')!
    // Unread partial folder `tmp` does not fire onDirty or changed until opened.
    rootWatcher.listener('change', 'tmp/sub/scratch.txt')
    expect(dirty).not.toHaveBeenCalled()
    vi.advanceTimersByTime(300)
    expect(changed).not.toHaveBeenCalled()

    // A partially listed folder that already has files in `paths` still notifies.
    rootWatcher.listener('change', 'partial-with-files/other.ts')
    expect(dirty).toHaveBeenCalledTimes(1)
    expect(dirty).toHaveBeenCalledWith(root)
    expect(changed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(300)
    expect(changed).toHaveBeenCalledWith('p1', root, ['partial-with-files/other.ts'])

    // Once `tmp` is opened on demand via `read`, direct changes inside `tmp` report normally.
    files.read(root, 'tmp')
    rootWatcher.listener('change', 'tmp/active.txt')
    expect(dirty).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(300)
    expect(changed).toHaveBeenCalledWith('p1', root, ['tmp/active.txt'])

    // Unwatching the last port marks the root dirty and drops isWatching.
    files.remove(root, 'p1')
    expect(files.isWatching(root)).toBe(false)
    expect(dirty).toHaveBeenCalledTimes(3)
  })

  it('reports isWatching false when a non-recursive watcher exceeds folderLimit', () => {
    const root = '/project'
    const fake = createFakeWatch(root)
    const files = new FilesWatches({
      platform: 'linux',
      recursive: false,
      folderLimit: 2, // root + 1 folder
      watch: fake.watch,
      changed: () => {},
      log: () => {},
    })

    files.add(root, 'p1', root)
    expect(files.isWatching(root)).toBe(true)

    files.listed(root, {
      paths: ['a/1.ts', 'b/2.ts'],
      folders: [],
      truncated: false,
    })
    expect(files.isWatching(root)).toBe(false)

    files.stop()
  })
})
