// What a model is shown to write a pull request: the messages of the branch's commits and the
// files it changes against its base.

import type { ChangedFile } from '@shared/git'
import { expectOk, GIT_TIMEOUT_MS, type Exec } from './exec'
import { parseNameStatus, parseNumstat, withLineCounts } from './parse'

/** The newest commits read at most; a longer branch is told apart by its files. */
const COMMITS = 30
const COMMIT_OID_RE = /^[0-9a-f]{7,64}$/i

export interface PullRequestContextOptions {
  /**
   * Prefer the local branch ref (`refs/heads/<base>`) over the remote-tracking default branch
   * when `base` names a local branch, falling back to `baseOid` or remote tracking ref when the
   * local branch is absent or `base` is `HEAD`.
   */
  preferLocalBase?: boolean
  /** Commit OID captured when a worktree was created, used as fallback or for detached `HEAD`. */
  baseOid?: string
}

export interface PullRequestContext {
  branch: string
  base: string
  /** The branch's commits, oldest first. */
  commits: { subject: string; body: string }[]
  files: ChangedFile[]
}

async function commitRefExists(exec: Exec, cwd: string, ref: string): Promise<boolean> {
  const result = await exec('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  return result.failure === null && result.code === 0
}

/**
 * Resolves the comparison ref for `readPullRequestContext`.
 * Default PR context compares default-branch targets against `remoteBase` (`origin/<default>`),
 * whereas `preferLocalBase` compares worktree delivery changes against the local base branch
 * (`refs/heads/<base>`), explicit remote ref (`refs/remotes/<base>`), or `baseOid`.
 */
export async function resolvePullRequestBaseRef(
  exec: Exec,
  cwd: string,
  params: {
    base: string
    defaultBranch: string | null
    remoteBase: string | null
    preferLocalBase?: boolean
    baseOid?: string
  },
): Promise<string> {
  const { base, defaultBranch, remoteBase, preferLocalBase, baseOid } = params
  const fallback = base === defaultBranch && remoteBase !== null ? remoteBase : base
  if (!preferLocalBase) return fallback

  const validBaseOid = typeof baseOid === 'string' && COMMIT_OID_RE.test(baseOid) ? baseOid : null

  if (base === 'HEAD') {
    if (validBaseOid && (await commitRefExists(exec, cwd, validBaseOid))) return validBaseOid
    return remoteBase ?? base
  }
  if (base.startsWith('refs/')) {
    if (await commitRefExists(exec, cwd, base)) return base
    if (validBaseOid && (await commitRefExists(exec, cwd, validBaseOid))) return validBaseOid
    return fallback
  }
  if (base !== '') {
    const localRef = `refs/heads/${base}`
    if (await commitRefExists(exec, cwd, localRef)) return localRef
    const remoteRef = `refs/remotes/${base}`
    if (await commitRefExists(exec, cwd, remoteRef)) return remoteRef
  }
  if (validBaseOid && (await commitRefExists(exec, cwd, validBaseOid))) return validBaseOid
  return fallback
}

/**
 * Reads what `baseRef`..HEAD holds, which the caller has checked is a branch or remote name and
 * so never an option.
 */
export async function readPullRequestContext(
  exec: Exec,
  cwd: string,
  request: { branch: string; base: string; baseRef: string },
): Promise<PullRequestContext> {
  const run = (args: string[]) => exec('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS })
  const [log, names, numbers] = await Promise.all([
    run([
      'log',
      '-n',
      String(COMMITS),
      '--reverse',
      '--no-show-signature',
      '--encoding=UTF-8',
      '--format=%s%x1f%b%x1e',
      `${request.baseRef}..HEAD`,
      '--',
    ]),
    run(['diff', '--no-ext-diff', '-z', '-M', '--name-status', `${request.baseRef}...HEAD`, '--']),
    run(['diff', '--no-ext-diff', '-z', '-M', '--numstat', `${request.baseRef}...HEAD`, '--']),
  ])
  const commits = expectOk('git log', log)
    .stdout.split('\x1e')
    .map((record) => {
      const [subject = '', body = ''] = record.split('\x1f')
      return { subject: subject.trim(), body: body.trim() }
    })
    .filter((commit) => commit.subject !== '')
  const files = withLineCounts(
    parseNameStatus(expectOk('git diff', names).stdout),
    parseNumstat(expectOk('git diff', numbers).stdout),
  )
  return { branch: request.branch, base: request.base, commits, files }
}
