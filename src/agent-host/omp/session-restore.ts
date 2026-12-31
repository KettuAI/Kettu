// Recovery helpers for OMP (`omp acp`) sessions whose recorded model was deleted or renamed.
// Headless `omp acp` refuses to load or resume a stored session when its last recorded model no
// longer exists (`Could not restore model <model>`). When possible, Kettu appends a standard
// `model_change` entry pointing at an available model so OMP can load and continue the session
// natively; otherwise Kettu replays the local `.jsonl` transcript directly so history stays open.

import { randomBytes } from 'node:crypto'
import { appendFile, open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { getEnv, type Env } from '../find-command'
import { isInside } from '../paths'
import { SessionMapper } from '../pi/mapper'
import type { PiEntry } from '../pi/protocol'
import { folderName } from '../pi/session-files'
import { paced } from '../replay-pace'
import type { MapperContext, MapperOutput } from '../session-updates'

const MODEL_RESTORE_ERROR_RE = /could not restore model\s+([^\r\n]+)/i
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i
const ACP_HANDLES_FILE = 'acp-session-handles.json'
const HEADER_PEEK_BYTES = 16 * 1024
const MAX_HANDLES_BYTES = 2 * 1024 * 1024
const MAX_SESSION_BYTES = 128 * 1024 * 1024
const MAX_SCAN_DIRS = 512

export interface LocatedOmpSession {
  file: string
  root: string
  sessionId: string
}

interface RawOmpEntry {
  type: string
  id?: string
  parentId?: string | null
  activeLeafId?: string | null
  timestamp?: string
  [key: string]: unknown
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function expandHome(value: string, home: string, platform: Platform): string {
  const p = pathApi(platform)
  if (value === '~') return home
  if (value.startsWith('~/') || (platform === 'win32' && value.startsWith('~\\'))) {
    return p.join(home, value.slice(2))
  }
  return value
}

function normalizeProfile(raw: string | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed || trimmed === 'default') return null
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.endsWith('.') ||
    !PROFILE_NAME_RE.test(trimmed) ||
    WINDOWS_RESERVED_RE.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

function normalizeConfigDirName(raw: string | undefined): string {
  const trimmed = raw?.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return '.omp'
  }
  return trimmed
}

/** Extracts the missing model selector from OMP's `Could not restore model <model>` error. */
export function parseOmpModelRestoreError(error: unknown): string | null {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : null
  if (!message) return null
  const match = MODEL_RESTORE_ERROR_RE.exec(message)
  if (!match) return null
  const selector = match[1]!.trim().replace(/[.;]+$/, '')
  return selector || null
}

/** Candidate OMP agent directories and session roots for the given environment. */
export function ompSessionRoots(
  env: Env,
  home: string,
  platform: Platform,
): { agentDirs: string[]; sessionsDirs: string[] } {
  const p = pathApi(platform)
  const effectiveHome =
    home || getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) || os.homedir()
  const explicitAgentDir =
    getEnv(env, 'PI_CODING_AGENT_DIR', platform)?.trim() ||
    getEnv(env, 'OMP_CODING_AGENT_DIR', platform)?.trim() ||
    getEnv(env, 'OMP_AGENT_DIR', platform)?.trim()
  const configDirName = normalizeConfigDirName(
    getEnv(env, 'PI_CONFIG_DIR', platform) ?? getEnv(env, 'OMP_CONFIG_DIR', platform),
  )
  const ompProfile = getEnv(env, 'OMP_PROFILE', platform)
  const piProfile = getEnv(env, 'PI_PROFILE', platform)
  const profile = normalizeProfile(ompProfile !== undefined ? ompProfile : piProfile)

  const agentDirs: string[] = []
  const sessionsDirs: string[] = []
  const addDir = (list: string[], dir: string): void => {
    const resolved = p.resolve(dir)
    if (!list.includes(resolved)) list.push(resolved)
  }

  const ownSessionsDir = getEnv(env, 'PI_CODING_AGENT_SESSION_DIR', platform)?.trim()
  if (ownSessionsDir) addDir(sessionsDirs, expandHome(ownSessionsDir, effectiveHome, platform))

  if (explicitAgentDir) {
    const dir = expandHome(explicitAgentDir, effectiveHome, platform)
    addDir(agentDirs, dir)
    addDir(sessionsDirs, p.join(dir, 'sessions'))
    return { agentDirs, sessionsDirs }
  }

  const baseRoot = p.join(effectiveHome, configDirName)
  if (platform === 'linux') {
    const xdgData = getEnv(env, 'XDG_DATA_HOME', platform)?.trim()
    if (xdgData) {
      const xdgBase = p.join(expandHome(xdgData, effectiveHome, platform), 'omp')
      if (profile) addDir(sessionsDirs, p.join(xdgBase, 'profiles', profile, 'sessions'))
      addDir(sessionsDirs, p.join(xdgBase, 'sessions'))
    }
  }

  if (profile) {
    const profileAgent = p.join(baseRoot, 'profiles', profile, 'agent')
    addDir(agentDirs, profileAgent)
    addDir(sessionsDirs, p.join(profileAgent, 'sessions'))
  }
  const defaultAgent = p.join(baseRoot, 'agent')
  addDir(agentDirs, defaultAgent)
  addDir(sessionsDirs, p.join(defaultAgent, 'sessions'))
  if (profile) addDir(sessionsDirs, p.join(baseRoot, 'profiles', profile, 'sessions'))
  addDir(sessionsDirs, p.join(baseRoot, 'sessions'))

  return { agentDirs, sessionsDirs }
}

