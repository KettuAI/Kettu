// What git and pull requests tell the sessions.

import type { SessionSummary } from '@shared/agent-host'
import type { SessionIndexes } from './indexes'
import type { Patch } from '@shared/thread'
import { gitPatch } from '../artifacts/entries'
import { GITHUB_PULL_REQUEST_URL } from '@shared/git'
import type { GitEventDraft } from '../git/api'
import { type SessionRecord, MAX_SESSION_PULL_REQUESTS } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { dismissedReferenceKeys, githubReferenceKey } from './pull-requests'

/** What it needs of the session manager. */
export interface PullRequestEventsHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly deps: SessionManagerDeps
  readonly pullRequestsTold: Map<string, Map<string, string>>
  readonly sessionIndexes: SessionIndexes
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  nextId(live: Live, prefix?: string): string
  persist(live: Live): void
  touch(sessionId: string): void
  summary(sessionId: string): SessionSummary
}

/** Passes changes of a pull request on to its sessions. */
export class PullRequestEvents {
  constructor(private readonly host: PullRequestEventsHost) {}

  // Git.

  gitEvents(sessionId: string, drafts: readonly GitEventDraft[]): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    this.host.emit(
      live,
      drafts.map((draft) => gitPatch(live.thread, draft, () => this.host.nextId(live, 'g'))),
    )
    const opened = drafts.flatMap((draft) =>
      draft.event === 'pull_request' && GITHUB_PULL_REQUEST_URL.test(draft.url) ? [draft.url] : [],
    )
    const dismissed = dismissedReferenceKeys(live.record)
    const known = live.record.pullRequests ?? []
    const added = opened.filter((url) => {
      if (known.includes(url)) return false
      const key = githubReferenceKey(url)
      return !key || !dismissed.has(key)
    })
    if (added.length > 0) {
      live.record.pullRequests = [...known, ...added].slice(-MAX_SESSION_PULL_REQUESTS)
      this.host.persist(live)
      this.host.touch(live.id)
      this.tellPullRequests(live.id, added)
    }
  }

  /**
   * Tells the plugins of a pull request of the session that was opened in it, or whose state or
   * checks changed since they were last told. One read for the first time is only noted: it is
   * not a change.
   */
  private tellPullRequests(sessionId: string, opened: readonly string[] = []): void {
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (
      !record ||
      record.origin !== 'user' ||
      !this.host.deps.plugins?.wants('session.pullRequestChanged')
    ) {
      return
    }
    const told = this.host.pullRequestsTold.get(sessionId) ?? new Map<string, string>()
    this.host.pullRequestsTold.set(sessionId, told)
    const summary = this.host.summary(sessionId)
    const git = this.host.deps.git()
    for (const pr of summary.prs ?? []) {
      const now = `${pr.state ?? ''} ${pr.failing}`
      const before = told.get(pr.url)
      told.set(pr.url, now)
      if (before === now || (before === undefined && !opened.includes(pr.url))) continue
      const [state = '', failing = 'false'] = before?.split(' ') ?? []
      const cached = git?.cachedPullRequest?.(pr.url)
      const failedRuns = cached?.checks.runs
        .filter((run) => run.outcome === 'failed')
        .map((run) => run.name)
      this.host.deps.plugins.emit('session.pullRequestChanged', summary, {
        pullRequest: {
          url: pr.url,
          owner: pr.owner,
          repo: pr.repo,
          number: pr.number,
          state: pr.state,
          failing: pr.failing,
          ...(cached?.headOid ? { headSha: cached.headOid } : {}),
          ...(failedRuns && failedRuns.length > 0 ? { failedRuns } : {}),
        },
        previous:
          before === undefined
            ? null
            : { state: state === '' ? null : state, failing: failing === 'true' },
      })
    }
  }

  /** Pull requests changed for a project's branches: its rows may show a new badge. */
  pullRequestsChanged(projectPath: string): void {
    for (const id of this.host.sessionIndexes.listedSessionsInProject(projectPath)) {
      this.host.touch(id)
      this.tellPullRequests(id)
    }
  }

  /** A pull request was read for the first time or changed: the rows that show it refresh. */
  pullRequestLoaded(url: string): void {
    const git = this.host.deps.git()
    const matched = this.host.sessionIndexes.sessionsMatchingPrUrl(
      url,
      git ? (projectPath) => git.branchPullRequests(projectPath) : null,
    )
    for (const id of matched) {
      this.host.touch(id)
      this.tellPullRequests(id)
    }
  }
}
