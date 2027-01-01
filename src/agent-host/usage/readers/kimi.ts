// Kimi Code local usage log reader:
// Scans `<KIMI_CODE_HOME|HOME/.kimi-code>/sessions/<workspace>/<session>/agents/*/wire.jsonl`
// (plus legacy `~/.kimi/sessions` when present). Supports both legacy assistant projections
// (`agent.message.appended` / `human.agent.message.appended`) and newer `step.end` + `usage.record`
// loop events. Tokens are already fresh-input separated (`inputOther`, `output`, `inputCacheRead`,
// `inputCacheCreation`).

import { createHash } from 'node:crypto'
import { existsSync, type Dirent } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { configLocations } from '../../agent-details'
import { getEnv } from '../../find-command'
import { FailedReads } from '../failed-reads'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import { readdir, realpath } from '../log-folders'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID: AgentId = 'kimi'
const STATE_VERSION = 1

type JsonRecord = Record<string, unknown>

interface KimiCursorState {
  v: typeof STATE_VERSION
  lastModel: string | null
  project: string | null
}

interface CandidateFile {
  file: string
  sessionId: string
  agentName: string
  project: string | null
}

interface PendingFile extends CandidateFile {
  cursor: FileCursor | null
  bytes: number
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function asObject(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function parseTime(value: unknown, fallbackAt: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value)
  }
  if (typeof value === 'string') {
    const num = Number(value)
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num)
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallbackAt
}

function restoreState(raw: string | null): KimiCursorState | null {
  if (!raw) return null
  try {
    const parsed = asObject(JSON.parse(raw))
    if (!parsed || parsed.v !== STATE_VERSION) return null
    return {
      v: STATE_VERSION,
      lastModel: typeof parsed.lastModel === 'string' ? parsed.lastModel : null,
      project: typeof parsed.project === 'string' ? parsed.project : null,
    }
  } catch {
    return null
  }
}

export function kimiSessionsFolder(
  env: ScanContext['env'],
  home: string,
  platform: Platform = process.platform,
): string {
  const folder = configLocations(
    'kimi',
    (name) => getEnv(env, name, platform)?.trim(),
    home,
    platform,
  ).find((item) => item.id === 'folder')?.candidates[0]
  const p = pathApi(platform)
  return p.join(folder ?? p.join(home, '.kimi-code'), 'sessions')
}

function resolveExtraKimiRoot(raw: string, home: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const p = pathApi(platform)
  const resolved = p.resolve(home, trimmed)
  if (p.basename(resolved) === 'sessions') return resolved
  const nested = p.join(resolved, 'sessions')
  return existsSync(nested) ? nested : resolved
}

function kimiRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const p = pathApi(platform)
  const roots = [kimiSessionsFolder(env, home, platform)]
  // Also include legacy ~/.kimi/sessions when KIMI_CODE_HOME is not explicitly set and it exists.
  if (!getEnv(env, 'KIMI_CODE_HOME', platform)?.trim()) {
    const legacy = p.join(home, '.kimi', 'sessions')
    if (existsSync(legacy) && !roots.includes(legacy)) roots.push(legacy)
  }
  for (const extra of extraPaths ?? []) {
    const resolved = resolveExtraKimiRoot(extra, home, platform)
    if (resolved && !roots.includes(resolved)) roots.push(resolved)
  }
  return roots
}

const mayBeFolder = (entry: Dirent): boolean => entry.isDirectory() || entry.isSymbolicLink()

async function listEntries(folder: string, log: ScanContext['log']): Promise<Dirent[]> {
  try {
    return await readdir(folder, { withFileTypes: true })
  } catch (error) {
    if (!isMissing(error)) log('warn', `Could not list ${folder}: ${(error as Error).message}`)
    return []
  }
}

async function readSessionProject(sessionDir: string): Promise<string | null> {
  for (const metaFile of ['session.json', 'meta.json', 'state.json']) {
    try {
      const parsed = asObject(JSON.parse(await readFile(path.join(sessionDir, metaFile), 'utf8')))
      const dir = nonEmpty(parsed?.cwd) ?? nonEmpty(parsed?.workDir) ?? nonEmpty(parsed?.workspace)
      if (dir) return dir
    } catch {
      // Optional metadata file.
    }
  }
  return null
}

