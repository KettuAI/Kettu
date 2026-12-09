// Where an edit from a message cuts a Claude Code session: read from the session's own transcript,
// whose records keep the whole chain, the turns before the latest compaction included.

import type { RewindPoint } from '../connection'
import { withoutAhead } from '../session-updates'

const COMPACT_SUMMARY = /^This session is being continued from a previous conversation/
const SYNTHETIC_USER_TEXT =
  /^\s*(<local-command-(stdout|stderr|caveat)>|<system-reminder>|<task-notification>|\[Request interrupted by user)/

/** The fields of a transcript record a cut reads. */
export interface TranscriptRecord {
  type?: unknown
  subtype?: unknown
  uuid?: unknown
  parentUuid?: unknown
  parentToolUseId?: unknown
  parent_tool_use_id?: unknown
  isSidechain?: unknown
  isMeta?: unknown
  isCompactSummary?: unknown
  promptSource?: unknown
  message?: unknown
  content?: unknown
  forkedFrom?: unknown
}

/** The records of a transcript, one JSON object per line; a line that does not parse is skipped. */
export function transcriptRecords(text: string): TranscriptRecord[] {
  const records: TranscriptRecord[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const value: unknown = JSON.parse(line)
      if (typeof value === 'object' && value !== null) records.push(value as TranscriptRecord)
    } catch {
      // A line cut off while it was written.
    }
  }
  return records
}

function contentOf(record: TranscriptRecord): unknown {
  const message = record.message as { content?: unknown } | undefined
  return message?.content ?? record.content
}

function textOf(record: TranscriptRecord): string {
  const content = contentOf(record)
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap((block: { type?: unknown; text?: unknown }) =>
      block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
    )
    .join('\n')
}

function imageCount(record: TranscriptRecord): number {
  const content = contentOf(record)
  if (!Array.isArray(content)) return 0
  return content.filter((block: { type?: unknown }) => block?.type === 'image').length
}

/** 提取剥离 Kettu 前置指令与 Claude 合成标签后的用户文本块。 */
function userTexts(record: TranscriptRecord): string[] {
  const content = contentOf(record)
  const rawBlocks =
    typeof content === 'string'
      ? [content]
      : Array.isArray(content)
        ? content.flatMap((block: { type?: unknown; text?: unknown }) =>
            block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
          )
        : []
  const kept: string[] = []
  for (const raw of rawBlocks) {
    const cleaned = withoutAhead(raw).trim()
    if (cleaned === '' || SYNTHETIC_USER_TEXT.test(cleaned)) continue
    kept.push(cleaned)
  }
  return kept
}

function cleanedTextOf(record: TranscriptRecord): string {
  return userTexts(record).join('\n')
}

function forkedFromUuid(record: TranscriptRecord): string | null {
  const from = record.forkedFrom as { messageUuid?: unknown; uuid?: unknown } | undefined
  if (typeof from?.messageUuid === 'string' && from.messageUuid !== '') return from.messageUuid
  if (typeof from?.uuid === 'string' && from.uuid !== '') return from.uuid
  return null
}

function forkedFromSessionId(record: TranscriptRecord): string | null {
  const from = record.forkedFrom as { sessionId?: unknown } | undefined
  return typeof from?.sessionId === 'string' && from.sessionId !== '' ? from.sessionId : null
}

/** A prompt of the main thread: neither a tool's result nor a note Claude Code added itself. */
function isPrompt(record: TranscriptRecord): boolean {
  if (
    record.type !== 'user' ||
    record.isSidechain === true ||
    record.isMeta === true ||
    record.isCompactSummary === true
  ) {
    return false
  }
  if (
    (typeof record.parentToolUseId === 'string' && record.parentToolUseId !== '') ||
    (typeof record.parent_tool_use_id === 'string' && record.parent_tool_use_id !== '')
  ) {
    return false
  }
  const content = contentOf(record)
  if (Array.isArray(content) && content.some((block) => block?.type === 'tool_result')) {
    return false
  }
  if (isLocalCommand(record)) return false
  // 带图片块的真实用户消息（含纯图片无文本）始终视为有效用户 prompt。
  if (imageCount(record) > 0) return true
  const raw = textOf(record)
  if (COMPACT_SUMMARY.test(raw)) return false
  if (userTexts(record).length > 0) return true
  // 保留包含其他非文本内容块的消息，过滤纯空或纯合成系统消息。
  return Array.isArray(content) && content.some((block) => block?.type && block.type !== 'text')
}

/**
 * A local command's record, such as `/usage`'s: cut right after one, the next message would read
 * as its output, so a cut steps over it.
 */
function isLocalCommand(record: TranscriptRecord): boolean {
  if (record.type === 'system') return record.subtype === 'local_command'
  if (record.type !== 'user') return false
  const text = textOf(record).trimStart()
  return (
    text.startsWith('<command-name>') ||
    text.startsWith('<local-command-') ||
    (record.isMeta === true && text.startsWith('Caveat:'))
  )
}

/** 判断 transcript 中是否能直接通过 uuid 或一层 forkedFrom 命中目标引用。 */
export function hasDirectRef(records: readonly TranscriptRecord[], ref: string): boolean {
  return records.some((record) => record.uuid === ref || forkedFromUuid(record) === ref)
}

