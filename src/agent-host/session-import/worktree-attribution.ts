// Strictly read-only Git worktree auto-attribution.
// Inspects `.git` pointer files, `commondir`, and `HEAD` directly on disk without spawning
// subprocesses or modifying `.git`, grouping external worktree sessions under their main
// repository root while preserving the true worktree execution directory for native resume.

import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { normalizeLocalPath, pathKey } from '../paths'
import { parseDotGitPointer, resolveGitPath } from '../worktrees/git'

const MAX_WALK_DEPTH = 24
const MAX_DOT_GIT_BYTES = 4096
const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024
const COMMIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

export interface WorktreeAttribution {
  /** True when `cwd` exists as a directory on disk. */
  cwdExists: boolean
  /** Main repository root for external worktrees; otherwise the normalized `cwd`. */
  attributedProjectPath: string
  /** Worktree root directory (containing the `.git` pointer file) when `externalWorktree` is true. */
  worktreePath: string | null
  /** Checked-out Git branch name read read-only from `.git/HEAD`, or null when detached/unknown. */
  branch: string | null
  /** HEAD commit OID read read-only from `.git`, or null when unborn/unresolved. */
  headOid: string | null
  /** True when `cwd` belongs to a linked Git worktree rather than the main repository checkout. */
  externalWorktree: boolean
}

export interface WorktreeAttributionFs {
  stat(target: string): Promise<{ isDirectory(): boolean; isFile(): boolean }>
  lstat(target: string): Promise<{ isDirectory(): boolean; isFile(): boolean }>
  readFile(target: string, encoding: 'utf8'): Promise<string>
  realpath(target: string): Promise<string>
}

const DEFAULT_FS: WorktreeAttributionFs = {
  stat: (target) => stat(target),
  lstat: (target) => lstat(target),
  readFile: (target, encoding) => readFile(target, encoding),
  realpath: (target) => realpath(target),
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isWorktreeGitDir(gitDir: string, platform: Platform): boolean {
  const normalized = gitDir.replace(/\\/g, '/').replace(/\/+$/, '')
  return (
    /(?:^|\/)\.git\/worktrees\/[^/]+$/i.test(normalized) ||
    /(?:^|\/)worktrees\/[^/]+$/i.test(normalized) ||
    (platform === 'win32' && /(?:^|\/)worktrees\/[^/]+$/i.test(normalized))
  )
}

async function safeReadSmallFile(
  fs: WorktreeAttributionFs,
  file: string,
  maxBytes = MAX_DOT_GIT_BYTES,
): Promise<string | null> {
  try {
    const info = await fs.stat(file)
    if (!info.isFile()) return null
    const content = await fs.readFile(file, 'utf8')
    return content.length <= maxBytes ? content : content.slice(0, maxBytes)
  } catch {
    return null
  }
}

async function resolveRefOid(
  fs: WorktreeAttributionFs,
  commonGitDir: string,
  refName: string,
  p: path.PlatformPath,
): Promise<string | null> {
  const loosePath = p.join(commonGitDir, ...refName.split('/'))
  const loose = await safeReadSmallFile(fs, loosePath, 256)
  if (loose) {
    const trimmed = loose.trim()
    if (COMMIT_OID_RE.test(trimmed)) return trimmed.toLowerCase()
  }
  const packedPath = p.join(commonGitDir, 'packed-refs')
  const packed = await safeReadSmallFile(fs, packedPath, MAX_PACKED_REFS_BYTES)
  if (!packed) return null
  for (const line of packed.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || line.startsWith('^')) continue
    const space = line.indexOf(' ')
    if (space <= 0) continue
    const oid = line.slice(0, space).trim()
    const name = line.slice(space + 1).trim()
    if (name === refName && COMMIT_OID_RE.test(oid)) return oid.toLowerCase()
  }
  return null
}

async function readHeadInfo(
  fs: WorktreeAttributionFs,
  gitDir: string,
  commonGitDir: string,
  p: path.PlatformPath,
): Promise<{ branch: string | null; headOid: string | null }> {
  const headText = await safeReadSmallFile(fs, p.join(gitDir, 'HEAD'), 512)
  if (!headText) return { branch: null, headOid: null }
  const firstLine =
    headText
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/, 1)[0]
      ?.trim() ?? ''
  if (!firstLine) return { branch: null, headOid: null }
  const refMatch = /^ref:\s*(.+)$/i.exec(firstLine)
  if (refMatch?.[1]) {
    const refName = refMatch[1].trim()
    const branch = refName.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : refName
    const headOid = await resolveRefOid(fs, commonGitDir, refName, p)
    return { branch: branch || null, headOid }
  }
  if (COMMIT_OID_RE.test(firstLine)) {
    return { branch: null, headOid: firstLine.toLowerCase() }
  }
  return { branch: null, headOid: null }
}

