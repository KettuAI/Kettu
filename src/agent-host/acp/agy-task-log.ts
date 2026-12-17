// Antigravity (agy) 后台命令本地日志的安全解析、transcript 兜底定位与按字节分段读取。
//
// agy 对转入后台执行的 `run_command` 会秒级实时落盘到：
//   `~/.gemini/<appDataDir>/brain/<sessionId>/.system_generated/tasks/task-<N>.log`
// 优先采用 ACP 工具事件携带的路径或 taskId，缺失时轻量扫描同会话 `transcript.jsonl` 尾部兜底定位。

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TaskLogResult } from '@shared/agent-host'
import { scanBackwards } from '../prompt-cache'
import { agyTranscriptFile } from './agy-metrics'
import { DEFAULT_AGY_APP_DATA_DIR, isSafeAgyAppDataDir } from './agy-store'

/** 单次分页读取完整日志的默认字节窗口（64 KiB）。 */
export const DEFAULT_TASK_LOG_BYTES = 64 * 1024

/** 单次分页读取完整日志允许的最大字节窗口（512 KiB）。 */
export const MAX_TASK_LOG_BYTES = 512 * 1024

/** 看板内联预览读取尾部输出的字节窗口（8 KiB）。 */
export const AGY_TASK_OUTPUT_BYTES = 8 * 1024

/** Max byte window scanned backwards in `transcript.jsonl` when resolving task logs or exits. */
const TRANSCRIPT_SEARCH_MAX_BYTES = 16 * 1024 * 1024

/** Fast byte-level pre-filter before decoding and parsing JSONL lines. */
const TASK_DESC_NEEDLE = Buffer.from('Task Description:', 'utf8')

/** 仅允许合法的会话 ID，防止路径穿越。 */
const SESSION_ID = /^[A-Za-z0-9._-]+$/

/** 仅允许 agy 后台任务的标准日志文件名（如 `task-88.log`）。 */
const SAFE_TASK_LOG_NAME = /^task-[A-Za-z0-9_-]+\.log$/

