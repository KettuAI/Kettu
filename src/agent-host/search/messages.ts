// What the search index keeps of a thread: user messages, agent replies, inline cards (plans,
// questions, elicitations, workflows, GenUI), and in-session tool/thought contents.

import { append } from '@shared/append'
import { diffLinesMyers as diffHunkLinesMyers, hunksOfDiff } from '@shared/diff-hunks'
import { KETTU_SERVER, mcpCallOf, workflowToolOfCall } from '@shared/mcp-call'
import {
  isValidEntryId,
  stripLegacyBotContextFromContent,
  type ContentRef,
  type DiffHunk,
  type ThreadEntry,
  type ToolContent,
  type ToolEntry,
} from '@shared/thread'

export interface IndexedMessage {
  pos: number
  entryId: string
  role: 'user' | 'agent'
  text: string
  /** When false, stored for in-session find only and omitted from the global FTS index. */
  global?: boolean
}

const ARTIFACT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'create_artifact',
  'create_artifact_from_type',
  'update_artifact',
  'delete_artifact',
  'restore_artifact_version',
])

// 收紧非全局普通工具（global = 0）的单条索引字符上限，避免大文件读取、巨型命令输出或大 diff 撑爆搜索库。
export const MAX_ORDINARY_TOOL_CHARS = 4_096
// 全局工作流卡片（global = 1）保留独立上限，不受普通工具索引瘦身影响。
const MAX_WORKFLOW_CARD_CHARS = 65_536
// 限制 rawInput/structured payload 的递归 JSON 深度。
const MAX_JSON_DEPTH = 6
// Myers 行级 diff 的最大编辑距离阈值；超出后降级为线性频次差集，兼顾准确度与性能。
const MAX_DIFF_EDIT_DISTANCE = 256

function isArtifactWriteTool(entry: Pick<ToolEntry, 'title'>): boolean {
  const call = mcpCallOf(entry.title)
  const tool = call
    ? call.server === KETTU_SERVER && call.direct
      ? call.tool
      : null
    : entry.title.trim()
  return tool !== null && ARTIFACT_WRITE_TOOLS.has(tool)
}

function isPlanCard(entry: ToolEntry): boolean {
  return entry.planVersion !== undefined || entry.permission?.plan !== undefined
}

function isQuestionCard(entry: ToolEntry): boolean {
  return (
    entry.question !== undefined ||
    entry.permission?.questions !== undefined ||
    (typeof entry.permissionResult === 'object' &&
      entry.permissionResult !== null &&
      entry.permissionResult.questions !== undefined)
  )
}

function isElicitationCard(entry: ToolEntry): boolean {
  return entry.elicitation !== undefined || entry.permission?.elicitation !== undefined
}

function isWorkflowCard(entry: ToolEntry): boolean {
  return workflowToolOfCall(entry.title, entry.rawInput) !== null
}

/** Whether a tool entry renders as a dedicated conversational card indexed in global search. */
export function isGlobalToolCard(entry: ToolEntry): boolean {
  return (
    isPlanCard(entry) || isQuestionCard(entry) || isElicitationCard(entry) || isWorkflowCard(entry)
  )
}

interface TextCollector {
  parts: string[]
  seen: Set<string>
  total: number
  limit: number | null
}

function createCollector(limit: number | null = null): TextCollector {
  return { parts: [], seen: new Set(), total: 0, limit }
}

function pushText(collector: TextCollector, value: string | null | undefined): void {
  if (!value) return
  const trimmed = value.trim()
  if (!trimmed || collector.seen.has(trimmed)) return
  if (collector.limit !== null) {
    const remaining = collector.limit - collector.total - (collector.parts.length > 0 ? 1 : 0)
    if (remaining <= 0) return
    const piece = trimmed.length > remaining ? trimmed.slice(0, remaining) : trimmed
    collector.seen.add(piece)
    collector.parts.push(piece)
    collector.total += piece.length + (collector.parts.length > 1 ? 1 : 0)
    return
  }
  collector.seen.add(trimmed)
  collector.parts.push(trimmed)
  collector.total += trimmed.length + (collector.parts.length > 1 ? 1 : 0)
}

function finishCollector(collector: TextCollector): string {
  return collector.parts.join('\n')
}

function collectStructuredStrings(value: unknown, collector: TextCollector, depth = 0): void {
  if (depth > MAX_JSON_DEPTH || value === null || value === undefined) return
  if (collector.limit !== null && collector.total >= collector.limit) return
  if (typeof value === 'string') {
    pushText(collector, value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStructuredStrings(item, collector, depth + 1)
    return
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectStructuredStrings(item, collector, depth + 1)
    }
  }
}

