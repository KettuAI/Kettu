// What Kettu reads about a Claude Code session another program had, such as a terminal: how its
// last request was made, from the end of its own transcript, who wrote its last message, and
// whether a Claude Code process outside an SDK host still has it open. Only settings, usage and
// that writer are read, never what was said.

import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { canonicalClaudeModel, type HarnessId } from '@shared/agents'
import { harnessOf, type AgentId } from '@shared/thread'
import type { SessionImportInfo } from '@shared/session-import'
import { agyTranscriptFile } from './acp/agy-metrics'
import { AGY_APP_DATA_DIRS, resolveAgyAppDataDir } from './acp/agy-store'
import { findCodexRollout } from './model-requests/codex'
import { findSessionFile as findPiSessionFile, piFolders } from './pi/session-files'
import {
  cacheTtlOfLine,
  createClaudeTranscriptPathCache,
  scanBackwards,
  type ClaudeTranscriptPathCache,
} from './prompt-cache'
import { claudeEntrypoint } from './claude/entrypoint'
import { projectsFolder } from './usage/readers/claude'
import { codexHome } from './usage/readers/codex'

/** The last request of a session's main thread, as its transcript records it. */
export interface LastRequest {
  /** When its last reply came, in ms. */
  at: number
  /** How long the latest cache write lasts, in ms; null when the end of the transcript has none. */
  ttl: number | null
  /** The model id, with Claude Code's context suffix such as `[1m]` when it runs with one. */
  model: string | null
  effort: string | null
  fast: boolean | null
  /** The permission mode it last ran in. */
  mode: string | null
  /** The tokens the last request read in all, which a change of model or effort writes again. */
  context: number | null
}

/** A Claude Code process outside any SDK host that has a session open. */
export interface SessionHolder {
  pid: number
  /** Where it runs, such as `cli` for a terminal. */
  entrypoint: string | null
  busy: boolean
}

/** The last message of a transcript's main thread. */
export interface TranscriptTail {
  uuid: string
  /** A program outside an SDK host wrote it, such as a terminal. */
  outside: boolean
  /** Last modified time (ms) of the transcript file for baseline backfill comparison. */
  updatedAt?: number
}

