// What the search index keeps of a thread: user messages, agent replies, inline cards (plans,
// questions, elicitations, workflows, GenUI), and in-session tool/thought contents.

import { KETTU_SERVER, mcpCallOf, workflowToolOfTitle } from '@shared/mcp-call'
import {
  stripLegacyBotContextFromContent,
  type ContentRef,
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

// Bound indexed text for ordinary tool steps so huge file reads or logs do not bloat search.db.
const MAX_ORDINARY_TOOL_CHARS = 65_536
// Bound recursive JSON extraction depth and string collection for rawInput/structured payloads.
const MAX_JSON_DEPTH = 6
// Context lines retained on each side of a diff hunk when extracting searchable diff text.
const DIFF_CONTEXT_LINES = 3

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
  return workflowToolOfTitle(entry.title) !== null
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
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Extracts searchable text from a diff content item: the file path plus the changed range (with
 * minimal surrounding context) rather than duplicating large unchanged regions of whole files.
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
  const ctxStart = Math.max(0, start - DIFF_CONTEXT_LINES)
  const oldEnd = Math.min(before.length, before.length - end + DIFF_CONTEXT_LINES)
  const newEnd = Math.min(after.length, after.length - end + DIFF_CONTEXT_LINES)
  const oldSlice = before.slice(ctxStart, oldEnd).join('\n')
  const newSlice = after.slice(ctxStart, newEnd).join('\n')
  pushText(collector, oldSlice)
  pushText(collector, newSlice)
}

function collectToolContent(content: readonly ToolContent[], collector: TextCollector): void {
  for (const item of content) {
    if (collector.limit !== null && collector.total >= collector.limit) break
    if (item.type === 'markdown') {
      pushText(collector, item.markdown)
    } else if (item.type === 'diff') {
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
  const collector = createCollector(MAX_ORDINARY_TOOL_CHARS)
  if (entry.structured) collectStructuredStrings(entry.structured, collector)
  collectToolContent(entry.content, collector)
  collectRawInput(entry.rawInput, collector)
  if (collector.parts.length === 0) pushText(collector, entry.title)
  return finishCollector(collector)
}

function ordinaryToolText(entry: ToolEntry): string {
  // Completed artifact writes are hidden in the thread because the artifact card replaces them.
  if (entry.status === 'completed' && isArtifactWriteTool(entry)) return ''
  const collector = createCollector(MAX_ORDINARY_TOOL_CHARS)
  pushText(collector, entry.title)
  pushText(collector, entry.label)
  pushText(collector, entry.description)
  pushText(collector, entry.permission?.reason)
  for (const location of entry.locations) pushText(collector, location.path)
  collectRawInput(entry.rawInput, collector)
  collectToolContent(entry.content, collector)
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
    kind === 'user' || kind === 'agent' || kind === 'genui' || kind === 'tool' || kind === 'thought'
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
  if (entry.kind !== 'user' || entry.approval || entry.kettu) return ''
  const cleaned = stripLegacyBotContextFromContent(entry.content) ?? entry.content
  return cleaned
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
    .trim()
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
  if (!isSearchableKind(entry.kind)) return null
  if (
    !options.includeStreaming &&
    (entry.kind === 'agent' || entry.kind === 'thought') &&
    entry.streaming
  ) {
    return null
  }
  // 流式执行中的普通工具（如持续刷日志的命令）暂不写 FTS5 索引，等执行完成或失败时一次性入库；全局计划/提问卡仍即时可搜。
  if (
    !options.includeStreaming &&
    entry.kind === 'tool' &&
    (entry.status === 'pending' || entry.status === 'in_progress') &&
    !isGlobalToolCard(entry)
  ) {
    return null
  }
  const text = messageText(entry)
  if (!text) return null
  const role: 'user' | 'agent' = entry.kind === 'user' ? 'user' : 'agent'
  const isGlobal =
    entry.kind === 'user' ||
    entry.kind === 'agent' ||
    entry.kind === 'genui' ||
    (entry.kind === 'tool' && isGlobalToolCard(entry))
  return isGlobal
    ? { pos, entryId: entry.id, role, text }
    : { pos, entryId: entry.id, role, text, global: false }
}

/**
 * What a write of entries changes in the index: the messages to put at their positions, and the
 * positions that no longer hold one. A reply or thought still streaming is left alone until final.
 */
export function messageChanges(entries: readonly { pos: number; entry: ThreadEntry }[]): {
  upserts: IndexedMessage[]
  removed: number[]
} {
  const upserts: IndexedMessage[] = []
  const removed: number[] = []
  for (const { pos, entry } of entries) {
    if (!isSearchableKind(entry.kind)) continue
    if ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming) continue
    if (
      entry.kind === 'tool' &&
      (entry.status === 'pending' || entry.status === 'in_progress') &&
      !isGlobalToolCard(entry)
    ) {
      continue
    }
    const indexed = indexedMessage(pos, entry)
    if (indexed) upserts.push(indexed)
    else removed.push(pos)
  }
  return { upserts, removed }
}
