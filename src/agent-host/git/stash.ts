// Git stash list parsing and safe stash write operations (push, apply, pop, drop).

import {
  isValidStashOid,
  isValidStashRef,
  MAX_STASH_ENTRIES,
  MAX_STASH_MESSAGE_LENGTH,
  type StashEntry,
} from '@shared/git'
import { HostError } from '../errors'
import { t } from '../i18n'
import { insideRoot } from './details'
import { commandFailureText, failureText, GIT_TIMEOUT_MS, type Exec } from './exec'
import { logOf } from './operations'

export const STASH_TIMEOUT_MS = 60_000

const NO_LOCAL_CHANGES_RE = /^No local changes to save\b/im
const ON_BRANCH_RE = /^On ([^:]+):\s*(.*)$/s
const WIP_ON_BRANCH_RE = /^WIP on ([^:]+):\s*(.*)$/s

/** Validates a canonical `stash@{N}` ref, rejecting option injection or arbitrary revisions. */
export function checkStashRef(ref: string): string {
  if (!isValidStashRef(ref)) throw new Error(t('git.unusableStashRef', { ref }))
  return ref
}

/** Validates a full stash commit OID (SHA-1 or SHA-256) and normalizes it to lowercase. */
export function checkStashOid(oid: string): string {
  if (!isValidStashOid(oid)) throw new Error(t('git.unusableStashRef', { ref: oid }))
  return oid.toLowerCase()
}

/** Validates and normalizes an optional stash message; blank input falls back to git's default. */
export function checkStashMessage(message: string | undefined): string | undefined {
  if (message === undefined) return undefined
  if (
    message.length > MAX_STASH_MESSAGE_LENGTH ||
    message.includes('\0') ||
    message.includes('\r') ||
    message.includes('\n')
  ) {
    throw new Error(t('git.unusableStashMessage'))
  }
  const trimmed = message.trim()
  return trimmed === '' ? undefined : trimmed
}

function parseStashSubject(raw: string): { branch: string | null; message: string } {
  const subject = raw.trim()
  const onMatch = ON_BRANCH_RE.exec(subject)
  if (onMatch) {
    const rawBranch = onMatch[1]!.trim()
    const branch = rawBranch === '(no branch)' || rawBranch === '' ? null : rawBranch
    const detail = onMatch[2]!.trim()
    return { branch, message: detail || subject }
  }
  const wipMatch = WIP_ON_BRANCH_RE.exec(subject)
  if (wipMatch) {
    const rawBranch = wipMatch[1]!.trim()
    const branch = rawBranch === '(no branch)' || rawBranch === '' ? null : rawBranch
    const detail = wipMatch[2]!.trim()
    return { branch, message: detail ? `WIP: ${detail}` : subject }
  }
  return { branch: null, message: subject }
}

/** Parses `git stash list --max-count=N -z --format=%gd%x1f%H%x1f%ct%x1f%gs`. */
export function parseStashList(output: string): StashEntry[] {
  const entries: StashEntry[] = []
  for (const record of output.split('\0')) {
    if (record === '') continue
    const parts = record.split('\x1f')
    const [ref, oid, time, ...rest] = parts
    if (!ref || !isValidStashRef(ref) || !oid || time === undefined) continue
    const index = Number(ref.slice(7, -1))
    const rawSubject = rest.join('\x1f')
    const { branch, message } = parseStashSubject(rawSubject)
    entries.push({
      index,
      ref,
      oid,
      branch,
      message,
      createdAt: (Number(time) || 0) * 1000,
    })
  }
  return entries
}

/** Lists stash entries in stack order (`stash@{0}` first), up to `MAX_STASH_ENTRIES`. */
export async function readStashes(exec: Exec, cwd: string): Promise<StashEntry[]> {
  const result = await exec(
    'git',
    ['stash', 'list', `--max-count=${MAX_STASH_ENTRIES}`, '-z', '--format=%gd%x1f%H%x1f%ct%x1f%gs'],
    { cwd, timeoutMs: GIT_TIMEOUT_MS },
  )
  if (result.failure !== null || result.code !== 0) {
    throw new Error(commandFailureText('git stash list', result))
  }
  return parseStashList(result.stdout)
}