async function readAcpHandleTargets(
  agentDirs: readonly string[],
  sessionId: string,
): Promise<string[]> {
  const ids = [sessionId]
  for (const agentDir of agentDirs) {
    const handlesPath = path.join(agentDir, ACP_HANDLES_FILE)
    try {
      const info = await stat(handlesPath)
      if (!info.isFile() || info.size > MAX_HANDLES_BYTES) continue
      const parsed = JSON.parse(await readFile(handlesPath, 'utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      const moved = (parsed as Record<string, unknown>)[sessionId]
      if (typeof moved === 'string' && moved.trim() !== '' && !ids.includes(moved)) {
        ids.unshift(moved)
      }
    } catch {
      // Optional handles file may not exist yet.
    }
  }
  return ids
}

async function readSessionHeaderId(filePath: string): Promise<string | null> {
  const handle = await open(filePath, 'r').catch(() => null)
  if (!handle) return null
  try {
    const buf = Buffer.allocUnsafe(HEADER_PEEK_BYTES)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    if (bytesRead === 0) return null
    const text = buf.subarray(0, bytesRead).toString('utf8')
    let checked = 0
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      checked++
      try {
        const parsed = JSON.parse(line) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
        const obj = parsed as Record<string, unknown>
        if (obj.type === 'session' && typeof obj.id === 'string' && obj.id !== '') {
          return obj.id
        }
        // Skip leading metadata lines (`session_title_slot` and OMP 19.6.1 `title`); any other type means no header.
        if (obj.type !== 'session_title_slot' && obj.type !== 'title') return null
      } catch {
        return null
      }
      if (checked >= 4) break
    }
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

async function validateCandidateFile(
  candidate: string,
  realRoot: string,
  targetIds: readonly string[],
  platform: Platform,
): Promise<LocatedOmpSession | null> {
  const realFile = await realpath(candidate).catch(() => null)
  if (!realFile || !isInside(realFile, realRoot, platform)) return null
  const info = await stat(realFile).catch(() => null)
  if (!info || !info.isFile() || info.size > MAX_SESSION_BYTES) return null
  const headerId = await readSessionHeaderId(realFile)
  if (!headerId || !targetIds.includes(headerId)) return null
  return { file: realFile, root: realRoot, sessionId: headerId }
}

async function scanDirForSession(
  dir: string,
  realRoot: string,
  targetIds: readonly string[],
  platform: Platform,
): Promise<LocatedOmpSession | null> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const named = targetIds.map((): string[] => [])
  const rest: string[] = []
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    if (!entry.name.endsWith('.jsonl') || entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    const target = targetIds.findIndex(
      (id) => entry.name.endsWith(`_${id}.jsonl`) || entry.name === `${id}.jsonl`,
    )
    ;(named[target] ?? rest).push(full)
  }
  // The file a session moved to goes before the one it left.
  for (const candidate of [...named.flat(), ...rest]) {
    const hit = await validateCandidateFile(candidate, realRoot, targetIds, platform)
    if (hit) return hit
  }
  return null
}

/**
 * Locates and security-validates an OMP session `.jsonl` file by session ID, resolving ACP handle
 * redirects, preferring the `cwd`-encoded directory, and enforcing `realpath` root containment.
 */
export async function findOmpSessionFile(options: {
  sessionId: string
  cwd: string
  env: Env
  home: string
  platform: Platform
}): Promise<LocatedOmpSession | null> {
  const { sessionId, cwd, env, home, platform } = options
  if (!sessionId.trim()) return null
  const { agentDirs, sessionsDirs } = ompSessionRoots(env, home, platform)
  const targetIds = await readAcpHandleTargets(agentDirs, sessionId)
  const resolvedCwd = cwd ? await realpath(cwd).catch(() => cwd) : ''
  const preferredDirs = new Set<string>()
  if (cwd) preferredDirs.add(folderName(cwd))
  if (resolvedCwd && resolvedCwd !== cwd) preferredDirs.add(folderName(resolvedCwd))

  for (const sessionsDir of sessionsDirs) {
    const realRoot = await realpath(sessionsDir).catch(() => null)
    if (!realRoot) continue

    for (const dirName of preferredDirs) {
      const hit = await scanDirForSession(
        path.join(realRoot, dirName),
        realRoot,
        targetIds,
        platform,
      )
      if (hit) return hit
    }

    const rootEntries = await readdir(realRoot, { withFileTypes: true }).catch(() => [])
    let scannedDirs = 0
    for (const entry of rootEntries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const hit = await validateCandidateFile(
          path.join(realRoot, entry.name),
          realRoot,
          targetIds,
          platform,
        )
        if (hit) return hit
        continue
      }
      if (!entry.isDirectory() || preferredDirs.has(entry.name)) continue
      if (++scannedDirs > MAX_SCAN_DIRS) break
      const hit = await scanDirForSession(
        path.join(realRoot, entry.name),
        realRoot,
        targetIds,
        platform,
      )
      if (hit) return hit
    }
  }
  return null
}

function entryLeafId(entry: RawOmpEntry & { id: string }): string | null {
  if ('activeLeafId' in entry) {
    return typeof entry.activeLeafId === 'string' ? entry.activeLeafId : null
  }
  return entry.id
}

function resolveOmpLeafId(entries: readonly (RawOmpEntry & { id: string })[]): string | null {
  const last = entries[entries.length - 1]
  if (!last) return null
  const leafId = entryLeafId(last)
  if (leafId === null || leafId === last.id || entries.some((entry) => entry.id === leafId)) {
    return leafId
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entryLeafId(entry) === entry.id) return entry.id
  }
  return null
}

