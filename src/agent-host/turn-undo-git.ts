// Live Git working-tree and index status verification for turn undo.
// Prevents turn undo from reverting files whose changes were already committed or reverted in Git,
// while short-circuiting with zero subprocesses in non-Git directories.

import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { createExec, GIT_TIMEOUT_MS, type Exec } from './git/exec'

const STATUS_BATCH_SIZE = 200

export interface TurnUndoGitFileState {
  /** True when Git confirmed this path is clean against HEAD (already committed or reverted). */
  clean: boolean
  /** Realpath-resolved Git working-tree top-level directory. */
  topLevel: string
  /** POSIX-style path relative to `topLevel`. */
  repoRelPath: string
}

let defaultExec: Exec | null = null

function resolveExec(exec?: Exec): Exec {
  if (exec) return exec
  defaultExec ??= createExec(() => process.env).exec
  return defaultExec
}

function normalizeGitRelPath(value: string, platform: Platform): string {
  const slashed = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return platform === 'win32' ? slashed.toLowerCase() : slashed
}

function fieldsAfter(record: string, spaces: number): string {
  let index = 0
  for (let count = 0; count < spaces; count++) {
    const next = record.indexOf(' ', index)
    if (next < 0) return ''
    index = next + 1
  }
  return record.slice(index)
}

interface ParsedUndoPorcelain {
  unborn: boolean
  dirtyPaths: Set<string>
  ignoredPaths: Set<string>
  ignoredDirs: string[]
}

/**
 * Parses `git status --porcelain=v2 --branch -z --untracked-files=all --ignored=matching`
 * into unborn state, dirty working-tree/index paths, and gitignored paths/directories.
 */
export function parsePorcelainV2ForUndo(output: string, platform: Platform): ParsedUndoPorcelain {
  let unborn = false
  const dirtyPaths = new Set<string>()
  const ignoredPaths = new Set<string>()
  const ignoredDirs: string[] = []
  const records = output.split('\0')

  const addDirty = (raw: string): void => {
    const norm = normalizeGitRelPath(raw, platform)
    if (norm) dirtyPaths.add(norm)
  }

  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (record === '') continue
    if (record.startsWith('# ')) {
      if (record === '# branch.oid (initial)') unborn = true
      continue
    }
    switch (record[0]) {
      case '1': {
        // 1 XY sub mH mI mW hH hI path
        addDirty(fieldsAfter(record, 8))
        break
      }
      case '2': {
        // 2 XY sub mH mI mW hH hI Xscore path\0origPath
        addDirty(fieldsAfter(record, 9))
        const orig = records[++i]
        if (orig) addDirty(orig)
        break
      }
      case 'u': {
        // u XY sub m1 m2 m3 mW h1 h2 h3 path
        addDirty(fieldsAfter(record, 10))
        break
      }
      case '?': {
        if (record.length > 2) addDirty(record.slice(2))
        break
      }
      case '!': {
        if (record.length > 2) {
          const raw = record.slice(2)
          if (raw.endsWith('/')) {
            const normDir = normalizeGitRelPath(raw, platform)
            if (normDir) ignoredDirs.push(`${normDir}/`)
          } else {
            const norm = normalizeGitRelPath(raw, platform)
            if (norm) ignoredPaths.add(norm)
          }
        }
        break
      }
    }
  }

  return { unborn, dirtyPaths, ignoredPaths, ignoredDirs }
}

function isDirtyOrIgnored(parsed: ParsedUndoPorcelain, normRelPath: string): boolean {
  if (parsed.unborn) return true
  if (parsed.dirtyPaths.has(normRelPath) || parsed.ignoredPaths.has(normRelPath)) return true
  for (let i = 0; i < parsed.ignoredDirs.length; i++) {
    if (normRelPath.startsWith(parsed.ignoredDirs[i]!)) return true
  }
  return false
}

async function findEnclosingGitMarkerDir(
  startDir: string,
  platform: Platform,
  cache: Map<string, string | null>,
): Promise<string | null> {
  const api = platform === 'win32' ? path.win32 : path.posix
  const visited: string[] = []
  let current = startDir
  while (true) {
    const cached = cache.get(current)
    if (cached !== undefined) {
      for (const dir of visited) cache.set(dir, cached)
      return cached
    }
    visited.push(current)
    try {
      await lstat(api.join(current, '.git'))
      for (const dir of visited) cache.set(dir, current)
      return current
    } catch {
      // No .git entry at this level (or directory does not exist yet); keep walking upward.
    }
    const parent = api.dirname(current)
    if (parent === current) {
      for (const dir of visited) cache.set(dir, null)
      return null
    }
    current = parent
  }
}