/** 从 agy 工具文本或 transcript 记录中提取 `file://` 日志路径。 */
const LOG_URL_IN_TEXT = /(?:Task logs are available at|Log):\s*(file:\/\/[^\s"'`<>]+)/i

/** 从 transcript 记录文本中提取 `Task Description:` 行。 */
const TASK_DESC_IN_TEXT = /^Task Description:\s*(.+)$/m

/** 从 transcript 记录文本中提取 `task id:`。 */
const TASK_ID_IN_TEXT = /task id:\s*([^\s"'`]+)/i

/** Matches terminal background task notification headers emitted by agy. */
const TASK_TERMINAL_HEADER_RE =
  /Task id\s+"([^"]+)"\s+(finished with result|was cancel+ed with result|was killed(?:\s+with result)?|was stopped(?:\s+with result)?|was terminated(?:\s+with result)?|failed with (?:result|error)):/gi

/** Boundary separating batched `[Message]` entries inside a single `<SYSTEM_MESSAGE>` record. */
const MESSAGE_BOUNDARY_RE = /\n(?:\[Message\]\s|<\/SYSTEM_MESSAGE>)/

/** Extracts exit code or signal termination summary lines from agy task completion results. */
const TASK_EXIT_LINE =
  /^(Command exited with code (-?\d+)\.|Command was terminated by signal or canceled\.)$/m

/** transcript 匹配允许的时间窗（命令启动前 5 分钟至启动后 30 分钟）。 */
const MATCH_BEFORE_MS = 5 * 60 * 1000
const MATCH_AFTER_MS = 30 * 60 * 1000

export interface TaskLogReadOptions {
  maxBytes?: number
  beforeOffset?: number
}

/** 返回指定 agy 会话的 `.system_generated/tasks` 目录路径；会话 ID 非法时返回 null。 */
export function agyTasksDir(
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string | null {
  if (!SESSION_ID.test(sessionId)) return null
  const dir = isSafeAgyAppDataDir(appDataDir) ? appDataDir : DEFAULT_AGY_APP_DATA_DIR
  return path.join(home, '.gemini', dir, 'brain', sessionId, '.system_generated', 'tasks')
}

/** 将 `file://` URL 安全转为本地绝对路径；解析失败返回 null。 */
function fileUrlToLocalPath(rawUrl: string): string | null {
  try {
    return fileURLToPath(rawUrl)
  } catch {
    return null
  }
}

/** 从 agy ACP 工具输出或 transcript 文本中提取任务日志本地路径。 */
export function extractAgyTaskLogPath(text: string): string | null {
  const match = LOG_URL_IN_TEXT.exec(text)
  if (!match?.[1]) return null
  return fileUrlToLocalPath(match[1].trim())
}

/** 校验候选日志路径必须严格位于当前会话的 `.system_generated/tasks/task-*.log` 内。 */
export function resolveSafeAgyTaskLogFile(
  candidatePath: string | null | undefined,
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string | null {
  if (!candidatePath) return null
  const dir = agyTasksDir(sessionId, home, appDataDir)
  if (!dir) return null
  const resolvedDir = path.resolve(dir)
  const resolvedCandidate = path.resolve(candidatePath)
  const relative = path.relative(resolvedDir, resolvedCandidate)
  if (
    relative === '' ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep) ||
    !SAFE_TASK_LOG_NAME.test(relative)
  ) {
    return null
  }
  return resolvedCandidate
}

/** 根据 agy 后台任务 ID（如 `<convId>/task-88` 或 `task-88`）推导安全日志文件路径。 */
export function agyTaskLogFileFromTaskId(
  taskId: string | null | undefined,
  sessionId: string,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): string | null {
  if (!taskId) return null
  const trimmed = taskId.trim()
  const slash = trimmed.lastIndexOf('/')
  const shortId = slash >= 0 ? trimmed.slice(slash + 1) : trimmed
  if (!shortId) return null
  const dir = agyTasksDir(sessionId, home, appDataDir)
  if (!dir) return null
  const candidate = path.join(dir, `${shortId}.log`)
  return resolveSafeAgyTaskLogFile(candidate, sessionId, home, appDataDir)
}

/** 归一化命令行文本空白，便于与 transcript 中的 `Task Description` 匹配。 */
function normalizeCommand(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 将用户主目录前缀折叠为 `~`，便于在界面状态栏展示日志文件路径。 */
export function formatDisplayLogPath(filePath: string, home = os.homedir()): string {
  const normalizedHome = path.resolve(home)
  const resolved = path.resolve(filePath)
  if (resolved === normalizedHome) return '~'
  if (resolved.startsWith(normalizedHome + path.sep)) {
    return `~${resolved.slice(normalizedHome.length)}`
  }
  return resolved
}

/**
 * 当 ACP 尚未推送 `taskId` 或日志路径时，从同会话 `transcript.jsonl` 尾部兜底匹配对应命令的日志文件。
 */
export async function findAgyTaskLogFromTranscript(
  sessionId: string,
  command: string,
  startedAt: number,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): Promise<string | null> {
  const transcriptPath = agyTranscriptFile(sessionId, home, appDataDir)
  if (!transcriptPath) return null
  const normalizedCmd = normalizeCommand(command)
  if (!normalizedCmd) return null

  let fallbackCandidate: string | null = null
  try {
    await scanBackwards(
      transcriptPath,
      (lineBuf) => {
        if (!lineBuf.includes(TASK_DESC_NEEDLE)) return false
        const trimmed = lineBuf.toString('utf8').trim()
        if (!trimmed.startsWith('{')) return false
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          return false
        }
        const content = typeof parsed.content === 'string' ? parsed.content : ''
        if (!content) return false

        const extractedPath = extractAgyTaskLogPath(content)
        const extractedTaskId = TASK_ID_IN_TEXT.exec(content)?.[1]?.trim() ?? null
        const safeFile =
          resolveSafeAgyTaskLogFile(extractedPath, sessionId, home, appDataDir) ??
          agyTaskLogFileFromTaskId(extractedTaskId, sessionId, home, appDataDir)
        if (!safeFile) return false

        const descRaw = TASK_DESC_IN_TEXT.exec(content)?.[1]
        if (!descRaw) return false
        const desc = normalizeCommand(descRaw)
        const cmdMatched =
          desc === normalizedCmd || normalizedCmd.startsWith(desc) || desc.startsWith(normalizedCmd)
        if (!cmdMatched) return false

        const createdAtRaw =
          typeof parsed.created_at === 'string' ? Date.parse(parsed.created_at) : NaN
        if (Number.isFinite(createdAtRaw)) {
          const delta = createdAtRaw - startedAt
          if (delta >= -MATCH_BEFORE_MS && delta <= MATCH_AFTER_MS) {
            fallbackCandidate = safeFile
            return true
          }
          return false
        }
        fallbackCandidate ??= safeFile
        return false
      },
      { limit: TRANSCRIPT_SEARCH_MAX_BYTES },
    )
  } catch {
    return null
  }

  return fallbackCandidate
}

export interface AgyTaskTranscriptCompletion {
  status: 'completed' | 'failed' | 'stopped'
  summary: string | null
}

export interface AgyTaskCompletionMatch extends AgyTaskTranscriptCompletion {
  taskId: string
}

/** Extracts the short task id (e.g. `task-88`) from a full task id or task log path. */
export function extractShortTaskId(
  taskId: string | null | undefined,
  logPath: string | null | undefined,
): string | null {
  if (taskId) {
    const trimmed = taskId.trim()
    if (trimmed) {
      const slash = trimmed.lastIndexOf('/')
      return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
    }
  }
  if (logPath) {
    const base = path.basename(logPath)
    if (SAFE_TASK_LOG_NAME.test(base)) return base.slice(0, -'.log'.length)
  }
  return null
}

function firstSummaryLine(segment: string): string | null {
  for (const raw of segment.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    if (/^(?:Duration|Log|Task logs are available at):/i.test(line)) continue
    return line.length > 160 ? `${line.slice(0, 159)}...` : line
  }
  return null
}

/**
 * Parses all terminal agy background-task completion, cancellation, or failure notifications
 * embedded in a system message or transcript entry. Still-running timeout pings never match.
 */
export function parseAgyTaskCompletions(text: string): AgyTaskCompletionMatch[] {
  if (!text || !/Task id\s+"/i.test(text)) return []
  const normalized = text.replace(/\r\n?/g, '\n')
  const headers: { taskId: string; verb: string; start: number; bodyStart: number }[] = []
  TASK_TERMINAL_HEADER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TASK_TERMINAL_HEADER_RE.exec(normalized)) !== null) {
    const taskId = match[1]?.trim()
    const verb = match[2]?.toLowerCase() ?? ''
    if (!taskId) continue
    headers.push({
      taskId,
      verb,
      start: match.index,
      bodyStart: match.index + match[0].length,
    })
  }
  if (headers.length === 0) return []

  const results: AgyTaskCompletionMatch[] = []
  for (let i = 0; i < headers.length; i++) {
    const current = headers[i]!
    const nextStart = headers[i + 1]?.start ?? normalized.length
    let segment = normalized.slice(current.bodyStart, nextStart)
    const boundary = MESSAGE_BOUNDARY_RE.exec(segment)
    if (boundary) segment = segment.slice(0, boundary.index)

    const exitMatch = TASK_EXIT_LINE.exec(segment)
    if (
      current.verb.startsWith('was cancel') ||
      current.verb.startsWith('was killed') ||
      current.verb.startsWith('was stopped') ||
      current.verb.startsWith('was terminated')
    ) {
      results.push({
        taskId: current.taskId,
        status: 'stopped',
        summary: exitMatch?.[1] ?? firstSummaryLine(segment),
      })
      continue
    }
    if (current.verb.startsWith('failed')) {
      results.push({
        taskId: current.taskId,
        status: 'failed',
        summary: exitMatch?.[1] ?? firstSummaryLine(segment),
      })
      continue
    }
    if (!exitMatch) {
      results.push({ taskId: current.taskId, status: 'completed', summary: null })
      continue
    }
    const summary = exitMatch[1]!
    if (exitMatch[2] === undefined) {
      results.push({ taskId: current.taskId, status: 'stopped', summary })
      continue
    }
    const code = Number(exitMatch[2])
    results.push({
      taskId: current.taskId,
      status: code === 0 ? 'completed' : 'failed',
      summary,
    })
  }
  return results
}

/**
 * Scans `transcript.jsonl` backwards to confirm whether a background task already finished,
 * failed, or was canceled. Only matches explicit terminal records for the exact task id.
 */
export async function findAgyTaskCompletionFromTranscript(
  sessionId: string,
  taskId: string | null | undefined,
  logPath: string | null | undefined,
  home = os.homedir(),
  appDataDir = DEFAULT_AGY_APP_DATA_DIR,
): Promise<AgyTaskTranscriptCompletion | null> {
  const shortId = extractShortTaskId(taskId, logPath)
  if (!shortId) return null
  const transcriptPath = agyTranscriptFile(sessionId, home, appDataDir)
  if (!transcriptPath) return null

  const normalizedFullId = taskId?.trim() || null
  const shortIdNeedle = Buffer.from(shortId, 'utf8')
  let found: AgyTaskTranscriptCompletion | null = null
  try {
    await scanBackwards(
      transcriptPath,
      (lineBuf) => {
        if (!lineBuf.includes(shortIdNeedle)) return false
        const trimmed = lineBuf.toString('utf8').trim()
        if (!trimmed.startsWith('{')) return false
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          return false
        }
        const content = typeof parsed.content === 'string' ? parsed.content : ''
        if (!content) return false
        const completions = parseAgyTaskCompletions(content)
        for (let i = completions.length - 1; i >= 0; i--) {
          const item = completions[i]!
          const itemShort = extractShortTaskId(item.taskId, null)
          const idMatches =
            (normalizedFullId !== null && item.taskId === normalizedFullId) || itemShort === shortId
          if (!idMatches) continue
          found = { status: item.status, summary: item.summary }
          return true
        }
        return false
      },
      { limit: TRANSCRIPT_SEARCH_MAX_BYTES },
    )
  } catch {
    return null
  }
  return found
}

/** 限制单次请求的字节窗口在合法安全区间内。 */
export function clampTaskLogBytes(maxBytes?: number): number {
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return DEFAULT_TASK_LOG_BYTES
  }
  return Math.min(MAX_TASK_LOG_BYTES, Math.max(1024, Math.floor(maxBytes)))
}

