import { EventEmitter } from 'node:events'
import type { FSWatcher } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { FileList } from '@shared/files'
import { FilesWatches } from '../files-watch'
import { BOT_LAZY_FOLDERS, createFileListCache, FilesListCache } from './files-list-cache'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const SAMPLE_LIST: FileList = {
  paths: ['README.md', 'src/index.ts'],
  folders: ['empty'],
  truncated: false,
}

describe('FilesListCache', () => {
  it('coalesces concurrent list calls across callers and answers per known digest', async () => {
    const pending = deferred<FileList>()
    const list = vi.fn(() => pending.promise)
    const onListed = vi.fn()
    const cache = new FilesListCache({
      platform: 'darwin',
      list,
      isWatched: () => false,
      onListed,
    })

    const first = cache.get('/project', undefined)
    const second = cache.get('/project', undefined)
    expect(list).toHaveBeenCalledTimes(1)

    pending.resolve(SAMPLE_LIST)
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(a.digest).toMatch(/^[0-9a-f]{32}$/)
    expect(a.unchanged).toBeUndefined()
    expect(onListed).toHaveBeenCalledTimes(1)

    // Unwatched roots coalesce in flight but do not cache across sequential calls.
    const next = deferred<FileList>()
    list.mockReturnValueOnce(next.promise)
    const third = cache.get('/project', a.digest)
    expect(list).toHaveBeenCalledTimes(2)
    next.resolve(SAMPLE_LIST)
    expect(await third).toEqual({
      paths: [],
      folders: [],
      truncated: false,
      digest: a.digest,
      unchanged: true,
    })
  })

  it('reuses cached snapshots on watched roots until invalidated or expired', async () => {
    let clock = 1_000
    let watched = true
    const list = vi.fn(async () => SAMPLE_LIST)
    const cache = new FilesListCache({
      platform: 'darwin',
      list,
      isWatched: () => watched,
      watchedTtlMs: 5_000,
      now: () => clock,
    })

    const first = await cache.get('/project', undefined)
    expect(list).toHaveBeenCalledTimes(1)

    // Warm cache hit returns unchanged without walking disk again.
    clock += 1_000
    const second = await cache.get('/project', first.digest)
    expect(list).toHaveBeenCalledTimes(1)
    expect(second).toEqual({
      paths: [],
      folders: [],
      truncated: false,
      digest: first.digest,
      unchanged: true,
    })

    // Another client without a digest receives the full cached list without re-walking.
    const third = await cache.get('/project', undefined)
    expect(list).toHaveBeenCalledTimes(1)
    expect(third).toEqual(first)

    // Past the safety TTL, the cache refreshes from disk.
    clock += 5_000
    await cache.get('/project', first.digest)
    expect(list).toHaveBeenCalledTimes(2)

    // Dropping watch disables cache reuse immediately.
    watched = false
    await cache.get('/project', first.digest)
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('prevents stale in-flight walks from repopulating cache after invalidate()', async () => {
    const firstWalk = deferred<FileList>()
    const secondWalk = deferred<FileList>()
    const list = vi
      .fn<() => Promise<FileList>>()
      .mockReturnValueOnce(firstWalk.promise)
      .mockReturnValueOnce(secondWalk.promise)
    const onListed = vi.fn()
    const cache = new FilesListCache({
      platform: 'darwin',
      list,
      isWatched: () => true,
      onListed,
    })

    const p1 = cache.get('/project', undefined)
    expect(list).toHaveBeenCalledTimes(1)

    // A mutation arrives while the first walk is still running.
    cache.invalidate('/project')

    // A new caller starts a fresh walk instead of joining the pre-invalidation one.
    const p2 = cache.get('/project', undefined)
    expect(list).toHaveBeenCalledTimes(2)

    const updated: FileList = {
      paths: ['README.md', 'src/index.ts', 'src/new.ts'],
      folders: ['empty'],
      truncated: false,
    }
    firstWalk.resolve(SAMPLE_LIST)
    secondWalk.resolve(updated)

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.paths).toEqual(SAMPLE_LIST.paths)
    expect(r2.paths).toEqual(updated.paths)
    // Only the post-invalidation walk notified the watcher and populated the cache.
    expect(onListed).toHaveBeenCalledTimes(1)
    expect(onListed).toHaveBeenCalledWith('/project', updated)

    const r3 = await cache.get('/project', r2.digest)
    expect(list).toHaveBeenCalledTimes(2)
    expect(r3.unchanged).toBe(true)
  })

  it('evicts the least recently used watched root past maxEntries and recovers after errors', async () => {
    const list = vi
      .fn<(root: string) => Promise<FileList>>()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockImplementation(async (root) => ({
        paths: [`${path.basename(root)}.ts`],
        folders: [],
        truncated: false,
      }))
    const cache = new FilesListCache({
      platform: 'darwin',
      list,
      isWatched: () => true,
      maxEntries: 2,
    })

    await expect(cache.get('/a', undefined)).rejects.toThrow('temporary failure')
    await cache.get('/a', undefined)
    await cache.get('/b', undefined)
    // Touch /a so /b becomes least recently used.
    await cache.get('/a', undefined)
    await cache.get('/c', undefined)

    const callsBefore = list.mock.calls.length
    await cache.get('/a', undefined)
    expect(list).toHaveBeenCalledTimes(callsBefore)
    await cache.get('/b', undefined)
    expect(list).toHaveBeenCalledTimes(callsBefore + 1)
  })

  it('passes BOT_LAZY_FOLDERS only for Bot workspaces and invalidates via FilesWatches', async () => {
    type Listener = (event: string, name: string | null) => void
    const listeners: Listener[] = []
    const watches = new FilesWatches({
      platform: 'darwin',
      recursive: true,
      debounceMs: 500,
      intervalMs: 500,
      watch: (...args) => {
        listeners.push(args[2])
        const emitter = new EventEmitter() as EventEmitter & { close: () => void }
        emitter.close = () => {}
        return emitter as unknown as FSWatcher
      },
      changed: () => {},
      log: () => {},
    })

    const list = vi.fn<
      (root: string, opts?: { lazyFolders?: ReadonlySet<string> }) => Promise<FileList>
    >(async () => ({
      paths: ['notes/a.md'],
      folders: [],
      partialFolders: ['tmp'],
      truncated: false,
    }))
    const botRoot = '/data/bots/bot-1/workspace'
    const cache = createFileListCache('darwin', { list }, watches, () => ({
      isWorkspaceDir: async (canonical) => canonical === botRoot,
    }))

    watches.add(botRoot, 'p1', botRoot)
    const first = await cache.get(botRoot, undefined)
    expect(list).toHaveBeenLastCalledWith(botRoot, { lazyFolders: BOT_LAZY_FOLDERS })

    // Writes inside unread partial `tmp/` do not dirty the watched snapshot.
    listeners[0]?.('change', 'tmp/scratch.bin')
    const hit = await cache.get(botRoot, first.digest)
    expect(list).toHaveBeenCalledTimes(1)
    expect(hit.unchanged).toBe(true)

    // Writes in shown folders invalidate immediately before debounce fires.
    listeners[0]?.('change', 'notes/b.md')
    await cache.get(botRoot, first.digest)
    expect(list).toHaveBeenCalledTimes(2)

    // Regular projects do not receive BOT_LAZY_FOLDERS.
    await cache.get('/projects/app', undefined)
    expect(list).toHaveBeenLastCalledWith('/projects/app', undefined)

    watches.stop()
  })
})
