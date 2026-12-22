import { useEffect, useState } from 'react'
import type { MergeBlocker, MergeOptions, PullRequest } from '@shared/git'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { useGitStore } from '@renderer/stores/git'

export interface MergeState {
  /** What the host said can be done, or null while it is asked and when it cannot say. */
  options: MergeOptions | null
  loading: boolean
  /** Why the host could not say. */
  unreadable: string | null
  /** What is missing before it can merge. */
  blocker: MergeBlocker | null
  running: boolean
  /** Why the last merge of what is shown failed. */
  problem: string | null
}

type Answer = { url: string; key: string; options: MergeOptions | null; unreadable: string | null }

/** How `pr` can be merged, asked of the platform while `wanted` and again as the request changes. */
export function useMergeState(
  projectPath: string,
  pr: PullRequest | null,
  wanted: boolean,
): MergeState {
  const attempt = useGitStore((s) => s.merges[projectPath] ?? null)
  const mine = attempt !== null && attempt.url === pr?.url ? attempt : null
  const url = wanted && pr ? pr.url : null
  const key = pr
    ? [
        projectPath,
        pr.url,
        pr.headOid,
        pr.base,
        pr.mergeable,
        pr.review,
        pr.checks.state,
        // Joining the merge queue changes nothing else here.
        pr.updatedAt,
        mine?.problem ? mine.startedAt : '',
      ].join('\0')
    : ''
  const [answer, setAnswer] = useState<Answer | null>(null)
  useEffect(() => {
    if (url === null) return
    let current = true
    host('git.mergeOptions', { projectPath, url }).then(
      (options) => current && setAnswer({ url, key, options, unreadable: null }),
      (error: unknown) => {
        if (!current) return
        // A computer with an older Kettu cannot merge; its pull requests open on the web as before.
        const unreadable = errorCode(error) === 'unknown_method' ? null : errorMessage(error)
        setAnswer({ url, key, options: null, unreadable })
      },
    )
    return () => {
      current = false
    }
  }, [projectPath, url, key])
  const last = url !== null && answer?.url === url ? answer : null
  const known = last?.key === key ? last : null
  return {
    options: known?.options ?? null,
    loading: url !== null && known === null,
    unreadable: known?.unreadable ?? null,
    // Asked again, the last answer stands until the next: the request must not look ready meanwhile.
    blocker: last?.options?.blocker ?? null,
    running: mine !== null && mine.problem === null,
    problem: mine && mine.headOid === (pr?.headOid ?? null) ? mine.problem : null,
  }
}