/** `configDir`: the configuration folder the session belongs to, null for the default. */
export interface OutsideReader {
  /**
   * What `holder` and `tail` of an agent's session wait for before they can look, which is where
   * the agent keeps its files; null when they can look now.
   */
  waiting?(agentId: AgentId): Promise<unknown> | null
  lastRequest(
    agentId: AgentId,
    projectPath: string,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<LastRequest | null>
  holder(
    agentId: AgentId,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<SessionHolder | null>
  tail(
    agentId: AgentId,
    projectPath: string,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<TranscriptTail | null>
}

// Requests of the main thread; titles, summaries and subagents have sources of their own.
const MAIN_SOURCES = (source: unknown): boolean =>
  typeof source === 'string' && (source === 'sdk' || source.startsWith('repl_main_thread'))
const NEEDLES = ['"assistant"', '"api-request"', '"permission-mode"', '"model"']

interface Found {
  at?: number
  usage?: { context: number | null; fast: boolean | null }
  ttl?: number | null
  request?: { model: string | null; effort: string | null }
  mode?: string | null
  modelId?: string | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const stringOr = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null
const count = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0)

/** Takes what one transcript line says; true once nothing more is wanted. */
function take(found: Found, json: string): boolean {
  if (!NEEDLES.some((needle) => json.includes(needle))) return false
  let line: unknown
  try {
    line = JSON.parse(json)
  } catch {
    return false
  }
  if (!isRecord(line) || line.isSidechain === true) return false
  if (line.type === 'assistant' && isRecord(line.message) && isRecord(line.message.usage)) {
    if (found.at === undefined) {
      const at = Date.parse(String(line.timestamp))
      if (Number.isFinite(at)) {
        const usage = line.message.usage
        found.at = at
        found.usage = {
          context:
            count(usage.input_tokens) +
              count(usage.cache_read_input_tokens) +
              count(usage.cache_creation_input_tokens) || null,
          fast: usage.speed === 'fast' ? true : usage.speed === 'standard' ? false : null,
        }
      }
    }
    if (found.ttl === undefined) {
      const ttl = cacheTtlOfLine(json)
      if (ttl !== null) found.ttl = ttl
    }
  } else if (line.type === 'api-request' && MAIN_SOURCES(line.querySource)) {
    if (found.request === undefined && isRecord(line.params)) {
      const config = isRecord(line.params.output_config) ? line.params.output_config : {}
      found.request = { model: stringOr(line.params.model), effort: stringOr(config.effort) }
    }
  } else if (line.type === 'permission-mode') {
    if (found.mode === undefined) found.mode = stringOr(line.permissionMode)
  } else if (line.type === 'attachment' && isRecord(line.attachment)) {
    const attachment = line.attachment
    if (attachment.type === 'model' && found.modelId === undefined) {
      found.modelId = isRecord(attachment.identity) ? stringOr(attachment.identity.modelId) : null
    }
  }
  return (
    found.at !== undefined &&
    found.ttl !== undefined &&
    found.request !== undefined &&
    found.mode !== undefined &&
    found.modelId !== undefined
  )
}

/**
 * The model a request named, with the context suffix of the model the session was told it runs on
 * when that is the same model, since a request names the model without it.
 */
function modelOf(found: Found): string | null {
  const requested = found.request?.model ?? null
  const told = found.modelId ?? null
  if (!requested) return told
  return told && canonicalClaudeModel(told) === canonicalClaudeModel(requested) ? told : requested
}

/** The last request of a transcript, read backwards from its end; null with no reply in it. */
export async function readLastRequest(
  file: string,
  options: { limit?: number; chunk?: number } = {},
): Promise<LastRequest | null> {
  const found: Found = {}
  await scanBackwards(file, (line) => take(found, line.toString('utf8')), options)
  if (found.at === undefined) return null
  return {
    at: found.at,
    ttl: found.ttl ?? null,
    model: modelOf(found),
    effort: found.request?.effort ?? null,
    fast: found.usage?.fast ?? null,
    mode: found.mode ?? null,
    context: found.usage?.context ?? null,
  }
}

const MESSAGE_NEEDLES = ['"type":"user"', '"type":"assistant"']

/**
 * Default `CLAUDE_CODE_ENTRYPOINT` stamped by the TypeScript Agent SDK when Kettu leaves the
 * variable unset (custom third-party endpoints / cloud backends) or in earlier Kettu builds.
 */
const KETTU_SDK_ENTRYPOINT = 'sdk-ts'

/**
 * Whether a Claude Code transcript or session-lock `entrypoint` belongs to Kettu itself: either
 * Kettu's configured entrypoint (`own`, normally `kettu` or a user-supplied custom label) or the
 * TypeScript Agent SDK default (`sdk-ts`). Other SDK clients such as `sdk-cli` or `sdk-py` are
 * treated as external writers and holders. Another client that also uses `sdk-ts` cannot be
 * distinguished by entrypoint alone and remains treated as own.
 */
function isOwnClaudeEntrypoint(entrypoint: string | null, own: string | null): boolean {
  return entrypoint === KETTU_SDK_ENTRYPOINT || (own !== null && entrypoint === own)
}

/**
 * The last message of a transcript's main thread, read backwards from its end. `own` is the entry
 * point Kettu's own Claude Code runs under when it is not `sdk-ts`; null when the transcript has
 * no message or its writer is not recorded.
 */
export async function readTail(
  file: string,
  own: string | null = null,
  options: { limit?: number; chunk?: number } = {},
): Promise<TranscriptTail | null> {
  let found: TranscriptTail | null = null
  await scanBackwards(
    file,
    (line) => {
      if (!MESSAGE_NEEDLES.some((needle) => line.includes(needle))) return false
      let json: unknown
      try {
        json = JSON.parse(line.toString('utf8'))
      } catch {
        return false
      }
      if (!isRecord(json) || json.isSidechain === true) return false
      if (json.type !== 'user' && json.type !== 'assistant') return false
      const uuid = stringOr(json.uuid)
      if (!uuid) return false
      const entrypoint = stringOr(json.entrypoint)
      found = {
        uuid,
        outside: entrypoint !== null && !isOwnClaudeEntrypoint(entrypoint, own),
      }
      return true
    },
    options,
  )
  return found
}

/**
 * 反向扫描 Pi 会话 JSONL 文件，返回最后一条非 header 条目的 id 与文件修改时间，
 * 供判断会话释放期间是否被原生 Pi CLI 追加了新回合。
 */
export async function readPiTail(
  file: string,
  options: { limit?: number; chunk?: number } = {},
): Promise<TranscriptTail | null> {
  let uuid: string | null = null
  await scanBackwards(
    file,
    (line) => {
      if (!line.includes('"id"')) return false
      let json: unknown
      try {
        json = JSON.parse(line.toString('utf8'))
      } catch {
        return false
      }
      if (!isRecord(json) || json.type === 'session') return false
      const id = stringOr(json.id)
      if (!id) return false
      uuid = id
      return true
    },
    options,
  )
  if (!uuid) return null
  const info = await stat(file).catch(() => null)
  return {
    uuid,
    outside: true,
    ...(info ? { updatedAt: info.mtimeMs } : {}),
  }
}

/**
 * Scans a Codex rollout JSONL file backwards and returns a stable tail fingerprint
 * (`<endOffset>:<sha256-prefix>`) for the last non-metadata record, ignoring broken trailing lines,
 * header-only `session_meta` files, and compressed `.zst` archives.
 */
export async function readCodexTail(
  file: string,
  options: { limit?: number; chunk?: number } = {},
): Promise<TranscriptTail | null> {
  if (file.endsWith('.zst')) return null
  let uuid: string | null = null
  await scanBackwards(
    file,
    (line, endOffset) => {
      const raw = line.toString('utf8').trim()
      if (!raw || !raw.includes('"type"')) return false
      let json: unknown
      try {
        json = JSON.parse(raw)
      } catch {
        return false
      }
      if (!isRecord(json)) return false
      const type = stringOr(json.type)
      if (!type || type === 'session_meta') return false
      if (
        type === 'event_msg' &&
        isRecord(json.payload) &&
        json.payload.type === 'thread_settings_applied'
      ) {
        return false
      }
      const digest = createHash('sha256').update(raw).digest('hex').slice(0, 16)
      uuid = `${endOffset}:${digest}`
      return true
    },
    options,
  )
  if (!uuid) return null
  const info = await stat(file).catch(() => null)
  return {
    uuid,
    outside: true,
    ...(info ? { updatedAt: info.mtimeMs } : {}),
  }
}

/** Whether an Antigravity `USER_INPUT` line is a bare `/compact` command (no summarization args). */
function isBareAgyCompactStep(record: Record<string, unknown>): boolean {
  const raw = stringOr(record.content) ?? stringOr(record.text)
  if (raw === null) return false
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw)
  const body = (match ? match[1]! : raw).trim()
  return body === '/compact'
}

/**
 * Whether an Antigravity `transcript.jsonl` line represents a conversational turn step that should
 * advance the outside-sync baseline. Non-conversational records (`GENERIC`, `SYSTEM_MESSAGE`,
 * `CHECKPOINT`, `ERROR_MESSAGE`) and bare `/compact` commands are ignored so background or native
 * compactions and async internal log flushes never trigger spurious outside-write reloads.
 */
function isAgyConversationStep(record: Record<string, unknown>): boolean {
  const type = stringOr(record.type)
  if (type === 'PLANNER_RESPONSE') return true
  if (type !== 'USER_INPUT') return false
  return !isBareAgyCompactStep(record)
}

/**
 * Scans an Antigravity `transcript.jsonl` file backwards and returns a stable tail fingerprint
 * (`<endOffset>:<sha256-prefix>`) for the last conversational turn line (`PLANNER_RESPONSE` or
 * non-`/compact` `USER_INPUT`), skipping blank, partial, malformed, or non-conversational lines.
 */
export async function readAgyTail(
  file: string,
  options: { limit?: number; chunk?: number } = {},
): Promise<TranscriptTail | null> {
  let uuid: string | null = null
  await scanBackwards(
    file,
    (line, endOffset) => {
      const raw = line.toString('utf8').trim()
      if (!raw) return false
      let json: unknown
      try {
        json = JSON.parse(raw)
      } catch {
        return false
      }
      if (!isRecord(json) || !isAgyConversationStep(json)) return false
      const digest = createHash('sha256').update(raw).digest('hex').slice(0, 16)
      uuid = `${endOffset}:${digest}`
      return true
    },
    options,
  )
  if (!uuid) return null
  const info = await stat(file).catch(() => null)
  return {
    uuid,
    outside: true,
    ...(info ? { updatedAt: info.mtimeMs } : {}),
  }
}

/** Whether a harness uses tail-baseline comparison (no per-line entrypoint stamp). */
export function usesTailBaselineHarness(harness: HarnessId): boolean {
  return harness === 'pi' || harness === 'codex' || harness === 'antigravity'
}

/** Whether a harness may share a user session with an external process on disk. */
export function isSharedOutsideHarness(harness: HarnessId): boolean {
  return harness === 'claude-code' || usesTailBaselineHarness(harness)
}

/** Whether a harness supports periodic outside-update polling while a session is visible. */
export function isOutsidePollableHarness(harness: HarnessId): boolean {
  return harness === 'claude-code' || harness === 'antigravity'
}

/**
 * Resolves the config directory passed to `OutsideReader` for a session record, falling back to
 * `importInfo.sourceConfigDir` for imported Antigravity sessions whose `record.configDir` is unset.
 */
export function outsideConfigDirOf(record: {
  agentId: AgentId
  configDir?: string
  importInfo?: Pick<SessionImportInfo, 'sourceHarness' | 'sourceConfigDir'>
}): string | null {
  if (record.configDir) return record.configDir
  if (
    harnessOf(record.agentId) === 'antigravity' &&
    record.importInfo?.sourceHarness === 'antigravity' &&
    record.importInfo.sourceConfigDir
  ) {
    return record.importInfo.sourceConfigDir
  }
  return null
}

/** Whether a process runs, as far as signal 0 can tell; one of another user's runs too. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * The process outside any SDK host that has the session open, from the files Claude Code's running
 * processes keep in its `sessions` folder, each named for its process id. An SDK host's own, and
 * one under `own`, the entry point Kettu's Claude Code runs under, are left out: Kettu attaches
 * its own sessions itself.
 */
export async function findHolder(
  folder: string,
  acpSessionId: string,
  isAlive: (pid: number) => boolean = alive,
  ownPids?: ReadonlySet<number>,
  own: string | null = null,
): Promise<SessionHolder | null> {
  const names = await readdir(folder).catch(() => [])
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    // Each file is named `<pid>.json`; skip Kettu's own and exited PIDs before reading the file.
    const filePid = Number(name.slice(0, -5))
    if (!Number.isInteger(filePid) || filePid <= 0) continue
    if (ownPids?.has(filePid) || !isAlive(filePid)) continue
    let entry: unknown
    try {
      entry = JSON.parse(await readFile(path.join(folder, name), 'utf8'))
    } catch {
      continue
    }
    if (!isRecord(entry) || entry.sessionId !== acpSessionId) continue
    const pid = entry.pid
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) continue
    if (ownPids?.has(pid)) continue
    const entrypoint = stringOr(entry.entrypoint)
    if (isOwnClaudeEntrypoint(entrypoint, own)) continue
    if (pid !== filePid && !isAlive(pid)) continue
    return { pid, entrypoint, busy: entry.status === 'busy' }
  }
  return null
}

