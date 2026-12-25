// Lists Git worktrees with `git worktree list --porcelain -z`, falling back to line-based
// `--porcelain` on Git versions before 2.36 where `-z` is unsupported.

import { access, constants, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { HostError } from '../errors'
import { findWindowsExecutable } from '../git/executable'
import type { ExecResult } from '../git/exec'
import { gitError, ok, type ListedWorktree } from './stale-entries'

const COMMIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
// Git's parse-options.c prints `error: unknown switch `z'` in the C locale when `-z` is unsupported.
const UNKNOWN_Z_SWITCH_RE =
  /(?:^|\r?\n)\s*(?:error:\s*)?unknown\s+(?:switch|option)\s+[`'"]-?z['"`](?=\s|$)/i

/** Re-probe `-z` periodically even if a wrapper/shim binary's own stat metadata did not change. */
export const LEGACY_WORKTREE_LIST_TTL_MS = 5 * 60_000
const MAX_CACHED_EXECUTABLES = 16

export interface GitBinaryIdentity {
  key: string
  fingerprint: string
}

interface LegacyBinaryEntry {
  fingerprint: string
  recordedAt: number
}

/** True only when `git worktree list --porcelain -z` failed because Git does not recognize `-z`. */
export function isUnknownWorktreeListZError(result: ExecResult): boolean {
  if (result.failure !== null || result.code === 0) return false
  return UNKNOWN_Z_SWITCH_RE.test(result.stderr)
}

/** Parses `git worktree list --porcelain -z` NUL-delimited output. */
export function parseWorktreeListPorcelainZ(stdout: string): ListedWorktree[] {
  const listed: ListedWorktree[] = []
  let current: ListedWorktree | null = null
  for (const field of stdout.split('\0')) {
    if (field.startsWith('worktree ')) {
      current = {
        path: field.slice('worktree '.length),
        head: null,
        branch: null,
        bare: false,
        detached: false,
        prunable: false,
      }
      listed.push(current)
    } else if (current && field.startsWith('HEAD ')) {
      const oid = field.slice('HEAD '.length).trim()
      // All zeros is a branch without a commit.
      current.head = COMMIT_OID_RE.test(oid) && !/^0+$/.test(oid) ? oid : null
    } else if (current && field.startsWith('branch refs/heads/')) {
      current.branch = field.slice('branch refs/heads/'.length)
    } else if (current && field === 'bare') {
      current.bare = true
    } else if (current && field === 'detached') {
      current.detached = true
    } else if (current && (field === 'prunable' || field.startsWith('prunable '))) {
      current.prunable = true
    }
  }
  return listed
}

function unparseableListError(): HostError {
  return new HostError(
    'git_error',
    'git worktree list: output could not be parsed safely without -z (a worktree path may contain a newline).',
  )
}

/**
 * Strictly parses line-based `git worktree list --porcelain` output (LF or CRLF).
 * Rejects malformed or ambiguous stanzas rather than returning a truncated or fabricated path,
 * because callers use the returned list to inspect and remove worktrees.
 */
export function parseWorktreeListPorcelain(stdout: string): ListedWorktree[] {
  if (stdout.includes('\0')) throw unparseableListError()
  const listed: ListedWorktree[] = []
  let current: ListedWorktree | null = null
  let sawKind = false
  let sawRef = false
  let sawLocked = false
  let sawPrunable = false

  const reset = (): void => {
    current = null
    sawKind = false
    sawRef = false
    sawLocked = false
    sawPrunable = false
  }

  for (const line of stdout.split(/\r?\n/)) {
    if (line.includes('\r')) throw unparseableListError()
    if (line === '') {
      if (current !== null) {
        if (!sawKind) throw unparseableListError()
        reset()
      }
      continue
    }
    if (current === null) {
      if (!line.startsWith('worktree ')) throw unparseableListError()
      const worktreePath = line.slice('worktree '.length)
      if (worktreePath === '') throw unparseableListError()
      current = {
        path: worktreePath,
        head: null,
        branch: null,
        bare: false,
        detached: false,
        prunable: false,
      }
      listed.push(current)
      continue
    }
    if (!sawKind) {
      if (line === 'bare') {
        current.bare = true
        sawKind = true
        continue
      }
      if (line.startsWith('HEAD ')) {
        const oid = line.slice('HEAD '.length)
        if (!COMMIT_OID_RE.test(oid)) throw unparseableListError()
        current.head = /^0+$/.test(oid) ? null : oid
        sawKind = true
        continue
      }
      throw unparseableListError()
    }
    if (!current.bare && !sawRef && !sawLocked && !sawPrunable && line === 'detached') {
      current.detached = true
      sawRef = true
      continue
    }
    if (!current.bare && !sawRef && !sawLocked && !sawPrunable && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length)
      if (ref === '') throw unparseableListError()
      if (ref.startsWith('refs/heads/')) current.branch = ref.slice('refs/heads/'.length)
      sawRef = true
      continue
    }
    if (!sawLocked && !sawPrunable && (line === 'locked' || line.startsWith('locked '))) {
      sawLocked = true
      continue
    }
    if (!sawPrunable && (line === 'prunable' || line.startsWith('prunable '))) {
      current.prunable = true
      sawPrunable = true
      continue
    }
    throw unparseableListError()
  }

  if (current !== null && !sawKind) throw unparseableListError()
  return listed
}

