// Grok CLI 本地用量日志读取器：
// 扫描 `~/.grok/agent-host/sessions/*/usage.json`（及兼容的 `~/.grok/sessions/*/usage.json`），
// 结合同目录 `meta.json` 中的 `workspacePaths` 关联项目路径。
// 文件为整份重写，使用稳定幂等主键 `grok:<sessionId>:<turn>:<model>`，
// 口径为 `input = max(0, inputTokens - cachedReadTokens)`、`cacheRead = cachedReadTokens`、
// `cacheWrite = cacheCreationTokens`、`output = outputTokens`（reasoning 已含在 output 内不重复叠加）。

import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { unchanged } from '../lines'
import {
  normalizeModel,
  type FileCursor,
  type LogReader,
  type ScanContext,
  type UsageRow,
} from '../model'

const AGENT_ID = 'grok'
const STATE_VERSION = 1
/** 单个 `usage.json` / `meta.json` 的读取上限（32 MiB），防止异常大文件阻塞扫描。 */
const MAX_JSON_BYTES = 32 * 1024 * 1024

interface GrokCursorState {
  v: typeof STATE_VERSION
  metaMtimeNs: string
}

interface PendingSessionFile {
  usageFile: string
  metaFile: string
  sessionDirName: string
  size: number
  mtimeNs: bigint
  metaMtimeNs: bigint
}

interface GrokSessionMeta {
  project: string | null
  sessionId: string | null
  at: number | null
}

type JsonRecord = Record<string, unknown>

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function asObject(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function nonNegInt(value: unknown): number {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) return 0
  return Math.trunc(parsed)
}

function hasAnyTokenKey(record: JsonRecord): boolean {
  return (
    'inputTokens' in record ||
    'input_tokens' in record ||
    'promptTokens' in record ||
    'prompt_tokens' in record ||
    'outputTokens' in record ||
    'output_tokens' in record ||
    'completionTokens' in record ||
    'completion_tokens' in record ||
    'cachedReadTokens' in record ||
    'cached_read_tokens' in record ||
    'cacheReadTokens' in record ||
    'cache_read_tokens' in record ||
    'cacheReadInputTokens' in record ||
    'cache_read_input_tokens' in record ||
    'cachedInputTokens' in record ||
    'cached_input_tokens' in record ||
    'cacheCreationTokens' in record ||
    'cache_creation_tokens' in record ||
    'cacheWriteTokens' in record ||
    'cache_write_tokens' in record ||
    'cacheCreationInputTokens' in record ||
    'cache_creation_input_tokens' in record
  )
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (Number.isFinite(numeric) && numeric > 0) {
        return numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric)
      }
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function decodeWorkspacePath(raw: string, platform: Platform): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!/^file:\/\//i.test(trimmed)) return trimmed
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'file:') return null
    let pathname = decodeURIComponent(parsed.pathname)
    if (platform === 'win32') {
      if (parsed.host && parsed.host !== 'localhost') {
        return `\\\\${parsed.host}${pathname.replace(/\//g, '\\')}`
      }
      if (/^\/[a-zA-Z]:/.test(pathname)) pathname = pathname.slice(1)
      return pathname.replace(/\//g, '\\')
    }
    return pathname || null
  } catch {
    return null
  }
}

/** 解析 Grok 配置根目录（优先 `GROK_HOME`，否则 `~/.grok`）。 */
export function grokHomeDir(env: ScanContext['env'], home: string, platform: Platform): string {
  const p = pathModule(platform)
  const moved = nonEmpty(env.GROK_HOME)
  return moved ? p.resolve(home, moved) : p.join(home, '.grok')
}

/** 返回 Grok 会话用量扫描根目录列表（主路径 `agent-host/sessions` + 兼容的 TUI `sessions`）。 */
export function grokSessionRoots(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  extraPaths?: readonly string[],
): string[] {
  const p = pathModule(platform)
  const base = grokHomeDir(env, home, platform)
  const roots = [p.join(base, 'agent-host', 'sessions'), p.join(base, 'sessions')]
  for (const extra of extraPaths ?? []) {
    const trimmed = extra.trim()
    if (!trimmed) continue
    const resolved = p.resolve(home, trimmed)
    if (p.basename(resolved) === 'sessions') {
      roots.push(resolved)
    } else {
      roots.push(p.join(resolved, 'agent-host', 'sessions'), p.join(resolved, 'sessions'), resolved)
    }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const root of roots) {
    const key = platform === 'win32' ? root.toLowerCase() : root
    if (seen.has(key)) continue
    seen.add(key)
    out.push(root)
  }
  return out
}

