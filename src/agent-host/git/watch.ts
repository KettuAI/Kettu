// 监听仓库的 git 目录，在引用或暂存区发生变化时按防抖窗口通知调用方。

import type { FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { watchUntilGone } from '../watch-until-gone'
import { isGone, REF_FOLDERS_MAX, RefFolders, tooMany } from './ref-folders'
import { RefPoll } from './ref-poll'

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
  /** How often to look while nothing can be watched. */
  pollMs?: number
  /** How many folders of refs are watched one by one at most. */
  maxRefFolders?: number
}

export interface GitDirWatch {
  /** `polling` looks now and then, since the system cannot watch all that is needed. */
  readonly mode: 'recursive' | 'fallback' | 'polling'
  /** Whether a change is told at once, so that what was read before is still right. */
  readonly alive: boolean
  /** Whether changes are told at all, if late; once false the caller starts a new watch. */
  readonly open: boolean
  /** Tries to watch again while it only polls. */
  retry(): Promise<void>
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
  'sequencer',
  'ORIG_HEAD',
  'rebase-merge',
  'rebase-apply',
  'config',
])

/** Where a git dir has its refs: a file for each, or the tables of a repository that uses them. */
const REF_FOLDERS: readonly string[] = ['refs', 'reftable']
const POLLED_FILES: readonly string[] = [
  ...[...REFS_ENTRIES].filter((name) => name !== 'refs'),
  'index',
]

const IGNORED_TOP_LEVEL: ReadonlySet<string> = new Set([
  'objects',
  'logs',
  'worktrees',
  'fsmonitor--daemon',
  'fsmonitor--daemon.ipc',
  'gc.pid',
  'gc.log',
])