/** 将一段 Buffer 按 UTF-8 与行首边界对齐后解码，同时返回精确的修正起始字节偏移。 */
function decodeAlignedBuffer(
  buffer: Buffer,
  rawStart: number,
): { text: string; startOffset: number } {
  let trimBytes = 0
  if (rawStart > 0) {
    // 1. 跳过可能落在多字节 UTF-8 字符中间的 continuation bytes (10xxxxxx)。
    while (trimBytes < buffer.length && (buffer[trimBytes]! & 0xc0) === 0x80) {
      trimBytes++
    }
    // 2. 若切片内存在换行，则对齐到下一行起点，避免顶部展示半截残行。
    const nl = buffer.indexOf(0x0a, trimBytes)
    if (nl >= 0 && nl + 1 < buffer.length) {
      trimBytes = nl + 1
    }
  }
  const sliced = trimBytes > 0 ? buffer.subarray(trimBytes) : buffer
  const text = sliced.toString('utf8').replace(/\r\n?/g, '\n')
  return {
    text,
    startOffset: rawStart + trimBytes,
  }
}

/** 按字节偏移安全读取本地日志文件片段；文件尚未生成时返回空片段而非抛错。 */
export async function readFileLogSlice(
  filePath: string,
  options: TaskLogReadOptions = {},
  home = os.homedir(),
): Promise<TaskLogResult> {
  const maxBytes = clampTaskLogBytes(options.maxBytes)
  const displayPath = formatDisplayLogPath(filePath, home)
  let handle: fs.FileHandle
  try {
    handle = await fs.open(filePath, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        output: '',
        startOffset: 0,
        endOffset: 0,
        totalBytes: 0,
        hasEarlier: false,
        logPath: null,
      }
    }
    throw error
  }

  try {
    const stat = await handle.stat()
    const totalBytes = Math.max(0, stat.size)
    if (totalBytes === 0) {
      return {
        output: '',
        startOffset: 0,
        endOffset: 0,
        totalBytes: 0,
        hasEarlier: false,
        logPath: displayPath,
      }
    }

    const endOffset =
      options.beforeOffset !== undefined
        ? Math.max(0, Math.min(totalBytes, Math.floor(options.beforeOffset)))
        : totalBytes
    const rawStart = Math.max(0, endOffset - maxBytes)
    const length = endOffset - rawStart
    if (length <= 0) {
      return {
        output: '',
        startOffset: rawStart,
        endOffset,
        totalBytes,
        hasEarlier: rawStart > 0,
        logPath: displayPath,
      }
    }

    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, rawStart)
    const actual = bytesRead < length ? buffer.subarray(0, bytesRead) : buffer
    const { text, startOffset } = decodeAlignedBuffer(actual, rawStart)
    return {
      output: text,
      startOffset,
      endOffset: rawStart + bytesRead,
      totalBytes,
      hasEarlier: startOffset > 0,
      logPath: displayPath,
    }
  } finally {
    await handle.close()
  }
}

/** 对内存中的日志文本执行与文件一致的字节窗口切片（供 ACP v2 终端缓冲与降级回退复用）。 */
export function sliceTextAsTaskLog(
  fullText: string,
  options: TaskLogReadOptions = {},
  extra: { truncatedPrefix?: boolean; logPath?: string | null } = {},
): TaskLogResult {
  const normalized = fullText.replace(/\r\n?/g, '\n')
  const fullBuf = Buffer.from(normalized, 'utf8')
  const totalBytes = fullBuf.length
  const maxBytes = clampTaskLogBytes(options.maxBytes)
  const endOffset =
    options.beforeOffset !== undefined
      ? Math.max(0, Math.min(totalBytes, Math.floor(options.beforeOffset)))
      : totalBytes
  const rawStart = Math.max(0, endOffset - maxBytes)
  const chunk = fullBuf.subarray(rawStart, endOffset)
  const { text, startOffset } = decodeAlignedBuffer(chunk, rawStart)
  return {
    output: text,
    startOffset,
    endOffset,
    totalBytes,
    hasEarlier: startOffset > 0 || extra.truncatedPrefix === true,
    ...(extra.logPath !== undefined ? { logPath: extra.logPath } : {}),
  }
}
