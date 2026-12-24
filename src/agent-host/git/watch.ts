// 监听仓库的 git 目录，在引用或暂存区发生变化时按防抖窗口通知调用方。

import type { FSWatcher } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { watchUntilGone } from '../watch-until-gone'

export type WatchFn = (
  path: string,
  options: { recursive?: boolean; persistent: boolean },
  listener: (event: string, filename: string | Buffer | null) => void,
) => FSWatcher

/** 一次 git 目录变更涉及的失效维度。 */
export interface GitDirChange {
  /** HEAD、refs、packed-refs、FETCH_HEAD、MERGE_HEAD、REBASE_HEAD、config 等引用/操作状态变化。 */
  refs: boolean
  /** index 或工作区暂存状态变化。 */
  worktree: boolean
}

export interface GitDirWatchOptions {
  gitDir: string
  /** 共享的 refs 与 config 目录；在 linked worktree 中与 `gitDir` 不同。 */
  commonDir: string
  /** 防抖静默时间（毫秒）。 */
  debounceMs?: number
  /** 连续突发事件的最长等待上报时间（毫秒）。 */
  maxWaitMs?: number
  /** 防抖前即时回调，用于第一时间推进缓存纪元避免窗口期内读脏。 */
  onDirty?(change: GitDirChange): void
  /** 每批相关变更防抖完成后调用一次，或 watcher 失败时调用一次。 */
  onChange(change?: GitDirChange): void
  onError(error: Error): void
  watch?: WatchFn
}

export interface GitDirWatch {
  readonly mode: 'recursive' | 'fallback'
  /** watcher 失败后变为 false，调用方应重新建立监听。 */
  readonly alive: boolean
  close(): void
}

const DEBOUNCE_MS = 300
const MAX_WAIT_MS = 2000

/** 属于引用/操作状态变更的顶级文件或目录名。 */
const REFS_ENTRIES: ReadonlySet<string> = new Set([
  'HEAD',
  'refs',
  'packed-refs',
  'FETCH_HEAD',
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'ORIG_HEAD',
  'rebase-merge',
  'rebase-apply',
  'config',
])

const IGNORED_TOP_LEVEL: ReadonlySet<string> = new Set([
  'objects',
  'logs',
  'worktrees',
  'fsmonitor--daemon',
  'fsmonitor--daemon.ipc',
  'gc.pid',
  'gc.log',
])

/** Ignores internal git/fsmonitor/OS noise that must not re-trigger repository refreshes. */
export function shouldIgnore(filename: string | null): boolean {
  if (filename === null || filename === '') return false
  const segments = filename.split(/[\\/]/).filter(Boolean)
  const first = segments[0]
  if (first !== undefined && IGNORED_TOP_LEVEL.has(first)) return true
  const last = segments[segments.length - 1] ?? ''
  return last === '.DS_Store' || last.endsWith('.lock')
}

/** 根据监听目标类型与变更文件名判定失效维度（refs / worktree）。 */
export function classifyGitDirChange(filename: string | null, isRefsDir: boolean): GitDirChange {
  if (isRefsDir) return { refs: true, worktree: false }
  if (filename === null || filename === '') return { refs: true, worktree: true }
  const segments = filename.split(/[\\/]/).filter(Boolean)
  const first = segments[0] ?? ''
  if (first === 'index') return { refs: false, worktree: true }
  if (REFS_ENTRIES.has(first)) {
    // HEAD、MERGE/REBASE 等变更通常同时影响暂存区与工作区视图，保守标记两类失效。
    return {
      refs: true,
      worktree: first !== 'FETCH_HEAD' && first !== 'refs' && first !== 'packed-refs',
    }
  }
  return { refs: false, worktree: true }
}

export async function watchGitDir(options: GitDirWatchOptions): Promise<GitDirWatch> {
  const watch = options.watch ?? watchUntilGone
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS
  const watchers: FSWatcher[] = []
  let closed = false
  let alive = true
  let timer: ReturnType<typeof setTimeout> | null = null
  let burstStart = 0
  let pendingRefs = false
  let pendingWorktree = false

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    pendingRefs = false
    pendingWorktree = false
  }

  const fire = (): void => {
    timer = null
    const change: GitDirChange = { refs: pendingRefs, worktree: pendingWorktree }
    pendingRefs = false
    pendingWorktree = false
    if (!closed) options.onChange(change)
  }
  const trigger = (change: GitDirChange): void => {
    if (closed) return
    pendingRefs = pendingRefs || change.refs
    pendingWorktree = pendingWorktree || change.worktree
    options.onDirty?.(change)
    const now = Date.now()
    if (timer === null) burstStart = now
    else clearTimeout(timer)
    timer = setTimeout(fire, Math.max(0, Math.min(debounceMs, burstStart + maxWaitMs - now)))
    timer.unref()
  }

  const closeAll = (): void => {
    for (const watcher of watchers.splice(0)) {
      try {
        watcher.close()
      } catch {
        // Ignore close errors while tearing down watchers.
      }
    }
  }

  const add = (path: string, recursive: boolean, isRefsDir: boolean): void => {
    const watcher = watch(path, { recursive, persistent: false }, (_event, filename) => {
      if (closed || !alive) return
      const name = filename === null ? null : filename.toString()
      if (!shouldIgnore(name)) trigger(classifyGitDirChange(name, isRefsDir))
    })
    watchers.push(watcher)
    watcher.on('error', (error) => {
      if (closed || !alive) return
      alive = false
      closeAll()
      options.onError(error)
      trigger({ refs: true, worktree: true })
    })
  }

  let mode: GitDirWatch['mode'] = 'recursive'
  try {
    add(options.gitDir, true, false)
    if (options.commonDir !== options.gitDir) {
      add(join(options.commonDir, 'refs'), true, true)
      add(options.commonDir, false, false)
    }
  } catch {
    // Fall back to non-recursive per-directory watching when recursive watching fails.
    closeAll()
    clearTimer()
    mode = 'fallback'
    for (const target of await fallbackTargets(options.gitDir, options.commonDir)) {
      try {
        add(target.path, false, target.isRefsDir)
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        if (target.optional && isEnoent(err)) continue
        alive = false
        closeAll()
        clearTimer()
        options.onError(err)
        break
      }
    }
    if (watchers.length === 0) alive = false
  }

  return {
    mode,
    get alive() {
      return !closed && alive
    },
    close() {
      closed = true
      alive = false
      clearTimer()
      closeAll()
    },
  }
}