function restoreState(raw: string | null | undefined): GrokCursorState | null {
  if (!raw) return null
  try {
    const parsed = asObject(JSON.parse(raw))
    if (!parsed || parsed.v !== STATE_VERSION || typeof parsed.metaMtimeNs !== 'string') {
      return null
    }
    return { v: STATE_VERSION, metaMtimeNs: parsed.metaMtimeNs }
  } catch {
    return null
  }
}

/** 解析会话目录同级 `meta.json`，提取首个工作区路径、会话 ID 与备用时间戳。 */
export function parseGrokSessionMeta(value: unknown, platform: Platform): GrokSessionMeta {
  const obj = asObject(value)
  if (!obj) return { project: null, sessionId: null, at: null }

  let project: string | null = null
  const workspaceList = obj.workspacePaths ?? obj.workspace_paths ?? obj.workspaces
  if (Array.isArray(workspaceList)) {
    for (const item of workspaceList) {
      if (typeof item === 'string') {
        const decoded = decodeWorkspacePath(item, platform)
        if (decoded) {
          project = decoded
          break
        }
      } else {
        const rec = asObject(item)
        const candidate = nonEmpty(rec?.path ?? rec?.uri ?? rec?.root)
        if (candidate) {
          const decoded = decodeWorkspacePath(candidate, platform)
          if (decoded) {
            project = decoded
            break
          }
        }
      }
    }
  }
  if (!project) {
    const single = nonEmpty(
      obj.workspacePath ??
        obj.workspace_path ??
        obj.workingDirectory ??
        obj.working_directory ??
        obj.cwd ??
        obj.project,
    )
    if (single) project = decodeWorkspacePath(single, platform)
  }

  const sessionId = nonEmpty(obj.sessionId ?? obj.session_id ?? obj.id)
  const at = parseTimestamp(
    obj.updatedAt ??
      obj.updated_at ??
      obj.lastUpdatedAt ??
      obj.last_updated_at ??
      obj.createdAt ??
      obj.created_at ??
      obj.timestamp,
  )

  return { project, sessionId, at }
}

interface ExtractedModelUsage {
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function extractTokenRow(record: JsonRecord, modelRaw: string | null): ExtractedModelUsage | null {
  const cacheRead = nonNegInt(
    record.cachedReadTokens ??
      record.cached_read_tokens ??
      record.cacheReadTokens ??
      record.cache_read_tokens ??
      record.cacheReadInputTokens ??
      record.cache_read_input_tokens ??
      record.cachedInputTokens ??
      record.cached_input_tokens,
  )
  const cacheWrite = nonNegInt(
    record.cacheCreationTokens ??
      record.cache_creation_tokens ??
      record.cacheWriteTokens ??
      record.cache_write_tokens ??
      record.cacheCreationInputTokens ??
      record.cache_creation_input_tokens,
  )
  const rawInput = nonNegInt(
    record.inputTokens ?? record.input_tokens ?? record.promptTokens ?? record.prompt_tokens,
  )
  const input = Math.max(0, rawInput - cacheRead)
  // `reasoningTokens` 已包含在 `outputTokens` 中，严禁再次叠加，也绝不写入 `reasoning` 字段。
  const output = nonNegInt(
    record.outputTokens ??
      record.output_tokens ??
      record.completionTokens ??
      record.completion_tokens,
  )
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null
  return {
    model: modelRaw ? normalizeModel(modelRaw) : '',
    input,
    output,
    cacheRead,
    cacheWrite,
  }
}

function extractModelUsages(source: unknown, fallbackModel: string | null): ExtractedModelUsage[] {
  if (!source) return []
  if (Array.isArray(source)) {
    const rows: ExtractedModelUsage[] = []
    for (const item of source) {
      const rec = asObject(item)
      if (!rec) continue
      const inner = asObject(rec.usage) ?? rec
      const model =
        nonEmpty(rec.modelId ?? rec.model_id ?? rec.model ?? rec.modelName ?? rec.name) ??
        fallbackModel
      const parsed = extractTokenRow(inner, model)
      if (parsed) rows.push(parsed)
    }
    return rows
  }

  const obj = asObject(source)
  if (!obj) return []

  // 单模型扁平 token 对象（直接含 inputTokens / outputTokens 等字段）。
  if (hasAnyTokenKey(obj)) {
    const model =
      nonEmpty(obj.modelId ?? obj.model_id ?? obj.model ?? obj.modelName) ?? fallbackModel
    const parsed = extractTokenRow(obj, model)
    return parsed ? [parsed] : []
  }

  // 按模型 ID 索引的映射对象：`{ "grok-4.7": { inputTokens, outputTokens, ... } }`。
  const rows: ExtractedModelUsage[] = []
  for (const [modelKey, entry] of Object.entries(obj)) {
    const rec = asObject(entry)
    if (!rec) continue
    const inner = asObject(rec.usage) ?? rec
    if (!hasAnyTokenKey(inner)) continue
    const model = nonEmpty(rec.modelId ?? rec.model_id ?? rec.model ?? modelKey) ?? fallbackModel
    const parsed = extractTokenRow(inner, model)
    if (parsed) rows.push(parsed)
  }
  return rows
}

function formatTurnId(turnObj: JsonRecord, fallbackIndex: number): string {
  const candidate =
    turnObj.turn ??
    turnObj.turnNumber ??
    turnObj.turn_number ??
    turnObj.turnIndex ??
    turnObj.turn_index ??
    turnObj.index ??
    turnObj.id
  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    return String(Math.trunc(candidate))
  }
  const text = nonEmpty(candidate)
  return text ?? String(fallbackIndex)
}