/**
 * Resolves the main repository root and branch name for `rawCwd` strictly read-only.
 * Never spawns `git` and never writes to `.git`.
 */
export async function attributeDirectory(
  rawCwd: string,
  platform: Platform = process.platform as Platform,
  fs: WorktreeAttributionFs = DEFAULT_FS,
): Promise<WorktreeAttribution> {
  const p = pathApi(platform)
  const normalized = normalizeLocalPath(rawCwd.trim(), platform)
  let cwdExists: boolean
  try {
    cwdExists = (await fs.stat(normalized)).isDirectory()
  } catch {
    cwdExists = false
  }
  if (!cwdExists) {
    return {
      cwdExists: false,
      attributedProjectPath: normalized,
      worktreePath: null,
      branch: null,
      headOid: null,
      externalWorktree: false,
    }
  }

  const canonicalCwd = await fs.realpath(normalized).catch(() => p.resolve(normalized))
  let current = canonicalCwd
  const visited = new Set<string>()

  for (let depth = 0; depth < MAX_WALK_DEPTH; depth++) {
    const key = pathKey(current, platform)
    if (visited.has(key)) break
    visited.add(key)

    const dotGit = p.join(current, '.git')
    let dotGitStat: { isDirectory(): boolean; isFile(): boolean } | null
    try {
      dotGitStat = await fs.lstat(dotGit)
    } catch {
      dotGitStat = null
    }

    if (dotGitStat?.isDirectory()) {
      const { branch, headOid } = await readHeadInfo(fs, dotGit, dotGit, p)
      return {
        cwdExists: true,
        attributedProjectPath: canonicalCwd,
        worktreePath: null,
        branch,
        headOid,
        externalWorktree: false,
      }
    }

    if (dotGitStat?.isFile()) {
      const dotGitContent = await safeReadSmallFile(fs, dotGit)
      const pointer = dotGitContent ? parseDotGitPointer(dotGitContent) : null
      if (!pointer) break
      const gitDir = resolveGitPath(current, pointer, platform)
      const commondirRaw = await safeReadSmallFile(fs, p.join(gitDir, 'commondir'), 1024)
      const looksLikeWorktree = Boolean(commondirRaw) || isWorktreeGitDir(gitDir, platform)
      if (!looksLikeWorktree) {
        // Submodule `.git` file (`../.git/modules/<name>`): not a linked worktree.
        const { branch, headOid } = await readHeadInfo(fs, gitDir, gitDir, p)
        return {
          cwdExists: true,
          attributedProjectPath: canonicalCwd,
          worktreePath: null,
          branch,
          headOid,
          externalWorktree: false,
        }
      }

      let commonGitDir: string
      if (commondirRaw) {
        const commondirTarget = commondirRaw
          .replace(/^\uFEFF/, '')
          .split(/\r?\n/, 1)[0]
          ?.trim()
        commonGitDir = commondirTarget
          ? resolveGitPath(gitDir, commondirTarget, platform)
          : p.resolve(gitDir, '..', '..')
      } else {
        commonGitDir = p.resolve(gitDir, '..', '..')
      }
      const canonicalCommon = await fs.realpath(commonGitDir).catch(() => commonGitDir)
      const commonBase = p.basename(canonicalCommon).toLowerCase()
      const mainRepoRoot = commonBase === '.git' ? p.dirname(canonicalCommon) : canonicalCommon
      const canonicalMain = await fs.realpath(mainRepoRoot).catch(() => mainRepoRoot)
      const { branch, headOid } = await readHeadInfo(fs, gitDir, canonicalCommon, p)

      return {
        cwdExists: true,
        attributedProjectPath: canonicalMain,
        worktreePath: current,
        branch,
        headOid,
        externalWorktree: true,
      }
    }

    const parent = p.dirname(current)
    if (parent === current) break
    current = parent
  }

  return {
    cwdExists: true,
    attributedProjectPath: canonicalCwd,
    worktreePath: null,
    branch: null,
    headOid: null,
    externalWorktree: false,
  }
}

/** Memoized per-scan worktree attributor so hundreds of sessions share directory `.git` reads. */
export function createWorktreeAttributor(
  platform: Platform = process.platform as Platform,
  fs: WorktreeAttributionFs = DEFAULT_FS,
): (cwd: string) => Promise<WorktreeAttribution> {
  const cache = new Map<string, Promise<WorktreeAttribution>>()
  return (cwd: string) => {
    const key = pathKey(cwd, platform)
    let pending = cache.get(key)
    if (!pending) {
      pending = attributeDirectory(cwd, platform, fs)
      cache.set(key, pending)
    }
    return pending
  }
}
