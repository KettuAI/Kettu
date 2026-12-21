// Pi's session files, which Kettu finds by a session's id, lists for a folder and deletes. A file
// is `<time>_<session id>.jsonl`, its first line the session's header, in a folder pi names after
// the working directory. `pi --session` opens another folder's session only by its file, so a
// session is resumed by the file found here.

import { readFileSync } from 'node:fs'
import { open, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { getEnv, type Env } from '../find-command'
import type { Platform } from '@shared/platform'
import type { ListedSession } from '../connection'
import { normalizeLocalPath, pathKey, samePath } from '../paths'
import { titleWithoutAhead, withoutAhead } from '../session-updates'
import type { PiEntry } from './protocol'

const HEAD_BYTES = 64 * 1024
const TAIL_BYTES = 256 * 1024
const TITLE_CHARS = 80
/** The pi-acp adapter's own record of each session's file, which it kept in the user's home. */
const ADAPTER_MAP = ['.pi', 'pi-acp', 'session-map.json']
const ADAPTER_MAP_BYTES = 8 * 1024 * 1024

export interface PiFolders {
  /** Where pi keeps its sessions, each working directory's in a folder of its own. */
  sessions: string
  /** The adapter's session map, read only for sessions made through it. */
  adapterMap: string
}

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function resolveHome(env: Env, platform: Platform, home?: string): string {
  return (
    home ?? getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ?? os.homedir()
  )
}

/** Pi's agent configuration folder: an explicit folder, `PI_CODING_AGENT_DIR`, or `<home>/.pi/agent`. */
export function piAgentDir(
  env: Env,
  home: string,
  platform: Platform,
  chosen: string | null = null,
): string {
  const p = pathModule(platform)
  const named = chosen?.trim() || getEnv(env, 'PI_CODING_AGENT_DIR', platform)?.trim()
  return named ? p.resolve(home, named) : p.join(home, '.pi', 'agent')
}

function parseSessionDir(text: string, agentDir: string, platform: Platform): string | null {
  try {
    const parsed: unknown = JSON.parse(text)
    const dir =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { sessionDir?: unknown }).sessionDir
        : null
    if (typeof dir !== 'string' || !dir.trim()) return null
    const p = pathModule(platform)
    return p.isAbsolute(dir) ? dir : p.resolve(agentDir, dir)
  } catch {
    return null
  }
}

/** Synchronous lookup of Pi's sessions folder, for Settings' log locations. */
export function piSessionsLocation(
  env: Env,
  home: string,
  platform: Platform,
  chosen: string | null = null,
): string {
  const p = pathModule(platform)
  const fromEnv = getEnv(env, 'PI_CODING_AGENT_SESSION_DIR', platform)?.trim()
  if (fromEnv) return p.resolve(home, fromEnv)
  const agentDir = piAgentDir(env, home, platform, chosen)
  try {
    const configured = parseSessionDir(
      readFileSync(p.join(agentDir, 'settings.json'), 'utf8'),
      agentDir,
      platform,
    )
    if (configured) return configured
  } catch {
    // Missing or unreadable settings fall back to the default sessions folder.
  }
  return p.join(agentDir, 'sessions')
}

/** Async lookup of Pi's sessions folder, honoring environment variables and `<agentDir>/settings.json`. */
export async function piSessionsDir(
  env: Env,
  home: string,
  platform: Platform,
  chosen: string | null = null,
): Promise<string> {
  const { sessions } = await placed(env, platform, home, chosen)
  return sessions.dir
}

/** Pi's folders as its own environment and settings place them. */
export async function piFolders(
  env: Env,
  platform: Platform,
  home?: string,
  chosen: string | null = null,
): Promise<PiFolders> {
  const { sessions, adapterMap } = await placed(env, platform, home, chosen)
  return { sessions: sessions.dir, adapterMap }
}