/**
 * 解析 Grok 单个会话的 `usage.json`，生成幂等的 `UsageRow[]`：
 * - 优先识别按轮明细数组/映射（`turns` / `turnUsage` / `requests` / `entries` / `history` / `steps`），
 *   每轮每模型主键 `grok:<sessionId>:<turn>:<model>`；
 * - 若文件仅含顶层累计 `modelUsage` 映射，则固定 `<turn>` 为 `0`，整文件重写增长时复用同一主键
 *   由 `UsageDb` 自动按差值更新，避免累计值被重复叠加。
 */
export function parseGrokUsageFile(
  value: unknown,
  options: {
    agentId?: AgentId
    fallbackSessionId: string
    project: string | null
    fallbackAt: number
    metaSessionId?: string | null
    metaAt?: number | null
  },
): UsageRow[] {
  const root = asObject(value)
  if (!root) return []

  const sessionId =
    nonEmpty(root.sessionId ?? root.session_id) ??
    options.metaSessionId ??
    options.fallbackSessionId
  const primaryModel = nonEmpty(
    root.primaryModelId ?? root.primary_model_id ?? root.modelId ?? root.model_id ?? root.model,
  )
  const rootAt =
    parseTimestamp(
      root.updatedAt ??
        root.updated_at ??
        root.lastUpdatedAt ??
        root.last_updated_at ??
        root.timestamp ??
        root.createdAt ??
        root.created_at,
    ) ??
    options.metaAt ??
    options.fallbackAt

  const byKey = new Map<string, UsageRow>()
  const addRow = (turnId: string, at: number, item: ExtractedModelUsage): void => {
    const keyModel = item.model || 'unknown'
    const key = `grok:${sessionId}:${turnId}:${keyModel}`
    const existing = byKey.get(key)
    if (existing) {
      existing.input += item.input
      existing.output += item.output
      existing.cacheRead += item.cacheRead
      existing.cacheWrite += item.cacheWrite
      if (at > existing.at) existing.at = at
      return
    }
    byKey.set(key, {
      key,
      source: 'log',
      agentId: options.agentId ?? AGENT_ID,
      sessionId,
      project: options.project,
      model: item.model,
      at,
      input: item.input,
      output: item.output,
      reasoning: null,
      cacheRead: item.cacheRead,
      cacheWrite: item.cacheWrite,
      cacheWrite1h: 0,
      turn: 0,
    })
  }

  const rawTurns =
    root.turns ??
    root.turnUsage ??
    root.turn_usage ??
    root.usageByTurn ??
    root.usage_by_turn ??
    root.requests ??
    root.entries ??
    root.history ??
    root.steps

  if (Array.isArray(rawTurns) && rawTurns.length > 0) {
    for (let index = 0; index < rawTurns.length; index++) {
      const turnObj = asObject(rawTurns[index])
      if (!turnObj) continue
      const turnId = formatTurnId(turnObj, index + 1)
      const turnAt =
        parseTimestamp(
          turnObj.completedAt ??
            turnObj.completed_at ??
            turnObj.finishedAt ??
            turnObj.finished_at ??
            turnObj.updatedAt ??
            turnObj.updated_at ??
            turnObj.timestamp ??
            turnObj.at ??
            turnObj.createdAt ??
            turnObj.created_at,
        ) ?? rootAt
      const turnModel =
        nonEmpty(
          turnObj.modelId ??
            turnObj.model_id ??
            turnObj.model ??
            turnObj.primaryModelId ??
            turnObj.primary_model_id,
        ) ?? primaryModel
      const modelSource =
        turnObj.modelUsage ??
        turnObj.model_usage ??
        turnObj.models ??
        turnObj.usageByModel ??
        turnObj.usage_by_model ??
        turnObj.usage ??
        turnObj
      for (const item of extractModelUsages(modelSource, turnModel)) {
        addRow(turnId, turnAt, item)
      }
    }
    return [...byKey.values()]
  }

  const turnMap = asObject(rawTurns)
  if (turnMap) {
    const entries = Object.entries(turnMap)
    if (entries.length > 0) {
      for (const [turnKey, entry] of entries) {
        const turnObj = asObject(entry)
        if (!turnObj) continue
        const turnAt =
          parseTimestamp(
            turnObj.completedAt ??
              turnObj.completed_at ??
              turnObj.finishedAt ??
              turnObj.finished_at ??
              turnObj.updatedAt ??
              turnObj.updated_at ??
              turnObj.timestamp ??
              turnObj.at ??
              turnObj.createdAt ??
              turnObj.created_at,
          ) ?? rootAt
        const turnModel =
          nonEmpty(
            turnObj.modelId ??
              turnObj.model_id ??
              turnObj.model ??
              turnObj.primaryModelId ??
              turnObj.primary_model_id,
          ) ?? primaryModel
        const modelSource =
          turnObj.modelUsage ??
          turnObj.model_usage ??
          turnObj.models ??
          turnObj.usageByModel ??
          turnObj.usage_by_model ??
          turnObj.usage ??
          turnObj
        for (const item of extractModelUsages(modelSource, turnModel)) {
          addRow(turnKey, turnAt, item)
        }
      }
      if (byKey.size > 0) return [...byKey.values()]
    }
  }

  // 顶层按模型累计模式：固定 turn 为 `0`，避免随轮数推进产生新主键导致累计 token 重复叠加。
  const topSource =
    root.modelUsage ??
    root.model_usage ??
    root.models ??
    root.usageByModel ??
    root.usage_by_model ??
    root.usage ??
    root
  for (const item of extractModelUsages(topSource, primaryModel)) {
    addRow('0', rootAt, item)
  }
  return [...byKey.values()]
}

