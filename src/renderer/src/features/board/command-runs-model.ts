// 聚合当前会话的全部命令运行记录（合并 Board 后台/监控/守护/定时任务与主对话流内所有 shell 命令调用），
// 并提供日志分级（正常/警告/错误）与体积格式化工具，供居中完整运行记录弹窗与 Board 卡片共用。

import type { HarnessId } from '@shared/agents'
import {
  backgroundTaskOutputReadable,
  backgroundTaskStopCapability,
  hasToolDigest,
  type BackgroundTaskSchedule,
  type BackgroundTaskStopCapability,
  type BackgroundTaskView,
  type ThreadState,
  type ToolEntry,
} from '@shared/thread'
import { isMcpToolDisplay, parseJsonToolInput } from '@shared/mcp-call'
import { toolLabel } from '@renderer/features/session/entries/helpers'
import { ansiRuns, extractCommandContent, exitOf } from '@renderer/features/session/entries/shell'
import { toolTime } from '@renderer/features/session/tool-times'

export type CommandRunKind = 'monitor' | 'shell' | 'workflow' | 'timer' | 'cron' | 'other'
export type CommandRunStatus = 'running' | 'completed' | 'failed' | 'stopped'
export type LogLineLevel = 'normal' | 'warn' | 'error'

/** 居中运行记录弹窗与看板共用的统一命令运行记录视图。 */
export interface SessionCommandRun {
  /** 唯一标识：后台任务取 `task.id`，纯对话流命令取 `entry.id`。 */
  id: string
  /** 关联的后台任务 ID（存在时可调用 `sessions.taskLog` / `sessions.stopTask`）。 */
  taskId?: string
  /** 关联的主对话流条目 ID（存在时可点击「定位到对话」滚动高亮）。 */
  entryId?: string
  title: string
  command: string
  kind: CommandRunKind
  status: CommandRunStatus
  exitCode: number | null
  startedAt: number | null
  endedAt: number | null
  durationMs: number | null
  stopCapability: BackgroundTaskStopCapability
  /** 是否支持通过宿主拉取实时/分页后台日志文件。 */
  outputReadable: boolean
  /** 从对话流 `ToolEntry` 静态提取的命令输出，用作普通命令输出源或后台任务兜底输出。 */
  entryOutput: string | null
  /** Set while the call's text is only a digest: `entryOutput` is then not the output. */
  digestedEntry?: ToolEntry
  summary: string | null
  schedule?: BackgroundTaskSchedule
  /** 是否为无终端输出流的调度任务（timer / cron）。 */
  isSchedule: boolean
  /** 是否来自 `session.background`（运行中或历史后台任务）。 */
  isBackground: boolean
  /** 原始对话流顺序序号，用于在无时间戳时保证倒序稳定。 */
  seq: number
}

const EXIT_CODE_IN_SUMMARY = /\bexit(?:ed with)? code (-?\d+)\b/i
const ERROR_LINE_RE =
  /(?:^|[\s:])(?:error:|fatal:|exception:|traceback\b|panic:|failed:|✗|✖|×\s+error\b|xctassert\w+\s+failed|command exited with code [1-9]\d*|err_)/i
const WARN_LINE_RE =
  /(?:^|[\s:])(?:warning:|warn\b|deprecated\b|stopped by user\b|terminated by signal)/i

/** 去除 ANSI 转义码，供关键字搜索、日志级别分类与副标题摘要使用。 */
export function stripAnsi(text: string): string {
  if (!text.includes('\x1b')) return text
  return ansiRuns(text)
    .map((run) => run.text)
    .join('')
}

/** 识别单行日志的语义级别（错误 / 警告 / 普通），供「警告与错误」筛选与行左侧色条使用。 */
export function classifyLogLine(rawLine: string): LogLineLevel {
  const plain = stripAnsi(rawLine).trim()
  if (!plain) return 'normal'
  if (ERROR_LINE_RE.test(plain)) return 'error'
  if (WARN_LINE_RE.test(plain)) return 'warn'
  return 'normal'
}

/** 格式化字节大小为紧凑易读字符串（如 `840 B`、`28.4 KB`、`1.2 MB`）。 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/** 将 `ToolEntry.status` 映射为统一的命令运行状态。 */
function toolStatusToRunStatus(status: ToolEntry['status']): CommandRunStatus {
  if (status === 'pending' || status === 'in_progress') return 'running'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'stopped'
  return 'completed'
}

