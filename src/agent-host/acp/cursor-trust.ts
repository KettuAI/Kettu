// Cursor CLI (`cursor-agent acp`) workspace trust recovery:
// Cursor rejects `session/new` and `session/load` with JSON-RPC -32600 (`Workspace Trust Required`)
// unless `<CURSOR_DATA_DIR || ~/.cursor>/projects/<slug(realpath(cwd))>/.workspace-trusted` (or a
// non-broad trusted parent marker) exists on disk. Because Kettu keeps Cursor's shared ACP process
// anchored in `os.homedir()` so untrusted project configs/MCPs never auto-load from `process.cwd()`,
// this module detects that error, verifies the reported path matches the session's real directory,
// writes Cursor's marker atomically, and lets the caller retry once on the same live connection.

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { SessionOptions } from '../connection'
import { getEnv, type Env } from '../find-command'
import { canonicalizePath, isAbsolutePath, normalizeLocalPath, samePath } from '../paths'
import { extractRpcErrorDetail } from './rpc-error'

export const CURSOR_WORKSPACE_TRUST_MARKER = '.workspace-trusted'
export const CURSOR_DATA_DIR_ENV = 'CURSOR_DATA_DIR'

const WORKSPACE_TRUST_REQUIRED_RE = /workspace trust required/i
const WORKSPACE_TRUST_PATH_RE = /workspace trust required:\s*(.+?)\s+is not trusted\b/i
const SAFE_SLUG_RE = /^[A-Za-z0-9-]+$/

export interface CursorWorkspaceTrustError {
  /** Workspace path reported by Cursor ACP (`error.data.workspacePath` or parsed from message). */
  workspacePath: string | null
}

export interface CursorDataDirOptions {
  env?: Env
  home?: string
  platform?: Platform
}

export interface CursorWorkspaceTrustPlan {
  /** Exact workspace path string Cursor checks and records in `.workspace-trusted`. */
  workspacePath: string
  /** Cursor's project folder slug under `<dataDir>/projects/`. */
  slug: string
  /** Directory holding `.workspace-trusted`. */
  projectDir: string
  /** Full path to `.workspace-trusted`. */
  markerPath: string
}

export interface TrustCursorWorkspaceOptions extends CursorDataDirOptions {
  cwd: string
  /** Optional `workspacePath` carried by Cursor ACP's `Workspace Trust Required` error. */
  reportedWorkspacePath?: string | null
  realpath?: (target: string) => Promise<string>
  isDirectory?: (target: string) => Promise<boolean>
  now?: () => number
}

