// When GitHub is asked about the pull requests AutoFix watches: often while checks run and after
// something happened, and less and less while nothing does.

import { GITHUB_PULL_REQUEST_URL, type PullRequest } from '@shared/git'
import { because } from '../spawn-counts'
import { sameJson } from './service-helpers'

/** The pause before the first question, while checks run, and after a start over. */
const SOON_MS = 10_000
const CHANGED_PAUSE_MS = 20_000
/** The pauses once nothing has changed for a while, the longest while first. */
const QUIET_PAUSES = [
  { quietMs: 60 * 60_000, pauseMs: 120_000 },
  { quietMs: 15 * 60_000, pauseMs: 60_000 },
  { quietMs: 5 * 60_000, pauseMs: 30_000 },
]
const FAILURE_MAX_PAUSE_MS = 120_000

export interface WatchedPullRequest {
  readonly url: string
  readonly projectPath: string
  /** As last read; null before the first answer. */
  readonly pr: PullRequest | null
}

interface Watch extends WatchedPullRequest {
  projectPath: string
  pr: PullRequest | null
  changedAt: number
  failures: number
  asking: boolean
  /** To be asked about soon after the question that is on the way. */
  again: boolean
  timer: ReturnType<typeof setTimeout> | null
  dueAt: number
}

export interface AutoFixWatchDeps {
  now(): number
  /** Reads a pull request from GitHub; null when it cannot be read. */
  read(url: string): Promise<PullRequest | null>
  /** Takes every answer to the questions asked here. */
  found(pr: PullRequest, projectPath: string): void
}

export interface AutoFixWatches {
  /**
   * Watches `url`; one that is watched counts as changed. With `resetDelay` it is asked about
   * after a first pause again, also when a question was due sooner.
   */
  watch(url: string, projectPath: string, options?: { resetDelay?: boolean }): void
  unwatch(url: string): void
  /** Watches these and no other. */
  set(watches: ReadonlyArray<{ url: string; projectPath: string }>): void
  /** Takes a pull request that was read anywhere, which counts as a change when it differs. */
  seen(pr: PullRequest): void
  /** Something happened to the ones that match, or is about to: asks about them soon. */
  startOver(matches: (watch: WatchedPullRequest) => boolean): void
  stop(): void
}

export function createAutoFixWatches({ now, read, found }: AutoFixWatchDeps): AutoFixWatches {
  const watches = new Map<string, Watch>()
  let stopped = false

  function pauseOf(watch: Watch): number {
    if (watch.failures > 0) {
      return Math.min(SOON_MS * 2 ** (watch.failures - 1), FAILURE_MAX_PAUSE_MS)
    }
    const checks = watch.pr?.checks
    if (!checks || checks.state === 'pending') return SOON_MS
    // One has failed, and others still run.
    if (checks.pending > 0) return CHANGED_PAUSE_MS
    const quiet = now() - watch.changedAt
    return QUIET_PAUSES.find(({ quietMs }) => quiet >= quietMs)?.pauseMs ?? CHANGED_PAUSE_MS
  }

  function askIn(watch: Watch, pauseMs: number): void {
    if (watch.timer !== null) clearTimeout(watch.timer)
    watch.dueAt = now() + pauseMs
    watch.timer = setTimeout(() => {
      watch.timer = null
      void because('timer', () => ask(watch))
    }, pauseMs)
    watch.timer.unref()
  }

  /** Brings the next question forward when it is further away, or late since the computer slept. */
  function askWithin(watch: Watch, pauseMs: number): void {
    const leftMs = watch.dueAt - now()
    if (!watch.asking && (leftMs < 0 || leftMs > pauseMs)) askIn(watch, pauseMs)
  }

  async function ask(watch: Watch): Promise<void> {
    watch.asking = true
    try {
      const pr = await read(watch.url)
      if (watches.get(watch.url) !== watch) return
      watch.failures = pr ? 0 : watch.failures + 1
      if (pr) {
        seen(pr)
        found(pr, watch.projectPath)
        if (pr.state !== 'open') unwatch(watch.url)
      }
    } catch {
      watch.failures += 1
    } finally {
      watch.asking = false
    }
    if (watches.get(watch.url) !== watch) return
    askIn(watch, watch.again ? SOON_MS : pauseOf(watch))
    watch.again = false
  }

  function changed(watch: Watch): void {
    watch.changedAt = now()
    askWithin(watch, pauseOf(watch))
  }

  function seen(pr: PullRequest): void {
    const watch = watches.get(pr.url)
    if (!watch) return
    const before = watch.pr
    // GitHub says "unknown" while it works out again whether a pull request can merge.
    watch.pr = before && pr.mergeable === 'unknown' ? { ...pr, mergeable: before.mergeable } : pr
    if (before !== null && !sameJson(before, watch.pr)) changed(watch)
  }

  function watchOne(url: string, projectPath: string, options?: { resetDelay?: boolean }): void {
    if (stopped || !GITHUB_PULL_REQUEST_URL.test(url)) return
    const known = watches.get(url)
    if (known) {
      known.projectPath = projectPath
      known.failures = 0
      changed(known)
      if (!options?.resetDelay) return
      if (known.asking) known.again = true
      else askIn(known, SOON_MS)
      return
    }
    const watch: Watch = {
      url,
      projectPath,
      pr: null,
      changedAt: now(),
      failures: 0,
      asking: false,
      again: false,
      timer: null,
      dueAt: 0,
    }
    watches.set(url, watch)
    askIn(watch, SOON_MS)
  }

  function unwatch(url: string): void {
    const watch = watches.get(url)
    if (!watch) return
    if (watch.timer !== null) clearTimeout(watch.timer)
    watches.delete(url)
  }

  return {
    watch: watchOne,
    unwatch,
    set(next) {
      const urls = new Set(next.map(({ url }) => url))
      for (const url of [...watches.keys()]) if (!urls.has(url)) unwatch(url)
      for (const { url, projectPath } of next) watchOne(url, projectPath)
    },
    seen,
    startOver(matches) {
      for (const watch of watches.values()) {
        if (!matches(watch)) continue
        watch.changedAt = now()
        if (watch.asking) watch.again = true
        else askWithin(watch, SOON_MS)
      }
    },
    stop() {
      stopped = true
      for (const url of [...watches.keys()]) unwatch(url)
    },
  }
}