const PI_PATH_CACHE_LIMIT = 1_000
const CODEX_PATH_CACHE_LIMIT = 1_000
const AGY_PATH_CACHE_LIMIT = 1_000

async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

export function claudeOutside(deps: {
  platform: Platform
  home: string
  env(): Promise<Record<string, string | undefined>>
  /** Resolves per-agent environment variables for Pi session file discovery. */
  piEnv?: (agentId: AgentId) => Promise<Record<string, string | undefined>>
  /** Resolves per-agent environment variables for Codex rollout discovery. */
  codexEnv?: (agentId: AgentId) => Promise<Record<string, string | undefined>>
  /** PIDs of agent child processes started by Kettu, skipped before reading session files. */
  ownPids?: () => ReadonlySet<number>
  /** Shared bounded cache of resolved Claude transcript file paths. */
  transcriptCache?: ClaudeTranscriptPathCache
  /** What the environments above still wait for; null once they are given at once. */
  waiting?: () => Promise<unknown> | null
  log(level: 'info' | 'warn' | 'error', message: string): void
}): OutsideReader {
  const transcriptCache = deps.transcriptCache ?? createClaudeTranscriptPathCache()
  const piFound = new Map<string, string>()
  const codexFound = new Map<string, string>()
  const agyFound = new Map<string, string>()
  const root = async (configDir: string | null): Promise<string> =>
    projectsFolder(await deps.env(), deps.home, deps.platform, configDir)
  const resolveClaude = (
    projectPath: string,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<string | null> =>
    transcriptCache.resolve(() => root(configDir), projectPath, acpSessionId, configDir)
  const resolvePi = async (
    agentId: AgentId,
    projectPath: string,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<string | null> => {
    const key = `${agentId}\0${configDir ?? ''}\0${acpSessionId}`
    let file = piFound.get(key)
    if (!file || !(await isRegularFile(file))) {
      if (file) piFound.delete(key)
      const env = deps.piEnv ? await deps.piEnv(agentId) : await deps.env()
      const folders = await piFolders(env, deps.platform, deps.home, configDir)
      file =
        (await findPiSessionFile(folders, projectPath, acpSessionId, null, deps.platform)) ??
        undefined
      if (!file) return null
      piFound.delete(key)
      piFound.set(key, file)
      if (piFound.size > PI_PATH_CACHE_LIMIT) piFound.delete(piFound.keys().next().value!)
    }
    return file
  }
  const resolveCodex = async (
    agentId: AgentId,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<string | null> => {
    const key = `${agentId}\0${configDir ?? ''}\0${acpSessionId}`
    let file = codexFound.get(key)
    if (!file || file.endsWith('.zst') || !(await isRegularFile(file))) {
      if (file) codexFound.delete(key)
      const env = deps.codexEnv ? await deps.codexEnv(agentId) : await deps.env()
      const p = deps.platform === 'win32' ? path.win32 : path.posix
      const chosen = configDir?.trim()
      const home = chosen ? p.resolve(deps.home, chosen) : codexHome(env, deps.home, deps.platform)
      const found = await findCodexRollout(home, acpSessionId)
      if (!found || found.endsWith('.zst')) return null
      file = found
      codexFound.delete(key)
      codexFound.set(key, file)
      if (codexFound.size > CODEX_PATH_CACHE_LIMIT) {
        codexFound.delete(codexFound.keys().next().value!)
      }
    }
    return file
  }
  const resolveAgy = async (
    agentId: AgentId,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<string | null> => {
    const key = `${agentId}\0${configDir ?? ''}\0${acpSessionId}`
    let file = agyFound.get(key)
    if (!file || !(await isRegularFile(file))) {
      if (file) agyFound.delete(key)
      const p = deps.platform === 'win32' ? path.win32 : path.posix
      const chosen = configDir?.trim()
      let baseHome = deps.home
      if (chosen) {
        const resolved = p.resolve(deps.home, chosen)
        baseHome = p.basename(resolved).toLowerCase() === '.gemini' ? p.dirname(resolved) : resolved
      }
      const preferred = await resolveAgyAppDataDir(acpSessionId, baseHome)
      const dirs = preferred
        ? [preferred, ...AGY_APP_DATA_DIRS.filter((dir) => dir !== preferred)]
        : AGY_APP_DATA_DIRS
      for (const appDataDir of dirs) {
        const candidate = agyTranscriptFile(acpSessionId, baseHome, appDataDir)
        if (candidate && (await isRegularFile(candidate))) {
          file = candidate
          break
        }
      }
      if (!file) return null
      agyFound.delete(key)
      agyFound.set(key, file)
      if (agyFound.size > AGY_PATH_CACHE_LIMIT) {
        agyFound.delete(agyFound.keys().next().value!)
      }
    }
    return file
  }
  return {
    // Antigravity's files are found without the environment.
    waiting: (agentId) =>
      harnessOf(agentId) === 'antigravity' ? null : (deps.waiting?.() ?? null),
    async lastRequest(agentId, projectPath, acpSessionId, configDir) {
      if (harnessOf(agentId) !== 'claude-code') return null
      const file = await resolveClaude(projectPath, acpSessionId, configDir)
      if (!file) return null
      try {
        return await readLastRequest(file)
      } catch (error) {
        deps.log('warn', `Could not read ${file}: ${(error as Error).message}`)
        return null
      }
    },
    async holder(agentId, acpSessionId, configDir) {
      if (harnessOf(agentId) !== 'claude-code') return null
      const folder = path.join(path.dirname(await root(configDir)), 'sessions')
      const own = claudeEntrypoint(await deps.env(), deps.platform)
      return findHolder(folder, acpSessionId, undefined, deps.ownPids?.(), own)
    },
    async tail(agentId, projectPath, acpSessionId, configDir) {
      const harness = harnessOf(agentId)
      if (harness === 'antigravity') {
        try {
          const file = await resolveAgy(agentId, acpSessionId, configDir)
          if (!file) return null
          return await readAgyTail(file)
        } catch (error) {
          deps.log(
            'warn',
            `Could not read Antigravity transcript ${acpSessionId}: ${(error as Error).message}`,
          )
          return null
        }
      }
      if (harness === 'codex') {
        try {
          const file = await resolveCodex(agentId, acpSessionId, configDir)
          if (!file) return null
          return await readCodexTail(file)
        } catch (error) {
          deps.log(
            'warn',
            `Could not read Codex rollout ${acpSessionId}: ${(error as Error).message}`,
          )
          return null
        }
      }
      if (harness === 'pi') {
        try {
          const file = await resolvePi(agentId, projectPath, acpSessionId, configDir)
          if (!file) return null
          return await readPiTail(file)
        } catch (error) {
          deps.log('warn', `Could not read Pi session ${acpSessionId}: ${(error as Error).message}`)
          return null
        }
      }
      if (harness !== 'claude-code') return null
      const file = await resolveClaude(projectPath, acpSessionId, configDir)
      if (!file) return null
      try {
        return await readTail(file, claudeEntrypoint(await deps.env(), deps.platform))
      } catch (error) {
        deps.log('warn', `Could not read ${file}: ${(error as Error).message}`)
        return null
      }
    },
  }
}