/** 从后台任务摘要文本解析退出码。 */
function exitCodeFromSummary(summary: string | null): number | null {
  if (!summary) return null
  const match = EXIT_CODE_IN_SUMMARY.exec(summary)
  if (!match?.[1]) return null
  const code = Number(match[1])
  return Number.isFinite(code) ? code : null
}

/** 从一条 `ToolEntry` 中提取命令字符串（非 shell 命令返回 null）。 */
function extractCommandFromTool(entry: ToolEntry, projectPath: string): string | null {
  const label = toolLabel(entry, projectPath)
  if (label.kind === 'command' && label.target !== null && label.target.trim() !== '') {
    return label.target
  }
  if (
    entry.toolKind === 'execute' &&
    !isMcpToolDisplay(entry) &&
    entry.rawInput &&
    entry.rawInput.trim() !== '' &&
    parseJsonToolInput(entry.rawInput) === null
  ) {
    return entry.rawInput.trim()
  }
  return null
}

/** 为无显式摘要的普通命令生成干净的单行标题。 */
function titleForCommand(command: string, description?: string, fallbackTitle?: string): string {
  const desc = description?.trim()
  if (desc) return desc
  const title = fallbackTitle?.trim()
  if (
    title &&
    title !== 'Run run_command' &&
    title !== 'Bash' &&
    title !== 'Terminal' &&
    title !== 'Shell'
  ) {
    return title
  }
  const firstLine = command.split(/\r?\n/, 1)[0]?.trim() ?? command
  return firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine
}

function backgroundKindOf(task: BackgroundTaskView): CommandRunKind {
  if (task.schedule?.mode === 'timer') return 'timer'
  if (task.schedule?.mode === 'cron') return 'cron'
  if (task.kind === 'monitor') return 'monitor'
  if (task.kind === 'shell') return 'shell'
  if (task.kind === 'workflow') return 'workflow'
  return 'other'
}

interface ExtractedToolRun {
  command: string
  output: string | null
  exitCode: number | null
}

interface ToolExtractionCacheEntry {
  projectPath: string
  harness: HarnessId | null
  content: ToolEntry['content']
  status: ToolEntry['status']
  rawInput: ToolEntry['rawInput']
  title: ToolEntry['title']
  toolKind: ToolEntry['toolKind']
  result: ExtractedToolRun | null
}

const toolExtractionCache = new WeakMap<ToolEntry, ToolExtractionCacheEntry>()

function extractToolRun(
  entry: ToolEntry,
  projectPath: string,
  harness: HarnessId | null,
): ExtractedToolRun | null {
  const cached = toolExtractionCache.get(entry)
  if (
    cached &&
    cached.projectPath === projectPath &&
    cached.harness === harness &&
    cached.content === entry.content &&
    cached.status === entry.status &&
    cached.rawInput === entry.rawInput &&
    cached.title === entry.title &&
    cached.toolKind === entry.toolKind
  ) {
    return cached.result
  }
  const command = extractCommandFromTool(entry, projectPath)
  let result: ExtractedToolRun | null = null
  if (command) {
    const extracted = extractCommandContent(entry.content, command)
    const parsed = exitOf(extracted.output, entry.status, harness)
    const cleanedOutput = parsed.output?.endsWith('\n')
      ? parsed.output.slice(0, -1)
      : (parsed.output ?? null)
    result = {
      command,
      output: cleanedOutput,
      exitCode: parsed.code,
    }
  }
  toolExtractionCache.set(entry, {
    projectPath,
    harness,
    content: entry.content,
    status: entry.status,
    rawInput: entry.rawInput,
    title: entry.title,
    toolKind: entry.toolKind,
    result,
  })
  return result
}

/**
 * 聚合当前会话的全部命令运行记录：
 * 1. 包含所有 `session.background` 后台/监控/守护/定时任务；
 * 2. 包含主对话流 `thread.order` 中执行过的全部 shell 命令工具调用；
 * 3. 按 `entryId` 自动去重合并，保留后台任务的实时日志与停止能力，同时补全对话流静态输出作为兜底。
 */