async function isPosixExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function findPosixExecutable(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (name.includes('/')) {
    return (await isPosixExecutableFile(name)) ? name : null
  }
  const rawPath = env.PATH ?? ''
  for (const entry of rawPath.split(':')) {
    if (entry === '' || !path.posix.isAbsolute(entry)) continue
    const candidate = path.posix.join(entry, name)
    if (await isPosixExecutableFile(candidate)) return candidate
  }
  return null
}

/**
 * Resolves the `git` executable on `env.PATH` and fingerprints its target binary so an in-place
 * upgrade or PATH switch invalidates cached legacy-mode entries immediately.
 */
export async function resolveGitBinary(
  env: NodeJS.ProcessEnv,
  platform: Platform,
): Promise<GitBinaryIdentity> {
  const found =
    platform === 'win32'
      ? await findWindowsExecutable('git', env)
      : await findPosixExecutable('git', env)
  if (found === null) return { key: 'git', fingerprint: '' }
  const key = platform === 'win32' ? found.toLowerCase() : found
  try {
    const [info, real] = await Promise.all([stat(found), realpath(found).catch(() => found)])
    const fingerprint = `${real}\0${info.dev}\0${info.ino}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}`
    return { key, fingerprint }
  } catch {
    return { key, fingerprint: '' }
  }
}

export interface WorktreeListerDeps {
  git: (cwd: string, args: string[]) => Promise<ExecResult>
  canonical: (value: string) => Promise<string>
  platform: Platform
  env: () => NodeJS.ProcessEnv
  now: () => number
  resolveBinary?: (env: NodeJS.ProcessEnv, platform: Platform) => Promise<GitBinaryIdentity>
  cacheTtlMs?: number
}

/**
 * Lists a repository's worktrees using `-z` when supported, remembering per Git executable when
 * `-z` is rejected as an unknown switch and re-enabling `-z` automatically after Git is upgraded.
 */
export function createWorktreeLister(
  deps: WorktreeListerDeps,
): (projectPath: string) => Promise<ListedWorktree[]> {
  const legacyExecutables = new Map<string, LegacyBinaryEntry>()
  const resolveBinary = deps.resolveBinary ?? resolveGitBinary
  const cacheTtlMs = deps.cacheTtlMs ?? LEGACY_WORKTREE_LIST_TTL_MS

  function rememberLegacy(binary: GitBinaryIdentity): void {
    legacyExecutables.delete(binary.key)
    legacyExecutables.set(binary.key, {
      fingerprint: binary.fingerprint,
      recordedAt: deps.now(),
    })
    if (legacyExecutables.size > MAX_CACHED_EXECUTABLES) {
      legacyExecutables.delete(legacyExecutables.keys().next().value!)
    }
  }

  async function listWithoutZ(projectPath: string): Promise<ListedWorktree[]> {
    if (/[\r\n]/.test(projectPath)) throw unparseableListError()
    const fallback = await deps.git(projectPath, ['worktree', 'list', '--porcelain'])
    if (!ok(fallback)) throw gitError('git worktree list', fallback)
    return parseWorktreeListPorcelain(fallback.stdout)
  }

  return async function listWorktrees(projectPath: string): Promise<ListedWorktree[]> {
    let resolvedBinary: GitBinaryIdentity | undefined
    let skipZ = false
    if (legacyExecutables.size > 0) {
      resolvedBinary = await resolveBinary(deps.env(), deps.platform)
      const cached = legacyExecutables.get(resolvedBinary.key)
      if (cached) {
        const fresh =
          cached.fingerprint === resolvedBinary.fingerprint &&
          deps.now() - cached.recordedAt < cacheTtlMs
        if (fresh) {
          skipZ = true
        } else {
          legacyExecutables.delete(resolvedBinary.key)
        }
      }
    }

    let listed: ListedWorktree[]
    if (skipZ) {
      listed = await listWithoutZ(projectPath)
    } else {
      const result = await deps.git(projectPath, ['worktree', 'list', '--porcelain', '-z'])
      if (ok(result)) {
        listed = parseWorktreeListPorcelainZ(result.stdout)
      } else if (isUnknownWorktreeListZError(result)) {
        const binary = resolvedBinary ?? (await resolveBinary(deps.env(), deps.platform))
        rememberLegacy(binary)
        listed = await listWithoutZ(projectPath)
      } else {
        throw gitError('git worktree list', result)
      }
    }

    return Promise.all(
      listed.map(async (entry) => ({
        ...entry,
        path: await deps.canonical(entry.path).catch(() => entry.path),
      })),
    )
  }
}