function collectRawInput(rawInput: string | undefined, collector: TextCollector): void {
  if (!rawInput) return
  const trimmed = rawInput.trim()
  if (!trimmed) return
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'object' && parsed !== null) {
        const before = collector.parts.length
        collectStructuredStrings(parsed, collector)
        if (collector.parts.length > before) return
      }
    } catch {
      // Fall through to indexing raw text when rawInput is not valid JSON.
    }
  }
  pushText(collector, trimmed)
}

function refText(ref: ContentRef): string | null {
  switch (ref.kind) {
    case 'link':
      return ref.name && ref.name !== ref.uri ? `${ref.name}\n${ref.uri}` : ref.uri || ref.name
    case 'attachment':
      return ref.attachment.name
    case 'terminal':
    case 'page':
    case 'device':
    case 'plugin':
      return ref.name
    case 'unsupported':
      return ref.label
    case 'audio':
    case 'video':
      return ref.name
    case 'image':
      return null
  }
}

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * 提取结构化 Diff 各 hunk 中的真实删除行与新增行，并兼顾两侧预算：
 * - 多 Hunk 时外层 `oldText`/`newText` 均为空串，遍历 `hunks` 可彻底避免漏索引；
 * - 单 Hunk 内联时仅提取真实增删行，防止自适应扩展的未改上下文挤占搜索预算。
 */
function collectStructuredDiffText(hunks: readonly DiffHunk[], collector: TextCollector): void {
  const removed: string[] = []
  const added: string[] = []

  for (const hunk of hunks) {
    const before = splitLines(hunk.oldText)
    const after = splitLines(hunk.newText)
    const ops = diffHunkLinesMyers(before, after)
    if (ops) {
      for (const op of ops) {
        if (op.type === 'delete') removed.push(op.line)
        else if (op.type === 'insert') added.push(op.line)
      }
      continue
    }
    // 超出有界 Myers 预算时按公共前后缀收敛，再走线性频次差集兜底提取净变更行。
    let start = 0
    while (start < before.length && start < after.length && before[start] === after[start]) start++
    let end = 0
    while (
      end < before.length - start &&
      end < after.length - start &&
      before[before.length - 1 - end] === after[after.length - 1 - end]
    ) {
      end++
    }
    const fallback = diffLinesByFrequency(
      before.slice(start, before.length - end),
      after.slice(start, after.length - end),
    )
    append(removed, fallback.removed)
    append(added, fallback.added)
  }

  pushBalancedDiffLines(removed, added, collector)
}

/**
 * 用有界 Myers 算法精确提取两段文本行之间的真实删除行与新增行；
 * 当编辑距离超过阈值时返回 null，交由线性频次差集兜底。
 */
function diffLinesMyers(
  a: readonly string[],
  b: readonly string[],
  maxEditDistance: number,
): { removed: string[]; added: string[] } | null {
  const n = a.length
  const m = b.length
  if (n === 0) return { removed: [], added: [...b] }
  if (m === 0) return { removed: [...a], added: [] }

  const max = Math.min(maxEditDistance, n + m)
  const offset = max
  const v = new Int32Array(2 * max + 1)
  const trace: Int32Array[] = []
  let foundD = -1

  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x === n && y === m) {
        foundD = d
        break
      }
    }
    if (foundD >= 0) break
    trace.push(v.slice(offset - d, offset + d + 1))
  }

  if (foundD < 0) return null
  if (foundD === 0) return { removed: [], added: [] }

  const removed: string[] = []
  const added: string[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d - 1]!
    const prevShift = d - 1
    const k = x - y
    const prevK =
      k === -d || (k !== d && prev[k - 1 + prevShift]! < prev[k + 1 + prevShift]!) ? k + 1 : k - 1
    const prevX = prev[prevK + prevShift]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
    }
    if (x === prevX) {
      added.push(b[prevY]!)
      y = prevY
    } else {
      removed.push(a[prevX]!)
      x = prevX
    }
  }
  removed.reverse()
  added.reverse()
  return { removed, added }
}

/**
 * 线性 O(N + M) 兜底方案：通过行出现频次抵消未改行，仅保留净删除与净新增行。
 */