export function collectSessionCommandRuns(options: {
  sessionId: string
  backgroundTasks: readonly BackgroundTaskView[]
  thread: Pick<ThreadState, 'order' | 'byId'> | null | undefined
  projectPath: string
  harness: HarnessId | null
}): SessionCommandRun[] {
  const { sessionId, backgroundTasks, thread, projectPath, harness } = options

  // 先为对话流中的每个 ToolEntry 建索引，供后台任务按 entryId 合并静态输出与退出码。
  const entryMap = new Map<
    string,
    {
      entry: ToolEntry
      command: string
      output: string | null
      exitCode: number | null
      seq: number
    }
  >()
  if (thread) {
    let seq = 0
    for (const id of thread.order) {
      const entry = thread.byId[id]
      if (!entry || entry.kind !== 'tool') continue
      const extracted = extractToolRun(entry, projectPath, harness)
      if (!extracted) continue
      entryMap.set(entry.id, {
        entry,
        command: extracted.command,
        output: extracted.output,
        exitCode: extracted.exitCode,
        seq: ++seq,
      })
    }
  }

  const runs: SessionCommandRun[] = []
  const claimedEntryIds = new Set<string>()

  // 1. 先收入全部后台任务，并合并对应 ToolEntry 的静态输出。
  backgroundTasks.forEach((task, index) => {
    const linked = task.entryId ? entryMap.get(task.entryId) : undefined
    if (linked) claimedEntryIds.add(linked.entry.id)
    const kind = backgroundKindOf(task)
    const isSchedule = kind === 'timer' || kind === 'cron'
    const durationMs = task.endedAt !== null ? Math.max(0, task.endedAt - task.startedAt) : null
    const exitCode =
      exitCodeFromSummary(task.summary) ??
      linked?.exitCode ??
      (task.status === 'completed' && !isSchedule ? 0 : null)
    runs.push({
      id: task.id,
      taskId: task.id,
      ...(task.entryId ? { entryId: task.entryId } : {}),
      title: task.title,
      command: task.command ?? linked?.command ?? task.title,
      kind,
      status: task.status,
      exitCode,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      durationMs,
      stopCapability: backgroundTaskStopCapability(task),
      outputReadable: backgroundTaskOutputReadable(task),
      entryOutput: linked?.output ?? null,
      ...(linked && hasToolDigest(linked.entry) ? { digestedEntry: linked.entry } : {}),
      summary: task.summary,
      ...(task.schedule ? { schedule: task.schedule } : {}),
      isSchedule,
      isBackground: true,
      seq: linked?.seq ?? 10_000 + index,
    })
  })

  // 2. 再收入主对话流中未被后台任务覆盖的所有 shell 命令调用。
  for (const item of entryMap.values()) {
    if (claimedEntryIds.has(item.entry.id)) continue
    const timing = toolTime(sessionId, item.entry.id)
    const status = toolStatusToRunStatus(item.entry.status)
    const endedAt =
      timing.startedAt !== undefined && timing.durationMs !== undefined
        ? timing.startedAt + timing.durationMs
        : null
    runs.push({
      id: item.entry.id,
      entryId: item.entry.id,
      title: titleForCommand(item.command, item.entry.description, item.entry.title),
      command: item.command,
      kind: 'shell',
      status,
      exitCode: item.exitCode,
      startedAt: timing.startedAt ?? null,
      endedAt,
      durationMs: timing.durationMs ?? null,
      stopCapability: 'none',
      outputReadable: false,
      entryOutput: item.output,
      ...(hasToolDigest(item.entry) ? { digestedEntry: item.entry } : {}),
      summary: null,
      isSchedule: false,
      isBackground: false,
      seq: item.seq,
    })
  }

  // 排序：运行中置顶（最新优先），已结束按完成时间/序号倒序。
  const running = runs
    .filter((run) => run.status === 'running')
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || b.seq - a.seq)
  const ended = runs
    .filter((run) => run.status !== 'running')
    .sort(
      (a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0) || b.seq - a.seq,
    )

  return [...running, ...ended]
}

/** Whether the run has no output to show at all: a timer, or a workflow, whose agent gives none. */
export function runWithoutLog(run: SessionCommandRun): boolean {
  return (
    run.isSchedule ||
    (run.kind === 'workflow' && !run.outputReadable && !run.entryOutput && !run.digestedEntry)
  )
}