async function listLogs(root: string, log: ScanContext['log']): Promise<CandidateFile[] | null> {
  let workspaces: Dirent[]
  try {
    workspaces = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }

  const out: CandidateFile[] = []
  await Promise.all(
    workspaces.filter(mayBeFolder).map(async (workspace) => {
      const wsDir = path.join(root, workspace.name)
      for (const session of await listEntries(wsDir, log)) {
        if (!mayBeFolder(session)) continue
        const sessDir = path.join(wsDir, session.name)
        const project = await readSessionProject(sessDir)
        const agentsDir = path.join(sessDir, 'agents')
        const agents = await listEntries(agentsDir, log)
        let foundInAgents = false
        for (const agent of agents) {
          if (!mayBeFolder(agent)) continue
          const wire = path.join(agentsDir, agent.name, 'wire.jsonl')
          try {
            if ((await stat(wire)).isFile()) {
              foundInAgents = true
              out.push({ file: wire, sessionId: session.name, agentName: agent.name, project })
            }
          } catch {
            // Skip missing wire files.
          }
        }
        if (!foundInAgents) {
          const directWire = path.join(sessDir, 'wire.jsonl')
          try {
            if ((await stat(directWire)).isFile()) {
              out.push({ file: directWire, sessionId: session.name, agentName: 'main', project })
            }
          } catch {
            // Skip missing wire files.
          }
        }
      }
    }),
  )
  return out
}

function usageSignature(usage: JsonRecord): string {
  const input = count(usage.inputOther ?? usage.input_other ?? usage.input)
  const output = count(usage.output)
  const cacheRead = count(usage.inputCacheRead ?? usage.input_cache_read)
  const cacheWrite = count(usage.inputCacheCreation ?? usage.input_cache_creation)
  return `${input}:${output}:${cacheRead}:${cacheWrite}`
}

function usableModel(raw: unknown): string | null {
  const value = nonEmpty(raw)
  if (!value) return null
  const lower = value.toLowerCase()
  if (lower === 'agent-loop' || lower === 'unknown') return null
  return value
}