function diffLinesByFrequency(
  a: readonly string[],
  b: readonly string[],
): { removed: string[]; added: string[] } {
  const bCounts = new Map<string, number>()
  for (const line of b) bCounts.set(line, (bCounts.get(line) ?? 0) + 1)
  const aCounts = new Map<string, number>()
  for (const line of a) aCounts.set(line, (aCounts.get(line) ?? 0) + 1)

  const removed: string[] = []
  for (const line of a) {
    const count = bCounts.get(line) ?? 0
    if (count > 0) bCounts.set(line, count - 1)
    else removed.push(line)
  }
  const added: string[] = []
  for (const line of b) {
    const count = aCounts.get(line) ?? 0
    if (count > 0) aCounts.set(line, count - 1)
    else added.push(line)
  }
  return { removed, added }
}

function measureLinesUpTo(
  lines: readonly string[],
  seen: ReadonlySet<string>,
  cap: number,
): number {
  const local = new Set<string>()
  let total = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || seen.has(trimmed) || local.has(trimmed)) continue
    local.add(trimmed)
    total += trimmed.length + (total > 0 ? 1 : 0)
    if (total >= cap) return cap
  }
  return total
}

function pushLines(
  lines: readonly string[],
  collector: TextCollector,
  budget: number | null,
): void {
  if (budget !== null && budget <= 0) return
  const startTotal = collector.total
  const startParts = collector.parts.length
  for (const line of lines) {
    if (collector.limit !== null && collector.total >= collector.limit) break
    if (budget === null) {
      pushText(collector, line)
      continue
    }
    const used =
      collector.total - startTotal - (startParts > 0 && collector.parts.length > startParts ? 1 : 0)
    const left = budget - used - (collector.parts.length > startParts ? 1 : 0)
    if (left <= 0) break
    const trimmed = line.trim()
    if (!trimmed || collector.seen.has(trimmed)) continue
    pushText(collector, trimmed.length > left ? trimmed.slice(0, left) : trimmed)
  }
}

/** 将删除行与新增行按均衡预算写入收集器，防止单侧巨量变更挤掉另一侧。 */
function pushBalancedDiffLines(
  removed: readonly string[],
  added: readonly string[],
  collector: TextCollector,
): void {
  if (removed.length === 0 && added.length === 0) return

  if (collector.limit === null) {
    pushLines(removed, collector, null)
    pushLines(added, collector, null)
    return
  }

  const remaining = collector.limit - collector.total - (collector.parts.length > 0 ? 1 : 0)
  if (remaining <= 0) return
  const removedLen = measureLinesUpTo(removed, collector.seen, remaining)
  const addedLen = measureLinesUpTo(added, collector.seen, remaining)
  if (removedLen === 0) {
    pushLines(added, collector, remaining)
    return
  }
  if (addedLen === 0) {
    pushLines(removed, collector, remaining)
    return
  }

  // 两侧均有变更行时按剩余预算兼顾删减与新增，防止单侧巨量变更挤掉另一侧。
  const available = Math.max(0, remaining - 1)
  const half = Math.floor(available / 2)
  let removedBudget: number
  let addedBudget: number
  if (removedLen <= half) {
    removedBudget = removedLen
    addedBudget = available - removedLen
  } else if (addedLen <= half) {
    addedBudget = addedLen
    removedBudget = available - addedLen
  } else {
    removedBudget = half
    addedBudget = available - half
  }
  pushLines(removed, collector, removedBudget)
  pushLines(added, collector, addedBudget)
}

/**
 * 提取 diff 条目的可搜索文本：保留文件路径；新建文件受收集器上限自然截断；
 * 修改型 diff 仅索引真实增删变更行，避免大文件未改动区域吞噬有限预算。
 */
function collectDiffText(
  diff: Extract<ToolContent, { type: 'diff' }>,
  collector: TextCollector,
): void {
  pushText(collector, diff.path)
  if (diff.oldText === null) {
    pushText(collector, diff.newText)
    return
  }
  const hunks = hunksOfDiff(diff)
  if (hunks) {
    collectStructuredDiffText(hunks, collector)
    return
  }
  if (diff.oldText === diff.newText) return
  const before = splitLines(diff.oldText)
  const after = splitLines(diff.newText)
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = 0
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end++
  }
  if (start + end >= before.length && start + end >= after.length) return

  const oldMid = before.slice(start, before.length - end)
  const newMid = after.slice(start, after.length - end)
  const { removed, added } =
    diffLinesMyers(oldMid, newMid, MAX_DIFF_EDIT_DISTANCE) ?? diffLinesByFrequency(oldMid, newMid)
  pushBalancedDiffLines(removed, added, collector)
}