/** 收集 transcript 中出现过的上游 fork 源会话 ID（去重保序）。 */
export function forkedFromSessions(records: readonly TranscriptRecord[]): string[] {
  const seen = new Set<string>()
  for (const record of records) {
    const id = forkedFromSessionId(record)
    if (id) seen.add(id)
  }
  return [...seen]
}

/**
 * The uuid a fork of the session ends at for an edit from the prompt `point` names: the record
 * before the prompt, past any local command; null when nothing came before it. The prompt is the
 * one with the uuid Kettu sent, or one a fork copied from it, else the nth with its text (or nth
 * prompt overall for image-only / non-text prompts).
 */
export function rewindCut(
  records: readonly TranscriptRecord[],
  point: RewindPoint,
  resolvedRefs?: Readonly<Record<string, string>>,
): string | null {
  const byUuid = new Map<string, TranscriptRecord>()
  for (const record of records) {
    if (typeof record.uuid === 'string') byUuid.set(record.uuid, record)
  }
  const prompt = findPrompt(records, point, resolvedRefs)
  if (!prompt) throw new RewindPointMissing()
  let parent = typeof prompt.parentUuid === 'string' ? byUuid.get(prompt.parentUuid) : undefined
  while (parent && isLocalCommand(parent)) {
    parent = typeof parent.parentUuid === 'string' ? byUuid.get(parent.parentUuid) : undefined
  }
  return parent && typeof parent.uuid === 'string' ? parent.uuid : null
}

function findPrompt(
  records: readonly TranscriptRecord[],
  point: RewindPoint,
  resolvedRefs?: Readonly<Record<string, string>>,
): TranscriptRecord | null {
  if (point.ref !== null) {
    const ref = point.ref
    const mapped = resolvedRefs?.[ref]
    const found = records.find(
      (record) =>
        record.uuid === ref ||
        (mapped !== undefined && record.uuid === mapped) ||
        forkedFromUuid(record) === ref,
    )
    if (found) return found
  }
  const prompts = records.filter(isPrompt)
  const text = point.text.trim()
  // 纯图片或纯附件等无文本消息按 promptOccurrence 的 1-based 全局用户消息序号回退匹配。
  if (!text) return prompts[point.occurrence - 1] ?? null
  const byCleaned = prompts.filter((record) => cleanedTextOf(record).includes(text))
  if (byCleaned.length > 0) return byCleaned[point.occurrence - 1] ?? null
  const byRaw = prompts.filter((record) => textOf(record).includes(text))
  return byRaw[point.occurrence - 1] ?? null
}

/** 用于缺失 forkedFrom 时的用户消息内容签名（图片数量 + 清洗后的用户文本）。 */
function promptSignature(record: TranscriptRecord): string {
  return `${imageCount(record)}:${cleanedTextOf(record)}`
}

/** 将更早一层源 transcript 中的 forkedFrom 映射到当前会话 uuid，用于多级 fork 链穿透。 */
export function chainForkedUuids(
  refs: Readonly<Record<string, string>>,
  parent: readonly TranscriptRecord[],
  knownIds?: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = { ...refs }
  for (const record of parent) {
    const from = forkedFromUuid(record)
    if (!from || typeof record.uuid !== 'string') continue
    const mapped = out[record.uuid] ?? (knownIds?.has(record.uuid) ? record.uuid : undefined)
    if (mapped && !(from in out)) out[from] = mapped
  }
  return out
}

/**
 * A fork's uuids by the ones they were copied from, which `forkedFrom` names.
 * When `source` is also a fork, its copied ids are chained through to the new fork's uuids so
 * entries still holding the earlier session's ids remap in one step. When a fork omits
 * `forkedFrom.messageUuid`, leading prompts with matching content signatures align by position.
 */
export function forkedUuids(
  records: readonly TranscriptRecord[],
  source?: readonly TranscriptRecord[],
): Record<string, string> {
  let out: Record<string, string> = {}
  const forkIds = new Set<string>()
  for (const record of records) {
    if (typeof record.uuid === 'string') forkIds.add(record.uuid)
    const from = forkedFromUuid(record)
    if (from && typeof record.uuid === 'string') out[from] = record.uuid
  }
  if (source) {
    const forkPrompts = records.filter(isPrompt)
    const sourcePrompts = source.filter(isPrompt)
    const count = Math.min(forkPrompts.length, sourcePrompts.length)
    for (let i = 0; i < count; i++) {
      const forkRecord = forkPrompts[i]!
      const sourceRecord = sourcePrompts[i]!
      if (
        typeof forkRecord.uuid !== 'string' ||
        typeof sourceRecord.uuid !== 'string' ||
        sourceRecord.uuid in out ||
        forkedFromUuid(forkRecord) !== null
      ) {
        continue
      }
      if (promptSignature(sourceRecord) === promptSignature(forkRecord)) {
        out[sourceRecord.uuid] = forkRecord.uuid
      }
    }
    out = chainForkedUuids(out, source, forkIds)
  }
  return out
}

/** The prompt an edit names is not in the session's transcript. */
export class RewindPointMissing extends Error {
  constructor() {
    super('The message is not in the session transcript')
    this.name = 'RewindPointMissing'
  }
}
