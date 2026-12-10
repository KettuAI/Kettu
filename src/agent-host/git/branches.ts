// The local and remote-tracking branches and the remotes, as the branch pickers list them.

import { realpath } from 'node:fs/promises'
import type { BranchInfo, GitRemote, RemoteBranchInfo } from '@shared/git'
import type { Platform } from '@shared/platform'
import { canonicalizePath, samePath } from '../paths'
import { expectOk, GIT_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import {
  parseConfigEntries,
  parseGithubRemote,
  parseGitlabRemote,
  type ParseGitlabRemoteOptions,
} from './parse'

const PLATFORM = process.platform as Platform
const HEADS = 'refs/heads/'
const REMOTES = 'refs/remotes/'

function git(exec: Exec, cwd: string, args: string[]): Promise<ExecResult> {
  return exec('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS })
}

/** 从已解析的 git config 条目中提取全部 remote 及其首个抓取 URL，保持配置顺序。 */
export function remotesFromConfigEntries(
  entries: readonly (readonly [string, string])[],
  gitlabOptions?: ParseGitlabRemoteOptions,
): GitRemote[] {
  const remotes = new Map<string, GitRemote>()
  for (const [key, url] of entries) {
    const name = /^remote\.(.+)\.url$/.exec(key)?.[1]
    // 同一 remote 配置多个 URL 时，git 默认从首个 URL 拉取。
    if (name !== undefined && !remotes.has(name)) {
      remotes.set(name, {
        name,
        url,
        github: parseGithubRemote(url),
        gitlab: parseGitlabRemote(url, gitlabOptions),
      })
    }
  }
  return [...remotes.values()]
}

/** 读取仓库配置的所有 remote 及其抓取 URL，保持配置顺序。 */
export async function readRemotes(
  exec: Exec,
  cwd: string,
  gitlabOptions?: ParseGitlabRemoteOptions,
): Promise<GitRemote[]> {
  const result = await git(exec, cwd, ['config', '-z', '--get-regexp', '^remote\\..+\\.url$'])
  // 退出码 1 表示没有匹配到任何条目。
  if (result.failure === null && result.code === 1) return []
  return remotesFromConfigEntries(
    parseConfigEntries(expectOk('git config', result).stdout),
    gitlabOptions,
  )
}

async function canonical(path: string): Promise<string> {
  try {
    return await canonicalizePath(path, PLATFORM, realpath)
  } catch {
    // A worktree whose folder is gone still holds its branch.
    return path
  }
}

/**
 * The local branches, the most recently committed first, with an unborn current branch on top.
 * `root` is the repository root of the project, whose own checkout is not another worktree.
 */
export async function readBranches(exec: Exec, root: string): Promise<BranchInfo[]> {
  const [head, refs] = await Promise.all([
    git(exec, root, ['symbolic-ref', '--quiet', 'HEAD']),
    // Each record ends in NUL and newline: only the worktree's path, last, may hold a newline.
    git(exec, root, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(worktreepath)%00',
      HEADS,
    ]),
  ])
  // Exit code 1 means HEAD is detached.
  const headRef =
    head.failure === null && head.code === 1 ? '' : expectOk('git symbolic-ref', head).stdout.trim()
  const current = headRef.startsWith(HEADS) ? headRef.slice(HEADS.length) : null
  const here = await canonical(root)

  const branches = await Promise.all(
    expectOk('git for-each-ref', refs)
      .stdout.split('\0\n')
      .filter((record) => record.startsWith(HEADS))
      .map(async (record): Promise<BranchInfo> => {
        const [refname = '', oid = '', time = '', path = ''] = record.split('\0')
        const name = refname.slice(HEADS.length)
        const seconds = time === '' ? Number.NaN : Number(time)
        const folder = path === '' ? null : await canonical(path)
        return {
          name,
          oid: oid || null,
          committedAt: Number.isFinite(seconds) ? seconds * 1000 : null,
          current: name === current,
          worktree: folder !== null && !samePath(folder, here, PLATFORM) ? folder : null,
        }
      }),
  )
  if (current !== null && !branches.some((branch) => branch.name === current)) {
    branches.unshift({ name: current, oid: null, committedAt: null, current: true, worktree: null })
  }
  return branches
}

/** The remote-tracking branches, the most recently committed first, skipping `<remote>/HEAD`. */
export async function readRemoteBranches(exec: Exec, root: string): Promise<RemoteBranchInfo[]> {
  const refs = await git(exec, root, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(symref)',
    REMOTES,
  ])
  return expectOk('git for-each-ref', refs)
    .stdout.split('\n')
    .flatMap((record): RemoteBranchInfo[] => {
      const [refname = '', oid = '', time = '', symref = ''] = record.split('\0')
      if (!refname.startsWith(REMOTES) || symref !== '') return []
      const seconds = time === '' ? Number.NaN : Number(time)
      return [
        {
          name: refname.slice(REMOTES.length),
          oid,
          committedAt: Number.isFinite(seconds) ? seconds * 1000 : null,
        },
      ]
    })
}