async function placed(
  env: Env,
  platform: Platform,
  homeOverride?: string,
  chosen: string | null = null,
): Promise<{ sessions: { dir: string; byFolder: boolean }; adapterMap: string }> {
  const p = pathModule(platform)
  const home = resolveHome(env, platform, homeOverride)
  const agentDir = piAgentDir(env, home, platform, chosen)
  const adapterMap = p.join(home, ...ADAPTER_MAP)
  const fromEnv = getEnv(env, 'PI_CODING_AGENT_SESSION_DIR', platform)?.trim()
  if (fromEnv) {
    return { sessions: { dir: p.resolve(home, fromEnv), byFolder: false }, adapterMap }
  }
  const fromSettings = await sessionDirSetting(agentDir, platform)
  if (fromSettings) return { sessions: { dir: fromSettings, byFolder: false }, adapterMap }
  return { sessions: { dir: p.join(agentDir, 'sessions'), byFolder: true }, adapterMap }
}

function stripWindowsExtendedPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

function trimTrailingSeparators(value: string, platform: Platform): string {
  const p = pathModule(platform)
  const root = p.parse(value).root
  let end = value.length
  while (end > root.length && (value[end - 1] === p.sep || value[end - 1] === '/')) end--
  return value.slice(0, end)
}

function normalizeCwdForFolder(cwd: string, platform: Platform): string {
  const local = normalizeLocalPath(cwd, platform)
  const p = pathModule(platform)
  if (platform === 'win32') {
    const plain = stripWindowsExtendedPrefix(local).replace(/\//g, '\\')
    const normalized =
      /^[A-Za-z]:\\/.test(plain) || plain.startsWith('\\\\') ? p.normalize(plain) : p.resolve(plain)
    return trimTrailingSeparators(normalized, platform)
  }
  const normalized = p.isAbsolute(local) ? p.normalize(local) : p.resolve(local)
  return trimTrailingSeparators(normalized, platform)
}

async function existingBucketName(sessionsDir: string, target: string): Promise<string | null> {
  const targetLower = target.toLowerCase()
  let fallback: string | null = null
  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name === target) return entry.name
      if (fallback === null && entry.name.toLowerCase() === targetLower) {
        fallback = entry.name
      }
    }
  } catch {
    return null
  }
  return fallback
}

async function sessionBucketDirs(
  sessionsDir: string,
  cwd: string,
  platform: Platform,
): Promise<string[]> {
  const target = folderName(normalizeCwdForFolder(cwd, platform))
  if (platform !== 'win32') {
    return [path.join(sessionsDir, target)]
  }
  const targetLower = target.toLowerCase()
  const matched: string[] = []
  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name.toLowerCase() === targetLower) {
        matched.push(path.join(sessionsDir, entry.name))
      }
    }
  } catch {
    // Missing or unreadable sessions folder falls back to the direct candidate below.
  }
  return matched.length > 0 ? matched : [path.join(sessionsDir, target)]
}

/**
 * The folder pi keeps `cwd`'s sessions in by the user's own environment and settings, which Kettu
 * passes as `--session-dir`: a project's `.pi/settings.json` would otherwise move them into the
 * repository, even in a folder pi does not trust.
 */
export async function piSessionDir(env: Env, platform: Platform, cwd: string): Promise<string> {
  const p = pathModule(platform)
  const { sessions } = await placed(env, platform)
  if (!sessions.byFolder) return sessions.dir
  const target = folderName(normalizeCwdForFolder(cwd, platform))
  if (platform === 'win32') {
    const existing = await existingBucketName(sessions.dir, target)
    if (existing) return p.join(sessions.dir, existing)
  }
  return p.join(sessions.dir, target)
}

async function sessionDirSetting(agentDir: string, platform: Platform): Promise<string | null> {
  try {
    const p = pathModule(platform)
    return parseSessionDir(
      await readFile(p.join(agentDir, 'settings.json'), 'utf8'),
      agentDir,
      platform,
    )
  } catch {
    return null
  }
}

/** The folder name pi gives a working directory: its separators and colons as dashes. */
export function folderName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
}

export interface PiSessionHeader {
  id: string
  cwd: string
  parentSession?: string
}

const MAX_INCREMENTAL_BYTES = 16 * 1024 * 1024