async function parseValidatedOmpFile(options: {
  file: string
  root: string
  sessionId: string
  platform: Platform
}): Promise<{
  realFile: string
  endsWithNewline: boolean
  isEmpty: boolean
  entries: (RawOmpEntry & { id: string })[]
  ids: Set<string>
  leafId: string | null
} | null> {
  const { file, root, sessionId, platform } = options
  const realRoot = await realpath(root).catch(() => null)
  const realFile = await realpath(file).catch(() => null)
  if (!realRoot || !realFile || !isInside(realFile, realRoot, platform)) return null
  const info = await stat(realFile).catch(() => null)
  if (!info || !info.isFile() || info.size > MAX_SESSION_BYTES) return null

  const raw = await readFile(realFile, 'utf8').catch(() => null)
  if (raw === null) return null

  let headerMatched = false
  const entries: (RawOmpEntry & { id: string })[] = []
  const ids = new Set<string>()
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
    const obj = parsed as RawOmpEntry
    if (obj.type === 'session_title_slot' || obj.type === 'title') continue
    if (obj.type === 'session') {
      if (typeof obj.id === 'string' && obj.id === sessionId) headerMatched = true
      continue
    }
    if (typeof obj.id === 'string' && obj.id !== '') {
      entries.push(obj as RawOmpEntry & { id: string })
      ids.add(obj.id)
    }
  }
  if (!headerMatched) return null
  return {
    realFile,
    endsWithNewline: raw.endsWith('\n'),
    isEmpty: raw.length === 0,
    entries,
    ids,
    leafId: resolveOmpLeafId(entries),
  }
}