async function resolveGitTopLevel(
  markerDir: string,
  platform: Platform,
  exec: Exec,
  cache: Map<string, string | null>,
): Promise<string | null> {
  const cached = cache.get(markerDir)
  if (cached !== undefined) return cached
  const api = platform === 'win32' ? path.win32 : path.posix
  const res = await exec('git', ['rev-parse', '--show-toplevel'], {
    cwd: markerDir,
    timeoutMs: GIT_TIMEOUT_MS,
  })
  if (res.failure !== null || res.code !== 0) {
    cache.set(markerDir, null)
    return null
  }
  const rawRoot = res.stdout.trim()
  if (!rawRoot) {
    cache.set(markerDir, null)
    return null
  }
  const resolved = await realpath(rawRoot).catch(() => api.resolve(rawRoot))
  cache.set(markerDir, resolved)
  return resolved
}

async function queryGitStatusPaths(
  topLevel: string,
  repoRelPaths: readonly string[],
  platform: Platform,
  exec: Exec,
): Promise<ParsedUndoPorcelain> {
  let unborn = false
  const dirtyPaths = new Set<string>()
  const ignoredPaths = new Set<string>()
  const ignoredDirs: string[] = []

  for (let start = 0; start < repoRelPaths.length; start += STATUS_BATCH_SIZE) {
    const batch = repoRelPaths.slice(start, start + STATUS_BATCH_SIZE)
    const res = await exec(
      'git',
      [
        '--literal-pathspecs',
        '-c',
        'core.quotepath=false',
        'status',
        '--porcelain=v2',
        '--branch',
        '-z',
        '--untracked-files=all',
        '--ignored=matching',
        '--',
        ...batch,
      ],
      { cwd: topLevel, timeoutMs: GIT_TIMEOUT_MS },
    )
    if (res.failure !== null || res.code !== 0) {
      const detail = res.stderr.trim() || res.message || `exit code ${String(res.code)}`
      throw new Error(`Failed to verify Git working-tree status: ${detail}`)
    }
    const parsed = parsePorcelainV2ForUndo(res.stdout, platform)
    if (parsed.unborn) unborn = true
    for (const p of parsed.dirtyPaths) dirtyPaths.add(p)
    for (const p of parsed.ignoredPaths) ignoredPaths.add(p)
    for (const d of parsed.ignoredDirs) ignoredDirs.push(d)
  }

  return { unborn, dirtyPaths, ignoredPaths, ignoredDirs }
}

/**
 * Checks live Git working-tree and index status for every candidate undo target in batches
 * grouped by enclosing Git repository root. Targets outside any Git working tree are omitted
 * from the returned map.
 */
export async function checkTurnUndoGitCleanPaths(options: {
  targets: readonly { key: string; targetPath: string }[]
  platform: Platform
  exec?: Exec
}): Promise<Map<string, TurnUndoGitFileState>> {
  const out = new Map<string, TurnUndoGitFileState>()
  if (options.targets.length === 0) return out

  const { platform } = options
  const api = platform === 'win32' ? path.win32 : path.posix
  const markerCache = new Map<string, string | null>()

  const withMarker: { key: string; targetPath: string; markerDir: string }[] = []
  for (const target of options.targets) {
    const markerDir = await findEnclosingGitMarkerDir(
      api.dirname(target.targetPath),
      platform,
      markerCache,
    )
    if (markerDir !== null) {
      withMarker.push({ ...target, markerDir })
    }
  }
  if (withMarker.length === 0) return out

  const exec = resolveExec(options.exec)
  const topLevelCache = new Map<string, string | null>()
  const byRepo = new Map<string, { key: string; repoRelPath: string; normRelPath: string }[]>()

  for (const entry of withMarker) {
    const topLevel = await resolveGitTopLevel(entry.markerDir, platform, exec, topLevelCache)
    if (!topLevel) continue
    const rel = api.relative(topLevel, entry.targetPath)
    if (!rel || rel === '.' || rel.startsWith('..') || api.isAbsolute(rel)) continue
    const repoRelPath = rel.split(platform === 'win32' ? /[\\/]/ : '/').join('/')
    const normRelPath = normalizeGitRelPath(repoRelPath, platform)
    let list = byRepo.get(topLevel)
    if (!list) {
      list = []
      byRepo.set(topLevel, list)
    }
    list.push({ key: entry.key, repoRelPath, normRelPath })
  }

  for (const [topLevel, items] of byRepo) {
    const uniqueRelPaths = [...new Set(items.map((item) => item.repoRelPath))]
    const parsed = await queryGitStatusPaths(topLevel, uniqueRelPaths, platform, exec)
    for (const item of items) {
      out.set(item.key, {
        clean: !isDirtyOrIgnored(parsed, item.normRelPath),
        topLevel,
        repoRelPath: item.repoRelPath,
      })
    }
  }

  return out
}

/** Re-checks a single file's Git working-tree/index state immediately before writing on undo. */
export async function recheckSingleFileGitClean(options: {
  topLevel: string
  repoRelPath: string
  platform: Platform
  exec?: Exec
}): Promise<boolean> {
  const exec = resolveExec(options.exec)
  const parsed = await queryGitStatusPaths(
    options.topLevel,
    [options.repoRelPath],
    options.platform,
    exec,
  )
  return !isDirtyOrIgnored(parsed, normalizeGitRelPath(options.repoRelPath, options.platform))
}