async function readHead(file: string): Promise<string | null> {
  let handle
  try {
    handle = await open(file, 'r')
    const buffer = Buffer.alloc(HEAD_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0)
    const text = buffer.toString('utf8', 0, bytesRead)
    const end = text.indexOf('\n')
    return end === -1 ? text : text.slice(0, end)
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function readTail(file: string, size: number): Promise<string> {
  const start = Math.max(0, size - TAIL_BYTES)
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(size - start)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close().catch(() => {})
  }
}

export function parseHeader(line: string | null): PiSessionHeader | null {
  if (!line) return null
  try {
    const value = JSON.parse(line) as {
      type?: unknown
      id?: unknown
      cwd?: unknown
      parentSession?: unknown
    }
    if (value.type !== 'session' || typeof value.id !== 'string' || typeof value.cwd !== 'string') {
      return null
    }
    const parentSession =
      typeof value.parentSession === 'string' && value.parentSession.trim() !== ''
        ? value.parentSession
        : undefined
    return parentSession
      ? { id: value.id, cwd: value.cwd, parentSession }
      : { id: value.id, cwd: value.cwd }
  } catch {
    return null
  }
}

/** Reads and parses the first-line session header of a Pi `.jsonl` file. */
export async function readSessionHeader(file: string): Promise<PiSessionHeader | null> {
  return parseHeader(await readHead(file))
}

function canonicalForCompare(target: string, platform: Platform): string {
  const p = pathModule(platform)
  return pathKey(p.resolve(normalizeLocalPath(target, platform)), platform)
}

function isPathInside(candidate: string, root: string, platform: Platform): boolean {
  const p = pathModule(platform)
  const rel = p.relative(
    canonicalForCompare(root, platform),
    canonicalForCompare(candidate, platform),
  )
  return rel !== '' && !rel.startsWith('..') && !p.isAbsolute(rel)
}

/**
 * Validates that a candidate subagent `.jsonl` path resolves (after `realpath`) to a regular file
 * strictly inside one of `trustedRoots` and carries a valid Pi `session` header. When
 * `expectedParentFile` is provided and the header declares `parentSession`, requires it to match
 * `expectedParentFile` or lie within the parent's sibling subagent folder (for nested subagents).
 */
export async function validateSubagentSessionFile(
  file: string,
  trustedRoots: readonly string[],
  platform: Platform,
  expectedParentFile?: string | null,
): Promise<{ realFile: string; header: PiSessionHeader } | null> {
  const p = pathModule(platform)
  if (!file || !p.isAbsolute(file) || !file.endsWith('.jsonl')) return null
  const realFile = await realpath(file).catch(() => null)
  if (!realFile) return null
  const info = await stat(realFile).catch(() => null)
  if (!info?.isFile()) return null

  const realRoots: string[] = []
  for (const root of trustedRoots) {
    if (!root) continue
    const resolved = await realpath(root).catch(() => p.resolve(root))
    realRoots.push(resolved)
  }
  if (!realRoots.some((root) => isPathInside(realFile, root, platform))) return null

  const header = await readSessionHeader(realFile)
  if (!header) return null

  if (expectedParentFile && header.parentSession) {
    const parentReal = await realpath(expectedParentFile).catch(() => p.resolve(expectedParentFile))
    const headerParentReal = await realpath(header.parentSession).catch(() =>
      p.resolve(header.parentSession!),
    )
    const parentBase = expectedParentFile.endsWith('.jsonl')
      ? expectedParentFile.slice(0, -'.jsonl'.length)
      : null
    const parentBaseReal = parentBase
      ? await realpath(parentBase).catch(() => p.resolve(parentBase))
      : null
    const matchesParent =
      canonicalForCompare(headerParentReal, platform) === canonicalForCompare(parentReal, platform)
    const insideParentSubagents =
      parentBaseReal !== null && isPathInside(headerParentReal, parentBaseReal, platform)
    if (!matchesParent && !insideParentSubagents) return null
  }

  return { realFile, header }
}

/**
 * Reads newly appended Pi JSONL entries starting at `offset` bytes.
 * When `eof` is false (live tailing), stops at the last complete newline so partial writes are
 * left for the next poll; when `eof` is true (historical/final flush), also parses a trailing
 * newline-less line if valid JSON.
 */
export async function readPiSessionEntriesFrom(
  file: string,
  offset: number,
  eof = false,
): Promise<{ entries: PiEntry[]; nextOffset: number; header: PiSessionHeader | null }> {
  const start = Math.max(0, offset)
  const info = await stat(file).catch(() => null)
  if (!info?.isFile() || info.size <= start) {
    return { entries: [], nextOffset: start, header: null }
  }
  const toRead = Math.min(info.size - start, MAX_INCREMENTAL_BYTES)
  let handle
  try {
    handle = await open(file, 'r')
    const buffer = Buffer.alloc(toRead)
    const { bytesRead } = await handle.read(buffer, 0, toRead, start)
    if (bytesRead <= 0) return { entries: [], nextOffset: start, header: null }

    const slice = buffer.subarray(0, bytesRead)
    const lastNewline = slice.lastIndexOf(0x0a)
    let consumed = bytesRead
    if (!eof) {
      if (lastNewline === -1) {
        return { entries: [], nextOffset: start, header: null }
      }
      consumed = lastNewline + 1
    } else if (start + bytesRead < info.size && lastNewline !== -1) {
      // Truncated by the per-read byte cap: advance only to the last complete line boundary.
      consumed = lastNewline + 1
    }

    const text = slice.subarray(0, consumed).toString('utf8')
    const entries: PiEntry[] = []
    let header: PiSessionHeader | null = null
    for (const raw of text.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      const record = parsed as Record<string, unknown>
      if (record.type === 'session') {
        if (start === 0 && header === null) header = parseHeader(line)
        continue
      }
      if (typeof record.type !== 'string' || typeof record.id !== 'string' || record.id === '') {
        continue
      }
      const parentId =
        typeof record.parentId === 'string' && record.parentId !== '' ? record.parentId : null
      entries.push({ ...(record as unknown as PiEntry), id: record.id, parentId })
    }
    return { entries, nextOffset: start + consumed, header }
  } catch {
    return { entries: [], nextOffset: start, header: null }
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** The id a session file's name ends in. */
function idInName(name: string): string | null {
  if (!name.endsWith('.jsonl')) return null
  const base = name.slice(0, -'.jsonl'.length)
  const at = base.indexOf('_')
  return at === -1 ? base : base.slice(at + 1)
}

async function jsonlFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

async function subfolders(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

/** The file in `dir` whose name and header both name the session. */
async function findIn(dir: string, sessionId: string): Promise<string | null> {
  for (const file of await jsonlFiles(dir)) {
    if (idInName(path.basename(file)) !== sessionId) continue
    if (parseHeader(await readHead(file))?.id === sessionId) return file
  }
  return null
}

async function fromAdapterMap(map: string, sessionId: string): Promise<string | null> {
  try {
    if ((await stat(map)).size > ADAPTER_MAP_BYTES) return null
    const parsed = JSON.parse(await readFile(map, 'utf8')) as { sessions?: unknown }
    const sessions =
      typeof parsed.sessions === 'object' && parsed.sessions !== null
        ? (parsed.sessions as Record<string, unknown>)
        : {}
    const entry = sessions[sessionId] as { sessionFile?: unknown } | undefined
    const file = typeof entry?.sessionFile === 'string' ? entry.sessionFile : null
    if (!file || !path.isAbsolute(file)) return null
    return parseHeader(await readHead(file))?.id === sessionId ? file : null
  } catch {
    return null
  }
}

/**
 * The file of a session: in `known`, a folder pi named for a session of the directory it runs in,
 * in that directory's own folder when `cwd` names it, in any other folder of pi's sessions, as
 * after the directory moved, then where the adapter's map says. Null when pi has no file for it,
 * as for a session that was never prompted.
 */
export async function findSessionFile(
  folders: PiFolders,
  cwd: string | null,
  sessionId: string,
  known: string | null = null,
  platform: Platform = process.platform,
): Promise<string | null> {
  const own = cwd === null ? [] : await sessionBucketDirs(folders.sessions, cwd, platform)
  const first = [...new Set([...(known ? [known] : []), ...own, folders.sessions])]
  for (const dir of first) {
    const file = await findIn(dir, sessionId)
    if (file) return file
  }
  const seen = new Set(first)
  for (const dir of await subfolders(folders.sessions)) {
    if (seen.has(dir)) continue
    const file = await findIn(dir, sessionId)
    if (file) return file
  }
  return fromAdapterMap(folders.adapterMap, sessionId)
}

function titleIn(lines: readonly string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.includes('"session_info"')) continue
    try {
      const entry = JSON.parse(line) as { type?: unknown; name?: unknown }
      if (entry.type === 'session_info' && typeof entry.name === 'string') {
        const title = titleWithoutAhead(entry.name).trim()
        if (title) return title
      }
    } catch {
      // A line the tail cut.
    }
  }
  return null
}

function firstPrompt(lines: readonly string[]): string | null {
  for (const line of lines) {
    if (!line.includes('"user"')) continue
    try {
      const entry = JSON.parse(line) as {
        type?: unknown
        message?: { role?: unknown; content?: unknown }
      }
      if (entry.type !== 'message' || entry.message?.role !== 'user') continue
      const content = entry.message.content
      let text: string | undefined
      if (typeof content === 'string') {
        text = withoutAhead(content).trim()
      } else if (Array.isArray(content)) {
        for (const block of content as { type?: unknown; text?: unknown }[]) {
          if (block.type !== 'text' || typeof block.text !== 'string') continue
          const cleaned = withoutAhead(block.text).trim()
          if (cleaned) {
            text = cleaned
            break
          }
        }
      }
      if (text) return [...text].slice(0, TITLE_CHARS).join('')
    } catch {
      // A line the read cut.
    }
  }
  return null
}

function lastTime(lines: readonly string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i]!) as { timestamp?: unknown }
      if (typeof entry.timestamp !== 'string') continue
      const time = Date.parse(entry.timestamp)
      if (Number.isFinite(time)) return new Date(time).toISOString()
    } catch {
      // A line the tail cut.
    }
  }
  return null
}