function collectToolContent(
  content: readonly ToolContent[],
  collector: TextCollector,
  options: { skipModifiedDiffs?: boolean } = {},
): void {
  for (const item of content) {
    if (collector.limit !== null && collector.total >= collector.limit) break
    if (item.type === 'markdown') {
      pushText(collector, item.markdown)
    } else if (item.type === 'diff') {
      if (options.skipModifiedDiffs && item.oldText !== null) continue
      collectDiffText(item, collector)
    } else if (item.type === 'ref') {
      pushText(collector, refText(item.ref))
    }
  }
}

function planCardText(entry: ToolEntry): string {
  const collector = createCollector()
  if (entry.permission?.plan?.markdown) {
    pushText(collector, entry.permission.plan.markdown)
  }
  for (const item of entry.content) {
    if (item.type === 'markdown') pushText(collector, item.markdown)
  }
  if (typeof entry.permissionResult === 'object' && entry.permissionResult !== null) {
    pushText(collector, entry.permissionResult.note)
  }
  if (collector.parts.length === 0) pushText(collector, entry.title)
  return finishCollector(collector)
}

function questionCardText(entry: ToolEntry): string {
  const collector = createCollector()
  pushText(collector, entry.question)
  if (entry.permission?.questions) {
    for (const q of entry.permission.questions) {
      pushText(collector, q.header)
      pushText(collector, q.question)
      for (const opt of q.options) {
        pushText(collector, opt.label)
        pushText(collector, opt.description)
      }
    }
  } else if (entry.permission?.options && entry.question !== undefined) {
    for (const opt of entry.permission.options) {
      pushText(collector, opt.name)
      pushText(collector, opt.description)
    }
  }
  if (typeof entry.permissionResult === 'object' && entry.permissionResult !== null) {
    if (entry.permissionResult.questions) {
      for (const answered of entry.permissionResult.questions) {
        pushText(collector, answered.question)
        pushText(collector, answered.answer)
      }
    }
    pushText(collector, entry.permissionResult.name)
    pushText(collector, entry.permissionResult.note)
  }
  return finishCollector(collector)
}

function elicitationCardText(entry: ToolEntry): string {
  const collector = createCollector()
  const pending = entry.permission?.elicitation
  if (pending) {
    pushText(collector, pending.server)
    pushText(collector, pending.message)
    if (pending.kind === 'url') {
      pushText(collector, pending.url)
    } else {
      for (const field of pending.fields) {
        pushText(collector, field.title)
        pushText(collector, field.description)
        if (field.type === 'choice' || field.type === 'choices') {
          for (const choice of field.choices) pushText(collector, choice.label)
        }
      }
    }
  }
  if (entry.elicitation) {
    pushText(collector, entry.elicitation.server)
    pushText(collector, entry.elicitation.url)
  }
  if (typeof entry.permissionResult === 'object' && entry.permissionResult !== null) {
    for (const field of entry.permissionResult.fields ?? []) {
      pushText(collector, field.title)
      pushText(collector, field.value)
    }
  }
  return finishCollector(collector)
}

function workflowCardText(entry: ToolEntry): string {
  const collector = createCollector(MAX_WORKFLOW_CARD_CHARS)
  if (entry.structured) collectStructuredStrings(entry.structured, collector)
  collectToolContent(entry.content, collector)
  collectRawInput(entry.rawInput, collector)
  if (collector.parts.length === 0) pushText(collector, entry.title)
  return finishCollector(collector)
}

function ordinaryToolText(entry: ToolEntry): string {
  // 已完成的产物写入工具会被产物卡片替代展示，无需重复索引。
  if (entry.status === 'completed' && isArtifactWriteTool(entry)) return ''
  const collector = createCollector(MAX_ORDINARY_TOOL_CHARS)
  pushText(collector, entry.title)
  pushText(collector, entry.label)
  pushText(collector, entry.description)
  pushText(collector, entry.permission?.reason)
  pushText(collector, entry.permission?.autoReview?.trigger?.detail)
  for (const location of entry.locations) pushText(collector, location.path)
  for (const item of entry.content) {
    if (item.type === 'diff') pushText(collector, item.path)
  }
  // 修改型 diff 仅提取真实增删变更行，优先于可能携带大文件全文的 rawInput，防止预算被未改内容占满。
  for (const item of entry.content) {
    if (collector.limit !== null && collector.total >= collector.limit) break
    if (item.type === 'diff' && item.oldText !== null) collectDiffText(item, collector)
  }
  collectRawInput(entry.rawInput, collector)
  collectToolContent(entry.content, collector, { skipModifiedDiffs: true })
  if (typeof entry.permissionResult === 'object' && entry.permissionResult !== null) {
    pushText(collector, entry.permissionResult.note)
  }
  return finishCollector(collector)
}

