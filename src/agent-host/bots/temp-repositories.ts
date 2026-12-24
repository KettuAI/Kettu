// Whether a Git repository in a Bot's temporary folder holds work that is nowhere else. It only
// reads, runs nothing the repository's own settings name, and takes any doubt for a yes.

import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Platform } from '@shared/platform'
import type { Exec } from '../git/exec'
import { isInside, samePath } from '../paths'

export interface FoundRepository {
  gitDir: string
  /** The folder its files are in; null for a bare one and for a submodule's own folder. */
  tree: string | null
}

export interface RepositoryPlace {
  /** What would be removed with the repository in it. */
  entry: string
  /** The temporary folder, where another copy of the commits does not count. */
  temp: string
  platform: Platform
}

const TIMEOUT_MS = 30_000

/** Only the repository's own settings are read, and no protocol may reach a remote. */
const ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_ALLOW_PROTOCOL: 'none',
  GIT_NO_LAZY_FETCH: '1',
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_NAMESPACE: undefined,
  GIT_CONFIG: undefined,
  GIT_CONFIG_PARAMETERS: undefined,
  GIT_CONFIG_COUNT: undefined,
  GIT_SHALLOW_FILE: undefined,
  GIT_GRAFT_FILE: undefined,
  GIT_ATTR_SOURCE: undefined,
}

/** Settings that run a program or hide a change, overridden for every command. */
const SETTINGS = [
  'core.fsmonitor=false',
  'core.hooksPath=/dev/null',
  'core.excludesFile=/dev/null',
  'core.ignoreStat=false',
  'core.checkStat=default',
  'core.untrackedCache=false',
].flatMap((setting) => ['-c', setting])

/** A filter's program would run for `status`, and a rewritten address hides where a remote is. */
const UNSAFE_SETTING = /^(?:filter\.|url\..*insteadof$)/is

/** What a merge, rebase or pick that is not finished leaves in the repository's folder. */
const UNFINISHED = [
  'rebase-merge',
  'rebase-apply',
  'MERGE_HEAD',
  'MERGE_AUTOSTASH',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
]

const IGNORED = '!! '

/** Files a system writes on its own, by their names in lower case. */
const SYSTEM_FILES = new Set([
  '.ds_store',
  '.localized',
  'icon\r',
  'thumbs.db',
  'ehthumbs.db',
  'ehthumbs_vista.db',
  'desktop.ini',
  '.directory',
])

/** The most a `.gitignore` that only ignores its own folder has; tools write a line or two. */
const OWN_IGNORE_BYTES = 4096

class Unchecked extends Error {}

const exists = (target: string): Promise<boolean> =>
  lstat(target).then(
    () => true,
    (error: unknown) => (error as NodeJS.ErrnoException).code !== 'ENOENT',
  )

/** Whether a remote's address leads out of the temporary folder, to something that is there. */
async function isElsewhere(
  url: string,
  base: string,
  { temp, platform }: RepositoryPlace,
): Promise<boolean> {
  let local = url
  if (/^file:/i.test(url)) {
    try {
      local = fileURLToPath(url)
    } catch {
      return false
    }
  } else if (!(platform === 'win32' && /^[a-z]:[\\/]/i.test(url))) {
    // `scheme://...`, `helper::...` and `host:path`, as git tells them from a path.
    if (/^[^/\\]+:/.test(url)) return true
  }
  const real = await realpath(path.resolve(base, local)).catch(() => null)
  return real !== null && !samePath(real, temp, platform) && !isInside(real, temp, platform)
}

/** Whether a folder's own `.gitignore` ignores all of it, as a Python environment's does. */
async function ignoresItself(folder: string): Promise<boolean> {
  const file = path.join(folder, '.gitignore')
  const info = await lstat(file)
  if (!info.isFile() || info.size > OWN_IGNORE_BYTES) return false
  return /^\*\r?$/m.test(await readFile(file, 'utf8'))
}

/**
 * Whether one of the ignored paths is a file that may be only here, such as `.env`. Ignored
 * folders are dependencies and builds, and a link has no content of its own.
 */
async function holdsIgnoredFile(
  tree: string,
  ignored: string[],
  tracked: string,
): Promise<boolean> {
  const files = ignored.filter((file) => !file.endsWith('/'))
  const folders: string[] = []
  for (const file of files) {
    if (!file.endsWith('/.gitignore')) continue
    const folder = file.slice(0, -'.gitignore'.length)
    // With a committed file in it, the folder as a whole is not ignored.
    if (tracked.includes(`\0H ${folder}`) || tracked.startsWith(`H ${folder}`)) continue
    if (await ignoresItself(path.join(tree, folder))) folders.push(folder)
  }
  for (const file of files) {
    if (SYSTEM_FILES.has(file.slice(file.lastIndexOf('/') + 1).toLowerCase())) continue
    if (folders.some((folder) => file.startsWith(folder))) continue
    if (!(await lstat(path.join(tree, file))).isSymbolicLink()) return true
  }
  return false
}