async function readLog(
  item: PendingFile,
  signal: AbortSignal,
  agentId: AgentId,
): Promise<{ rows: UsageRow[]; cursor: FileCursor }> {
  const log = await openLog(item.file)
  let start = await resumeOffset(log.source, item.cursor)
  let state = start > 0 ? restoreState(item.cursor?.state ?? null) : null
  if (!state) {
    start = 0
    state = { v: STATE_VERSION, lastModel: null, project: item.project }
  } else if (!state.project && item.project) {
    state.project = item.project
  }

  const fallbackAt = Number(log.mtimeNs / 1_000_000n)
  const rows: UsageRow[] = []
  const usageModels = new Map<string, (string | null)[]>()
  const isMain = item.agentName === 'main'

  const offset = await eachLine(
    log.source,
    start,
    (text) => {
      let record: JsonRecord | null
      try {
        record = asObject(JSON.parse(text))
      } catch {
        return
      }
      if (!record) return

      const recAgentId = nonEmpty(record.agentId)
      if (recAgentId && recAgentId !== item.agentName) return

      const cwd = nonEmpty(record.cwd)
      if (cwd && !state.project) state.project = cwd

      const type = record.type
      const event = asObject(record.event)

      if (
        type === 'agent.switched' ||
        type === 'agent.turn.started' ||
        (type === 'context.append_loop_event' && event?.type === 'step.begin')
      ) {
        usageModels.clear()
        return
      }

      if (type === 'usage.record') {
        const usageObj = asObject(record.usage)
        const model = usableModel(record.model)
        if (model) state.lastModel = model
        if (usageObj) {
          const sig = usageSignature(usageObj)
          const queue = usageModels.get(sig) ?? []
          queue.push(model)
          usageModels.set(sig, queue)
        }
        return
      }

      const legacyMain =
        isMain && (type === 'agent.message.appended' || type === 'human.agent.message.appended')

      let usageObj: JsonRecord | null
      let messageId: string | null
      let provider = isMain ? 'agent-loop' : 'subagent'
      let rawModel: string | null

      if (legacyMain) {
        const outerMsg = asObject(record.message)
        const innerMsg = asObject(outerMsg?.message)
        if (innerMsg?.role !== 'assistant') return
        const meta = asObject(outerMsg?.meta)
        usageObj = asObject(meta?.usage)
        if (!usageObj) return
        messageId = nonEmpty(meta?.messageId)
        const metaModel = asObject(meta?.model)
        provider = nonEmpty(metaModel?.provider) ?? provider
        rawModel = usableModel(metaModel?.model) ?? state.lastModel
      } else if (type === 'context.append_loop_event' && event?.type === 'step.end') {
        const stepModels = new Map(usageModels)
        usageModels.clear()
        usageObj = asObject(event.usage)
        if (!usageObj) return
        const sig = usageSignature(usageObj)
        const matchedModel = stepModels.get(sig)?.shift() ?? null
        rawModel = matchedModel ?? usableModel(event.model) ?? state.lastModel
        messageId = nonEmpty(event.messageId)
      } else {
        return
      }

      const input = count(usageObj.inputOther ?? usageObj.input_other ?? usageObj.input)
      const output = count(usageObj.output)
      const cacheRead = count(usageObj.inputCacheRead ?? usageObj.input_cache_read)
      const cacheWrite = count(usageObj.inputCacheCreation ?? usageObj.input_cache_creation)
      if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return

      const identity = messageId ?? createHash('sha256').update(text).digest('hex').slice(0, 24)
      const at = parseTime(record.time ?? record.timestamp, fallbackAt)

      rows.push({
        key: `kimi:${provider}:${identity}`,
        source: 'log',
        agentId,
        sessionId: item.sessionId,
        project: state.project,
        model: normalizeModel(rawModel),
        at,
        input,
        output,
        reasoning: null,
        cacheRead,
        cacheWrite,
        cacheWrite1h: 0,
        turn: 0,
      })
    },
    { signal },
  )

  return {
    rows,
    cursor: {
      id: item.file,
      agentId,
      size: log.size,
      mtimeNs: log.mtimeNs,
      offset,
      tail: await tailHash(log.source, offset),
      state: JSON.stringify(state),
    },
  }
}

export function createKimiReader(agentId: AgentId = AGENT_ID): LogReader {
  const failed = new FailedReads()
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      return kimiRoots(env, home, platform, extraPaths)
    },

    forAgent: (id) => createKimiReader(id),

    async scan(context) {
      const roots = kimiRoots(context.env, context.home, context.platform, context.extraPaths)
      let foundAny = false
      const seenFiles = new Set<string>()
      const candidates: CandidateFile[] = []
      const keyOf = (file: string): string =>
        context.platform === 'win32' ? file.toLowerCase() : file

      for (const root of roots) {
        const listed = await listLogs(root, context.log)
        if (!listed) continue
        foundAny = true
        for (const item of listed) {
          const real = await realpath(item.file).catch(() => path.resolve(item.file))
          const key = keyOf(real)
          if (seenFiles.has(key)) continue
          seenFiles.add(key)
          candidates.push(item)
        }
      }
      if (!foundAny) return false

      const pending: PendingFile[] = []
      await Promise.all(
        candidates.map(async (item) => {
          let info
          try {
            info = await stat(item.file, { bigint: true })
          } catch (error) {
            if (!isMissing(error)) {
              context.log('warn', `Could not check ${item.file}: ${(error as Error).message}`)
            }
            return
          }
          if (!info.isFile()) return
          const size = Number(info.size)
          const rawCursor = context.cursor(item.file)
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          if (unchanged(cursor, size, info.mtimeNs)) return
          if (failed.waits(item.file, info)) return
          const bytes = cursor && cursor.offset <= size ? size - cursor.offset : size
          pending.push({ ...item, cursor, bytes })
        }),
      )

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.bytes, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        try {
          const read = await readLog(item, context.signal, agentId)
          context.commit(read.rows, read.cursor)
        } catch (error) {
          if (context.signal.aborted) throw error
          await failed.add(item.file, error)
          context.log('warn', `Could not read ${item.file}: ${(error as Error).message}`)
        }
        context.done(item.bytes)
      }

      return true
    },
  }
}

export const kimiReader: LogReader = createKimiReader()