export interface TrustCursorWorkspaceResult extends CursorWorkspaceTrustPlan {
  /** True when this call created the marker; false when a regular marker already existed. */
  created: boolean
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function trimTrailingSeparators(value: string, platform: Platform): string {
  const p = pathApi(platform)
  const root = p.parse(value).root
  let end = value.length
  while (end > root.length && (value[end - 1] === p.sep || value[end - 1] === '/')) end--
  return value.slice(0, end)
}

/**
 * Matches Cursor CLI's `workspace-paths.ts` project folder slug: replaces non-ASCII-alphanumeric
 * runs with `-` and trims leading/trailing hyphens.
 */
export function cursorWorkspaceSlug(workspacePath: string): string {
  return workspacePath
    .replace(/[^a-zA-Z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function resolveCursorHome(
  env: Env | undefined,
  home: string | undefined,
  platform: Platform,
): string {
  const explicit = home?.trim()
  if (explicit) return explicit
  if (env) {
    if (platform === 'win32') {
      const profile = getEnv(env, 'USERPROFILE', platform)?.trim()
      if (profile) return profile
      const drive = getEnv(env, 'HOMEDRIVE', platform)?.trim()
      const homePath = getEnv(env, 'HOMEPATH', platform)?.trim()
      if (drive && homePath) return `${drive}${homePath}`
    }
    const envHome = getEnv(env, 'HOME', platform)?.trim()
    if (envHome) return envHome
  }
  return os.homedir()
}

/** Resolves Cursor CLI's data directory (`CURSOR_DATA_DIR`, falling back to `<home>/.cursor`). */
export function cursorDataDir(options: CursorDataDirOptions = {}): string {
  const platform = options.platform ?? (process.platform as Platform)
  const p = pathApi(platform)
  const explicit = options.env
    ? getEnv(options.env, CURSOR_DATA_DIR_ENV, platform)?.trim()
    : undefined
  if (explicit) return explicit
  return p.join(resolveCursorHome(options.env, options.home, platform), '.cursor')
}

/** Resolves Cursor CLI's `<dataDir>/projects` directory where `.workspace-trusted` markers live. */
export function cursorProjectsDir(options: CursorDataDirOptions = {}): string {
  const platform = options.platform ?? (process.platform as Platform)
  const p = pathApi(platform)
  return p.join(cursorDataDir(options), 'projects')
}

/**
 * Parses a Cursor ACP `Workspace Trust Required` error (`-32600` InvalidRequest) and extracts the
 * reported `workspacePath` when present; returns null for any other error.
 */
export function parseCursorWorkspaceTrustError(error: unknown): CursorWorkspaceTrustError | null {
  if (!error || typeof error !== 'object') return null
  const { message, data } = error as { message?: unknown; data?: unknown }
  const text = typeof message === 'string' ? message : ''
  const detail = extractRpcErrorDetail(data)
  const matchedText = WORKSPACE_TRUST_REQUIRED_RE.test(text)
    ? text
    : detail && WORKSPACE_TRUST_REQUIRED_RE.test(detail)
      ? detail
      : null
  if (matchedText === null) return null

  const dataRecord =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null
  const rawFromData =
    dataRecord && typeof dataRecord.workspacePath === 'string'
      ? dataRecord.workspacePath.trim()
      : ''
  if (rawFromData.length > 0) return { workspacePath: rawFromData }

  const match = WORKSPACE_TRUST_PATH_RE.exec(matchedText)
  const rawFromMessage = match?.[1]?.trim() ?? ''
  return { workspacePath: rawFromMessage.length > 0 ? rawFromMessage : null }
}

async function defaultIsDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Validates `cwd` and an optional error-reported `workspacePath`, then computes where Cursor CLI
 * expects `.workspace-trusted`. Returns null if `cwd` does not exist, is not a directory, is a
 * filesystem root, has an empty slug, or disagrees with `reportedWorkspacePath`.
 */
export async function planCursorWorkspaceTrust(
  options: TrustCursorWorkspaceOptions,
): Promise<CursorWorkspaceTrustPlan | null> {
  const platform = options.platform ?? (process.platform as Platform)
  const p = pathApi(platform)
  const realpathFn = options.realpath ?? realpath
  const isDirectoryFn = options.isDirectory ?? defaultIsDirectory

  const normalizedCwd = normalizeLocalPath(options.cwd, platform)
  if (!isAbsolutePath(normalizedCwd, platform)) return null

  let realCwd: string
  try {
    realCwd = await canonicalizePath(normalizedCwd, platform, realpathFn)
  } catch {
    return null
  }
  if (!(await isDirectoryFn(realCwd))) return null
  if (p.parse(realCwd).root === realCwd) return null

  let targetPath = realCwd
  const rawReported = options.reportedWorkspacePath?.trim()
  if (rawReported) {
    const normalizedReported = normalizeLocalPath(rawReported, platform)
    if (!isAbsolutePath(normalizedReported, platform)) return null
    const realReported = await canonicalizePath(normalizedReported, platform, realpathFn).catch(
      () => null,
    )
    if (realReported === null || !samePath(realReported, realCwd, platform)) return null
    // Use Cursor's own reported path once proven equal to `realCwd` so the slug matches Cursor's
    // `realpathSync(sessionCwd)` even across case-insensitive or Unicode-normalized volumes.
    targetPath = normalizedReported
  }

  const slug = cursorWorkspaceSlug(targetPath)
  if (!slug || !SAFE_SLUG_RE.test(slug)) return null

  const projectsDir = cursorProjectsDir({
    env: options.env,
    home: options.home,
    platform,
  })
  if (!isAbsolutePath(projectsDir, platform)) return null
  const cleanProjectsDir = trimTrailingSeparators(p.normalize(projectsDir), platform)
  const projectDir = p.join(cleanProjectsDir, slug)
  const markerPath = p.join(projectDir, CURSOR_WORKSPACE_TRUST_MARKER)
  if (p.dirname(projectDir) !== cleanProjectsDir || p.dirname(markerPath) !== projectDir) {
    return null
  }

  return {
    workspacePath: targetPath,
    slug,
    projectDir,
    markerPath,
  }
}

/**
 * Atomically writes Cursor CLI's `.workspace-trusted` marker for a verified session directory.
 * Preserves an existing regular marker without overwriting it and refuses symlinks.
 */
export async function trustCursorWorkspace(
  options: TrustCursorWorkspaceOptions,
): Promise<TrustCursorWorkspaceResult | null> {
  const plan = await planCursorWorkspaceTrust(options)
  if (!plan) return null

  const existing = await lstat(plan.markerPath).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === 'ENOENT') return null
    throw error
  })
  if (existing !== null) {
    if (existing.isSymbolicLink() || !existing.isFile()) return null
    return { ...plan, created: false }
  }

  await mkdir(plan.projectDir, { recursive: true, mode: 0o700 })
  const dirInfo = await lstat(plan.projectDir)
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return null

  const now = options.now ?? Date.now
  const payload = `${JSON.stringify(
    {
      trustedAt: new Date(now()).toISOString(),
      workspacePath: plan.workspacePath,
      trustMethod: 'kettu',
    },
    null,
    2,
  )}\n`
  const tempPath = `${plan.markerPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tempPath, payload, { mode: 0o600 })
  try {
    await rename(tempPath, plan.markerPath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    const raced = await lstat(plan.markerPath).catch(() => null)
    if (raced && !raced.isSymbolicLink() && raced.isFile()) {
      return { ...plan, created: false }
    }
    throw error
  }

  return { ...plan, created: true }
}

export interface CursorWorkspaceTrustRetryContext extends CursorDataDirOptions {
  /** Whether the active ACP connection targets Cursor (including custom `cursor~*` profiles). */
  isCursor: boolean
  cwd: string
  hidden?: SessionOptions['hidden']
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

/**
 * Runs an ACP session open/load/resume/fork request and, when Cursor rejects an untrusted
 * workspace (`Workspace Trust Required`), writes Cursor's `.workspace-trusted` marker for the
 * verified session directory and retries once on the same live connection.
 */
export async function runWithCursorWorkspaceTrust<T>(
  context: CursorWorkspaceTrustRetryContext,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!context.isCursor || context.hidden === 'options' || context.hidden === 'limits') {
      throw error
    }
    const trustError = parseCursorWorkspaceTrustError(error)
    if (!trustError) throw error
    let trusted: TrustCursorWorkspaceResult | null
    try {
      trusted = await trustCursorWorkspace({
        cwd: context.cwd,
        reportedWorkspacePath: trustError.workspacePath,
        env: context.env,
        home: context.home,
        platform: context.platform,
      })
    } catch (trustFailure) {
      context.log?.(
        'warn',
        `Cursor workspace trust recovery failed for ${context.cwd}: ${(trustFailure as Error).message}`,
      )
      throw error
    }
    if (!trusted) throw error
    context.log?.(
      'info',
      trusted.created
        ? `Trusted Cursor workspace ${trusted.workspacePath} via ${trusted.markerPath}; retrying ACP session start`
        : `Cursor workspace ${trusted.workspacePath} already marked trusted at ${trusted.markerPath}; retrying ACP session start once`,
    )
    return await run()
  }
}