function toolText(entry: ToolEntry): string {
  if (isPlanCard(entry)) return planCardText(entry)
  if (isQuestionCard(entry)) return questionCardText(entry)
  if (isElicitationCard(entry)) return elicitationCardText(entry)
  if (isWorkflowCard(entry)) return workflowCardText(entry)
  return ordinaryToolText(entry)
}

function isSearchableKind(kind: ThreadEntry['kind']): boolean {
  return (
    kind === 'user' ||
    kind === 'agent' ||
    kind === 'genui' ||
    kind === 'decision' ||
    kind === 'tool' ||
    kind === 'thought'
  )
}

/**
 * The searchable text of a thread entry: user text parts joined by lines, agent reply Markdown,
 * GenUI card text, plan/question/elicitation/workflow card text, ordinary tool metadata/contents,
 * and thoughts. Empty for entries hidden from the thread or not user-facing text.
 */
export function messageText(entry: ThreadEntry): string {
  if (entry.kind === 'agent') return entry.markdown.trim()
  if (entry.kind === 'thought') return entry.markdown.trim()
  if (entry.kind === 'tool') return toolText(entry)
  if (entry.kind === 'genui') {
    const parts = [entry.title, entry.fallbackMarkdown ?? '', entry.submission?.summary ?? '']
      .map((part) => part.trim())
      .filter(Boolean)
    return parts.join('\n')
  }
  if (entry.kind === 'decision') {
    const parts = [entry.title, entry.fallbackMarkdown, entry.answer?.note ?? '']
      .map((part) => part.trim())
      .filter(Boolean)
    return parts.join('\n')
  }
  if (entry.kind !== 'user' || entry.approval || entry.kettu) return ''
  const cleaned = stripLegacyBotContextFromContent(entry.content) ?? entry.content
  return cleaned
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim()
}

/**
 * Whether a searchable entry is still actively streaming or running and should wait until it
 * settles before being written into the search index. Global interactive cards (plans, questions,
 * elicitations, workflows) stay immediately searchable while waiting on user action.
 */
export function isDeferredEntry(entry: ThreadEntry): boolean {
  if ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming) return true
  if (
    entry.kind === 'tool' &&
    (entry.status === 'pending' || entry.status === 'in_progress') &&
    !isGlobalToolCard(entry)
  ) {
    return true
  }
  return false
}

/**
 * Converts one stored or live entry into its search index row, or null when it holds no
 * searchable text or is still streaming (unless `includeStreaming` is set for DB reads).
 */
export function indexedMessage(
  pos: number,
  entry: ThreadEntry,
  options: { includeStreaming?: boolean } = {},
): IndexedMessage | null {
  if (!isValidEntryId(entry.id)) return null
  if (!isSearchableKind(entry.kind)) return null
  if (!options.includeStreaming && isDeferredEntry(entry)) return null
  const text = messageText(entry)
  if (!text) return null
  const role: 'user' | 'agent' = entry.kind === 'user' ? 'user' : 'agent'
  const isGlobal =
    entry.kind === 'user' ||
    entry.kind === 'agent' ||
    entry.kind === 'genui' ||
    entry.kind === 'decision' ||
    (entry.kind === 'tool' && isGlobalToolCard(entry))
  return isGlobal
    ? { pos, entryId: entry.id, role, text }
    : { pos, entryId: entry.id, role, text, global: false }
}

/**
 * What a write of entries changes in the index: the messages to put at their positions, the
 * positions that no longer hold one, and the positions deferred because they are still streaming
 * or running.
 */
export function messageChanges(entries: readonly { pos: number; entry: ThreadEntry }[]): {
  upserts: IndexedMessage[]
  removed: number[]
  deferred: number[]
} {
  const upserts: IndexedMessage[] = []
  const removed: number[] = []
  const deferred: number[] = []
  for (const { pos, entry } of entries) {
    if (!isSearchableKind(entry.kind)) {
      removed.push(pos)
      continue
    }
    if (isDeferredEntry(entry)) {
      deferred.push(pos)
      continue
    }
    const indexed = indexedMessage(pos, entry)
    if (indexed) upserts.push(indexed)
    else removed.push(pos)
  }
  return { upserts, removed, deferred }
}