/** Why the repository has to stay, or null when all of it is also somewhere else. */
export async function repositoryHold(
  exec: Exec | undefined,
  repository: FoundRepository,
  place: RepositoryPlace,
): Promise<string | null> {
  if (!exec) return 'Git is not available to check a repository'
  try {
    return await holdOf(exec, repository, place)
  } catch (error) {
    const why = error instanceof Unchecked ? error.message : String(error)
    return `a repository could not be checked: ${why}`
  }
}

async function holdOf(
  exec: Exec,
  { gitDir, tree }: FoundRepository,
  place: RepositoryPlace,
): Promise<string | null> {
  const { entry, platform } = place
  const cwd = tree ?? gitDir
  // Naming the folder keeps git from taking a repository further up for a damaged one.
  const base = [
    '--no-pager',
    '--no-replace-objects',
    ...SETTINGS,
    ...(platform === 'win32' ? ['-c', 'core.longpaths=true'] : []),
    `--git-dir=${gitDir}`,
    ...(tree === null ? [] : [`--work-tree=${tree}`]),
  ]
  const run = async (args: string[], otherCode?: number): Promise<string | null> => {
    const result = await exec('git', [...base, ...args], {
      cwd,
      timeoutMs: TIMEOUT_MS,
      priority: 'low',
      env: ENV,
    })
    if (result.failure === null && result.code === 0) return result.stdout
    if (result.failure === null && result.code === otherCode) return null
    throw new Unchecked(`git ${args[0]} ${result.failure ?? `ended with ${result.code}`}`)
  }
  const read = async (args: string[]): Promise<string> => (await run(args)) ?? ''

  // First of all, since what it finds decides whether the other commands are safe.
  const remotes = new Map<string, string[]>()
  for (const setting of (await read(['config', '--list', '-z'])).split('\0')) {
    const at = setting.indexOf('\n')
    const key = at < 0 ? setting : setting.slice(0, at)
    if (UNSAFE_SETTING.test(key)) return 'a repository has filters or addresses of its own'
    const name = /^remote\.(.+)\.url$/s.exec(key)?.[1]
    if (name === undefined || at < 0) continue
    remotes.set(name, [...(remotes.get(name) ?? []), setting.slice(at + 1)])
  }
  const pushedTo: string[] = []
  for (const [name, urls] of remotes) {
    if (/[*?[\]\\]/.test(name)) continue
    const elsewhere = await Promise.all(urls.map((url) => isElsewhere(url, cwd, place)))
    if (elsewhere.every(Boolean)) pushedTo.push(name)
  }
  if (pushedTo.length === 0) return 'a repository has no remote'

  const folders = await read(['rev-parse', '--absolute-git-dir', '--git-common-dir'])
  const [own, common] = folders.split(/\r?\n/)
  if (!own || !common) throw new Unchecked('git rev-parse gave no folder')
  for (const name of UNFINISHED) {
    if (await exists(path.join(own, name))) return 'a repository is in the middle of a merge'
  }

  // Without its folder, the repository a worktree belongs to would keep a record of nothing.
  const commonReal = await realpath(path.resolve(cwd, common))
  const goes = (at: string): boolean =>
    samePath(at, entry, platform) || isInside(at, entry, platform)
  if (!goes(commonReal)) return 'it is a worktree of a repository elsewhere'
  // Other worktrees of a repository that would go lose their own state with it.
  const listed = await read(['worktree', 'list', '--porcelain'])
  for (const [, folder] of listed.matchAll(/^worktree (.*)$/gm)) {
    const at = path.resolve(folder!)
    const real = await realpath(at).catch(() => at)
    if (!goes(real)) return 'a repository has a worktree elsewhere'
  }

  if (tree !== null) {
    // A submodule is checked as the repository it is; git would read its settings to look inside.
    // Matching names an ignored folder once and each ignored file outside of one by itself, also
    // where a folder holds nothing else.
    const status = ['status', '--porcelain', '-z', '--untracked-files=normal']
    const found = await read([...status, '--ignored=matching', '--ignore-submodules=dirty'])
    const changes = found.split('\0').filter(Boolean)
    if (!changes.every((change) => change.startsWith(IGNORED))) {
      return 'a repository has uncommitted changes'
    }
    // Files marked as unchanged or left out are missing from the status.
    const tracked = await read(['ls-files', '-v', '-z'])
    if (/(?:^|\0)[a-zS] /.test(tracked)) return 'a repository has files Git does not compare'
    const ignored = changes.map((change) => change.slice(IGNORED.length))
    if (await holdsIgnoredFile(tree, ignored, tracked)) return 'a repository has ignored files'
  }
  if ((await run(['rev-parse', '--verify', '--quiet', 'refs/stash'], 1)) !== null) {
    return 'a repository has a stash'
  }
  const pushed = pushedTo.map((name) => `--remotes=${name}`)
  if ((await read(['rev-list', '--max-count=1', '--all', '--not', ...pushed])) !== '') {
    return 'a repository has commits that are not pushed'
  }
  return null
}