async function runStashWrite(exec: Exec, cwd: string, args: string[]): Promise<string> {
  const result = await exec('git', args, { cwd, timeoutMs: STASH_TIMEOUT_MS })
  const log = logOf(result)
  if (result.failure === 'timeout') {
    throw new Error(`git stash timed out after ${STASH_TIMEOUT_MS / 1000} s\n${log}`.trim())
  }
  if (result.failure !== null || result.code !== 0) throw new Error(log || failureText(result))
  return log
}

export interface StashPushOptions {
  message?: string
  includeUntracked?: boolean
  paths?: readonly string[]
}

/** Saves working tree changes (optionally limited to `paths`) onto the stash stack; rejects when nothing was saved. */
export async function stashPush(
  exec: Exec,
  cwd: string,
  options: StashPushOptions = {},
): Promise<string> {
  const message = checkStashMessage(options.message)
  const paths =
    options.paths && options.paths.length > 0
      ? [...new Set(options.paths.map((file) => (insideRoot(cwd, file), file)))]
      : []
  // `--literal-pathspecs`, `--message=<value>`, and `--` prevent option or pathspec injection.
  const args =
    paths.length > 0
      ? ['-c', 'core.quotepath=false', '--literal-pathspecs', 'stash', 'push']
      : ['stash', 'push']
  if (options.includeUntracked) args.push('--include-untracked')
  if (message !== undefined) args.push(`--message=${message}`)
  args.push('--', ...paths)
  const log = await runStashWrite(exec, cwd, args)
  if (NO_LOCAL_CHANGES_RE.test(log)) {
    throw new Error(t('git.stashNothingToSave'))
  }
  return log
}

/**
 * Resolves the current `stash@{k}` ref matching `expectedOid` so shifted stash indices still target
 * the originally selected stash entry, or fails with `conflict` when that OID is gone.
 */
async function resolveStashTarget(
  exec: Exec,
  cwd: string,
  ref: string,
  expectedOid?: string,
): Promise<string> {
  const checkedRef = checkStashRef(ref)
  if (expectedOid === undefined) return checkedRef
  const normalizedOid = checkStashOid(expectedOid)

  const result = await exec('git', ['stash', 'list', '-z', '--format=%gd%x1f%H'], {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (result.failure !== null || result.code !== 0) {
    throw new Error(commandFailureText('git stash list', result))
  }

  let matchedRef: string | null = null
  for (const record of result.stdout.split('\0')) {
    if (record === '') continue
    const sep = record.indexOf('\x1f')
    if (sep <= 0) continue
    const entryRef = record.slice(0, sep)
    const entryOid = record
      .slice(sep + 1)
      .trim()
      .toLowerCase()
    if (!isValidStashRef(entryRef) || entryOid !== normalizedOid) continue
    if (entryRef === checkedRef) return checkedRef
    matchedRef ??= entryRef
  }
  if (matchedRef !== null) return matchedRef
  throw new HostError(
    'conflict',
    `Stash entry ${checkedRef} (${normalizedOid.slice(0, 7)}) no longer exists; refresh the stash list and try again`,
  )
}

/** Applies a stash entry onto the working tree while keeping it on the stack. */
export async function stashApply(
  exec: Exec,
  cwd: string,
  ref: string,
  oid?: string,
): Promise<string> {
  const target = await resolveStashTarget(exec, cwd, ref, oid)
  return runStashWrite(exec, cwd, ['stash', 'apply', '--', target])
}

/** Applies a stash entry and removes it from the stack when it applies cleanly. */
export async function stashPop(
  exec: Exec,
  cwd: string,
  ref: string,
  oid?: string,
): Promise<string> {
  const target = await resolveStashTarget(exec, cwd, ref, oid)
  return runStashWrite(exec, cwd, ['stash', 'pop', '--', target])
}

/** Permanently drops a stash entry from the stack. */
export async function stashDrop(
  exec: Exec,
  cwd: string,
  ref: string,
  oid?: string,
): Promise<string> {
  const target = await resolveStashTarget(exec, cwd, ref, oid)
  return runStashWrite(exec, cwd, ['stash', 'drop', '--', target])
}