async function listSessionUsageFiles(
  roots: readonly string[],
  platform: Platform,
  log: ScanContext['log'],
): Promise<{
  found: boolean
  files: { usageFile: string; metaFile: string; sessionDirName: string }[]
}> {
  let found = false
  const visitedRoots = new Set<string>()
  const visitedDirs = new Set<string>()
  const files: { usageFile: string; metaFile: string; sessionDirName: string }[] = []
  const keyOf = (dir: string): string => (platform === 'win32' ? dir.toLowerCase() : dir)

  for (const root of roots) {
    let entries: Dirent[]
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) continue
      log('warn', `Could not list ${root}: ${(error as Error).message}`)
      found = true
      continue
    }
    found = true
    const realRoot = await realpath(root).catch(() => path.resolve(root))
    const rootKey = keyOf(realRoot)
    if (visitedRoots.has(rootKey)) continue
    visitedRoots.add(rootKey)

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const sessionDir = path.join(root, entry.name)
      const realSessionDir = await realpath(sessionDir).catch(() => path.resolve(sessionDir))
      const dirKey = keyOf(realSessionDir)
      if (visitedDirs.has(dirKey)) continue
      visitedDirs.add(dirKey)
      files.push({
        usageFile: path.join(sessionDir, 'usage.json'),
        metaFile: path.join(sessionDir, 'meta.json'),
        sessionDirName: entry.name,
      })
    }
  }

  return { found, files }
}