async function describe(
  file: string,
  cwd: string,
  platform: Platform,
): Promise<ListedSession | null> {
  const header = parseHeader(await readHead(file))
  if (!header || !header.cwd || !cwd || !samePath(header.cwd, cwd, platform)) return null
  let title: string | null = null
  let updatedAt: string | null = null
  try {
    const info = await stat(file)
    const tail = (await readTail(file, info.size)).split(/\r?\n/)
    title = titleIn(tail)
    updatedAt = lastTime(tail) ?? info.mtime.toISOString()
    // A session's name is its title; without one, the start of its first prompt stands for it.
    if (!title) {
      const head =
        info.size <= TAIL_BYTES ? tail : (await readFile(file, 'utf8')).split(/\r?\n/, 4_000)
      title = firstPrompt(head)
    }
  } catch {
    // Listed without what could not be read.
  }
  return { sessionId: header.id, title, updatedAt, cwd: header.cwd }
}

/**
 * The saved sessions of a working directory, the latest first: those in its own folder, in
 * `known`, and directly in pi's sessions folder, as a session folder the user set holds them.
 */
export async function listSessionFiles(
  folders: PiFolders,
  cwd: string,
  known: string | null = null,
  platform: Platform = process.platform,
): Promise<ListedSession[]> {
  const own = await sessionBucketDirs(folders.sessions, cwd, platform)
  const dirs = [...new Set([...(known ? [known] : []), ...own, folders.sessions])]
  const files = (await Promise.all(dirs.map(jsonlFiles))).flat()
  const listed = new Map<string, ListedSession>()
  for (const file of files) {
    const session = await describe(file, cwd, platform)
    if (session && !listed.has(session.sessionId)) listed.set(session.sessionId, session)
  }
  return [...listed.values()].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
}

/** Deletes a session's file; one that is gone already is no failure. */
export async function removeSessionFile(file: string): Promise<void> {
  await rm(file, { force: true })
}