/** What the main checkout keeps in the shared folder for itself; a linked worktree has its own. */
const MAIN_CHECKOUT_ENTRIES: ReadonlySet<string> = new Set([
  'index',
  'MERGE_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'AUTO_MERGE',
  'SQUASH_MSG',
  'COMMIT_EDITMSG',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'ORIG_HEAD',
  'sequencer',
  'rebase-merge',
  'rebase-apply',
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

/**
 * What a change in the shared folder means for a linked worktree, or null for nothing: staging in
 * the main checkout leaves it as it is. The main checkout's branch is one it cannot switch to.
 */
export function classifySharedChange(filename: string | null): GitDirChange | null {
  const first = filename?.split(/[\\/]/).find(Boolean) ?? ''
  if (MAIN_CHECKOUT_ENTRIES.has(first)) return null
  if (first === 'HEAD') return { refs: true, worktree: false }
  return classifyGitDirChange(filename, false)
}

export async function watchGitDir(options: GitDirWatchOptions): Promise<GitDirWatch> {
  const watch = options.watch ?? watchUntilGone
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS
  const maxWaitMs = options.maxWaitMs ?? MAX_WAIT_MS
  const watchers: FSWatcher[] = []
  const { gitDir, commonDir } = options
  const dirs = [...new Set([gitDir, commonDir])]
  // A linked worktree has refs of its own, such as the ones of a bisect.
  const refRoots = dirs.flatMap((dir) => REF_FOLDERS.map((name) => join(dir, name)))
  let folders: RefFolders | null = null
  let poll: RefPoll | null = null
  let retrying: Promise<void> | null = null
  let closed = false
  let open = true
  /** Counts the attempts to watch, so nothing of an earlier one is heard. */
  let turn = 0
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
    turn += 1
    folders?.close()
    folders = null
    for (const watcher of watchers.splice(0)) {
      try {
        watcher.close()
      } catch {
        // Ignore close errors while tearing down watchers.
      }
    }
  }

  const polled = new Map(
    dirs.flatMap((dir) => POLLED_FILES.map((name) => [join(dir, name), [dir, name]] as const)),
  )
  const changeIn = (dir: string, name: string | null): GitDirChange | null =>
    dir === commonDir && commonDir !== gitDir
      ? classifySharedChange(name)
      : classifyGitDirChange(name, false)

  const startPoll = async (): Promise<void> => {
    const next = new RefPoll({
      roots: refRoots,
      files: [...polled.keys()],
      everyMs: options.pollMs,
      onChange: ({ refs, files }) => {
        const change: GitDirChange = { refs, worktree: false }
        for (const file of files) {
          const of = changeIn(...polled.get(file)!)
          change.refs ||= of?.refs ?? false
          change.worktree ||= of?.worktree ?? false
        }
        if (change.refs || change.worktree) trigger(change)
      },
    })
    poll?.close()
    poll = next
    await next.start()
  }

  /** What was watched failed while it was. */
  const lost = (error: Error): void => {
    closeAll()
    if (isGone(error)) open = false
    else {
      const from = performance.now()
      void startPoll().then(() => {
        // The refresh below may have read before the first look.
        if (performance.now() - from >= debounceMs) trigger({ refs: true, worktree: true })
      })
    }
    options.onError(error)
    trigger({ refs: true, worktree: true })
  }

  const add = (path: string, recursive: boolean, isRefsDir: boolean): void => {
    const run = turn
    const watcher = watch(path, { recursive, persistent: false }, (event, filename) => {
      if (closed || run !== turn) return
      const name = filename === null ? null : filename.toString()
      if (folders && event !== 'change') {
        for (const root of REF_FOLDERS) {
          if (!name || name === root) folders.look(join(path, root))
        }
      }
      if (shouldIgnore(name)) return
      const change = isRefsDir ? classifyGitDirChange(name, true) : changeIn(path, name)
      if (change) trigger(change)
    })
    watchers.push(watcher)
    watcher.on('error', (error) => {
      if (!closed && run === turn) lost(error)
    })
  }

  /** Watches everything; what keeps it from that is returned. */
  const attach = async (): Promise<{ mode: 'recursive' | 'fallback'; error: Error | null }> => {
    try {
      add(gitDir, true, false)
      if (commonDir !== gitDir) {
        add(join(commonDir, 'refs'), true, true)
        add(commonDir, false, false)
      }
      return { mode: 'recursive', error: null }
    } catch {
      // Watch one folder at a time when watching a tree fails.
      closeAll()
    }
    const max = options.maxRefFolders ?? REF_FOLDERS_MAX
    // Known without watching so many of them again.
    if (poll && poll.size > max) return { mode: 'fallback', error: tooMany(max) }
    const run = turn
    try {
      const next = new RefFolders({
        watch,
        roots: refRoots,
        max,
        onChange: () => trigger({ refs: true, worktree: false }),
        onError: (error) => {
          if (!closed && run === turn) lost(error)
        },
      })
      folders = next
      for (const dir of dirs) add(dir, false, false)
      await next.open()
    } catch (error) {
      if (run === turn) closeAll()
      return { mode: 'fallback', error: error instanceof Error ? error : new Error(String(error)) }
    }
    if (closed) closeAll()
    return { mode: 'fallback', error: null }
  }

  const first = await attach()
  const { error } = first
  let mode: GitDirWatch['mode'] = first.mode
  if (error) {
    clearTimer()
    if (isGone(error)) open = false
    // Watching can have failed by itself meanwhile, which polls already.
    else if (!poll) await startPoll()
    options.onError(error)
  }

  const retry = async (): Promise<void> => {
    const before = poll
    if (!before || closed) return
    const attached = await attach()
    if (closed || attached.error || poll !== before) return
    // What changed since the last look and before the watches were there.
    await before.now()
    if (poll !== before) return
    before.close()
    poll = null
    mode = attached.mode
  }

  return {
    get mode() {
      return poll ? 'polling' : mode
    },
    get alive() {
      return !closed && open && poll === null
    },
    get open() {
      return !closed && open
    },
    retry() {
      retrying ??= retry().finally(() => (retrying = null))
      return retrying
    },
    close() {
      closed = true
      clearTimer()
      closeAll()
      poll?.close()
    },
  }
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
      if (entry?.watch && !entry.watch.open) entry = undefined
      const owner: Owner = {
        onDirty: options.onDirty,
        onChange: options.onChange,
        onError: options.onError,
      }
      const joined = entry !== undefined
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
            if (created.watch && !created.watch.open && shared.get(key) === created) {
              shared.delete(key)
            }
            for (const item of [...created.owners]) item.onError(error)
          },
        }).then(
          (watch) => {
            created.watch = watch
            if (!watch.open && shared.get(key) === created) shared.delete(key)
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
      if (joined && watch.open && !watch.alive) await watch.retry()
      let closed = false
      return {
        get mode() {
          return watch.mode
        },
        get alive() {
          return !closed && watch.alive
        },
        get open() {
          return !closed && watch.open
        },
        retry: () => watch.retry(),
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