/** Reads the active branch entries of a validated OMP `.jsonl` session file. */
export async function readOmpSessionBranch(options: {
  file: string
  root: string
  sessionId: string
  platform: Platform
}): Promise<{ entries: PiEntry[]; leafId: string | null } | null> {
  const parsed = await parseValidatedOmpFile(options)
  if (!parsed) return null
  const { entries, leafId } = parsed
  if (!leafId) return { entries: [], leafId: null }

  const byId = new Map<string, RawOmpEntry & { id: string }>()
  for (const entry of entries) byId.set(entry.id, entry)

  const branch: (RawOmpEntry & { id: string })[] = []
  const seen = new Set<string>()
  let current = byId.get(leafId)
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    branch.push(current)
    current = typeof current.parentId === 'string' ? byId.get(current.parentId) : undefined
  }
  branch.reverse()

  let resetIdx = -1
  for (let i = 0; i < branch.length; i++) {
    if (branch[i]!.type === 'reset_boundary') resetIdx = i
  }
  const active = resetIdx >= 0 ? branch.slice(resetIdx + 1) : branch
  return {
    entries: active as unknown as PiEntry[],
    leafId,
  }
}

/**
 * Appends a standard OMP `model_change` entry (`role: "default"`) at the active leaf of a
 * validated OMP `.jsonl` file so `omp acp` can restore the session on an available fallback model.
 */
export async function appendOmpModelChange(options: {
  file: string
  root: string
  sessionId: string
  model: string
  platform: Platform
}): Promise<boolean> {
  const model = options.model.trim()
  if (!model) return false
  const parsed = await parseValidatedOmpFile(options)
  if (!parsed) return false

  let id = randomBytes(8).toString('hex')
  while (parsed.ids.has(id)) {
    id = randomBytes(8).toString('hex')
  }
  const record = {
    type: 'model_change',
    id,
    parentId: parsed.leafId,
    timestamp: new Date().toISOString(),
    model,
    role: 'default',
  }
  const prefix = parsed.isEmpty || parsed.endsWithNewline ? '' : '\n'
  try {
    await appendFile(parsed.realFile, `${prefix}${JSON.stringify(record)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** Replays a validated OMP `.jsonl` file locally into a Kettu session target without OMP RPC. */
export async function replayOmpLocalHistory(options: {
  file: string
  root: string
  sessionId: string
  cwd: string
  platform: Platform
  deliver: (build: (ctx: MapperContext) => MapperOutput | null) => boolean
  signal?: AbortSignal | undefined
}): Promise<{ ok: boolean; emitted: boolean }> {
  const branch = await readOmpSessionBranch(options)
  if (!branch) return { ok: false, emitted: false }
  const mapper = new SessionMapper(options.cwd)
  let emitted = false
  await paced(
    branch.entries,
    (entry) => {
      if (options.deliver((ctx) => mapper.entry(entry, ctx))) emitted = true
    },
    { signal: options.signal },
  )
  return { ok: true, emitted }
}