async function readJsonFile(file: string, log: ScanContext['log']): Promise<unknown | null> {
  let text: string
  try {
    const info = await stat(file)
    if (!info.isFile()) return null
    if (info.size > MAX_JSON_BYTES) {
      log('warn', `Skipping oversized Grok file ${file} (${info.size} bytes)`)
      return null
    }
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (!isMissing(error)) {
      log('warn', `Could not read ${file}: ${(error as Error).message}`)
    }
    return null
  }
  if (!text.trim()) return null
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    log('warn', `Invalid JSON in ${file}: ${(error as Error).message}`)
    return null
  }
}

export function createGrokReader(agentId: AgentId = AGENT_ID): LogReader {
  return {
    agentId,

    locations(env, home, platform = process.platform, extraPaths) {
      const p = pathModule(platform)
      const roots = [grokSessionRoots(env, home, platform)[0]!]
      for (const extra of extraPaths ?? []) {
        const trimmed = extra.trim()
        if (!trimmed) continue
        const resolved = p.resolve(home, trimmed)
        if (!roots.includes(resolved)) roots.push(resolved)
      }
      return roots
    },

    forAgent: (id) => createGrokReader(id),

    async scan(context) {
      const roots = grokSessionRoots(
        context.env,
        context.home,
        context.platform,
        context.extraPaths,
      )
      const listed = await listSessionUsageFiles(roots, context.platform, context.log)
      if (!listed.found) return false

      const pending: PendingSessionFile[] = []
      await Promise.all(
        listed.files.map(async (entry) => {
          let usageStat
          try {
            usageStat = await stat(entry.usageFile, { bigint: true })
          } catch (error) {
            if (!isMissing(error)) {
              context.log('warn', `Could not check ${entry.usageFile}: ${(error as Error).message}`)
            }
            return
          }
          if (!usageStat.isFile()) return

          let metaMtimeNs = 0n
          try {
            const metaStat = await stat(entry.metaFile, { bigint: true })
            if (metaStat.isFile()) metaMtimeNs = metaStat.mtimeNs
          } catch (error) {
            if (!isMissing(error)) {
              context.log('warn', `Could not check ${entry.metaFile}: ${(error as Error).message}`)
            }
          }

          const size = Number(usageStat.size)
          const rawCursor = context.cursor(entry.usageFile)
          const cursor = rawCursor && rawCursor.agentId === agentId ? rawCursor : null
          const state = restoreState(cursor?.state)
          if (
            unchanged(cursor, size, usageStat.mtimeNs) &&
            state?.metaMtimeNs === String(metaMtimeNs)
          ) {
            return
          }
          pending.push({
            usageFile: entry.usageFile,
            metaFile: entry.metaFile,
            sessionDirName: entry.sessionDirName,
            size,
            mtimeNs: usageStat.mtimeNs,
            metaMtimeNs,
          })
        }),
      )

      context.plan(
        pending.length,
        pending.reduce((sum, item) => sum + item.size, 0),
      )

      for (const item of pending) {
        context.signal.throwIfAborted()
        const usageJson = await readJsonFile(item.usageFile, context.log)
        if (usageJson !== null) {
          const metaJson =
            item.metaMtimeNs > 0n ? await readJsonFile(item.metaFile, context.log) : null
          const meta = parseGrokSessionMeta(metaJson, context.platform)
          const rows = parseGrokUsageFile(usageJson, {
            agentId,
            fallbackSessionId: item.sessionDirName,
            project: meta.project,
            fallbackAt: Number(item.mtimeNs / 1_000_000n),
            metaSessionId: meta.sessionId,
            metaAt: meta.at,
          })
          const cursor: FileCursor = {
            id: item.usageFile,
            agentId,
            size: item.size,
            mtimeNs: item.mtimeNs,
            offset: item.size,
            tail: null,
            state: JSON.stringify({
              v: STATE_VERSION,
              metaMtimeNs: String(item.metaMtimeNs),
            } satisfies GrokCursorState),
          }
          context.commit(rows, cursor)
        }
        context.done(item.size)
      }

      return true
    },
  }
}

export const grokReader: LogReader = createGrokReader()