interface FallbackTarget {
  path: string
  isRefsDir: boolean
  optional?: boolean
}

function isEnoent(error: Error): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

// Watches the git dir plus the shared branch and remote ref subdirectories, one level at a time.
async function fallbackTargets(gitDir: string, commonDir: string): Promise<FallbackTarget[]> {
  const targets: FallbackTarget[] = []
  if (gitDir !== commonDir) {
    targets.push({ path: gitDir, isRefsDir: false })
  }
  const remotesDir = join(commonDir, 'refs', 'remotes')
  targets.push(
    { path: commonDir, isRefsDir: false },
    { path: join(commonDir, 'refs', 'heads'), isRefsDir: true },
    { path: remotesDir, isRefsDir: true, optional: true },
  )
  try {
    const remotes = await readdir(remotesDir, { withFileTypes: true })
    for (const entry of remotes) {
      if (entry.isDirectory()) {
        targets.push({ path: join(remotesDir, entry.name), isRefsDir: true })
      }
    }
  } catch {
    // Directory may not exist yet before any remote has been fetched.
  }
  return targets
}

export type StartGitDirWatch = (options: GitDirWatchOptions) => Promise<GitDirWatch>

/**
 * 在同一仓库的多个持有者之间共享同一个 git 目录 watcher；若底层 watcher 失效，
 * 下次 acquire 会创建新实例，旧持有者按自身感知自行释放。
 */
export function createGitDirWatchPool(
  start: StartGitDirWatch = watchGitDir,
  keyOf: (path: string) => string = (path) => path,
): { acquire(options: GitDirWatchOptions): Promise<GitDirWatch>; size(): number } {
  interface Owner {
    onDirty?(change: GitDirChange): void
    onChange(change?: GitDirChange): void
    onError(error: Error): void
  }
  interface Shared {
    watch: GitDirWatch | null
    starting: Promise<GitDirWatch>
    owners: Set<Owner>
  }
  const shared = new Map<string, Shared>()

  return {
    async acquire(options) {
      const key = `${keyOf(options.gitDir)}\0${keyOf(options.commonDir)}`
      let entry = shared.get(key)
      if (entry?.watch && !entry.watch.alive) entry = undefined
      const owner: Owner = {
        onDirty: options.onDirty,
        onChange: options.onChange,
        onError: options.onError,
      }
      if (!entry) {
        const created: Shared = {
          watch: null,
          starting: Promise.resolve(null as unknown as GitDirWatch),
          owners: new Set([owner]),
        }
        created.starting = start({
          ...options,
          onDirty: (change) => {
            for (const item of [...created.owners]) item.onDirty?.(change)
          },
          onChange: (change) => {
            for (const item of [...created.owners]) item.onChange(change)
          },
          onError: (error) => {
            if (created.watch && !created.watch.alive && shared.get(key) === created) {
              shared.delete(key)
            }
            for (const item of [...created.owners]) item.onError(error)
          },
        }).then(
          (watch) => {
            created.watch = watch
            if (!watch.alive && shared.get(key) === created) shared.delete(key)
            if (created.owners.size === 0) {
              watch.close()
              if (shared.get(key) === created) shared.delete(key)
            }
            return watch
          },
          (error: unknown) => {
            if (shared.get(key) === created) shared.delete(key)
            throw error
          },
        )
        shared.set(key, created)
        entry = created
      } else {
        entry.owners.add(owner)
      }
      const current = entry
      let watch: GitDirWatch
      try {
        watch = await current.starting
      } catch (error) {
        current.owners.delete(owner)
        throw error
      }
      let closed = false
      return {
        mode: watch.mode,
        get alive() {
          return !closed && watch.alive
        },
        close() {
          if (closed) return
          closed = true
          current.owners.delete(owner)
          if (current.owners.size > 0) return
          watch.close()
          if (shared.get(key) === current) shared.delete(key)
        },
      }
    },
    size: () => shared.size,
  }
}
