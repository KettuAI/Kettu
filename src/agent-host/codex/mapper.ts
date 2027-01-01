// Turns `codex app-server` items and their deltas into the patches and effects the ACP mapper
// produces for the same work, so a Codex thread reads as it did through codex-acp.

import path from 'node:path'
import { crlfToLf, encodeOldEol } from '@shared/diff-hunks'
import { CARRIED_MEDIA_BYTES, type MediaImageType } from '@shared/media'
import {
  LeadingThinkingStream,
  splitLeadingThinking,
  type LeadingThinkingChunk,
} from '@shared/leading-thinking'
import { kettuGatewayCallOf } from '@shared/mcp-call'
import { resetTimeText } from '@shared/plan-limits'
import {
  cutToolOutput,
  fenceToolOutput,
  trimToolOutputDelta,
  type ContentRef,
  type EntryChanges,
  type PlanItem,
  type TokenTotals,
  type ToolContent,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import { addSpeedSample, latestTime, timeRequest } from '@shared/output-speed'
import { replayedBlock } from '../acp/mapper'
import { currentLocale, hasMessage, t } from '../i18n'
import { isSleepMcpTool, isSleepToolName } from '../interruptible-wait'
import { imageType } from '../media'
import { stripSuggestionMarker } from '../next-message-marker'
import { planMarkdown, planRevision } from '../plan-revision'
import { isRowlessCall, isRowWhenFailed } from '../plan-tool'
import { ANSWERS_OPTION } from '../question-answers'
import { parseReplayedText } from '../replayed-content'
import { SERVICE_NAME } from '../service-name'
import { workflowToolStructured } from '../workflow/tools'
import {
  addEntry,
  compactionEntryId,
  findActiveToolEntryId,
  findMessageEntryId,
  findToolEntryId,
  firstUserMessage,
  messageEntryId,
  rawInputText,
  repeatsFirstMessage,
  sanitizeModelRetryError,
  titleWithoutAhead,
  toLf,
  toolEffects,
  toolEntryId,
  withoutAhead,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
} from '../session-updates'
import {
  isAsyncQuestion,
  parseReply,
  parseUndeliveredQuestion,
  questionsMarkdown,
  type AsyncQuestionItem,
  type QuestionReply,
} from './async-questions'
import {
  buildCodexConfigWarningNotice,
  configWarningDedupeKey,
  isCodexConfigWarningMessage,
  isOmittedServiceTierWarningMessage,
  parseConfigWarningNotification,
  type CodexConfigWarningContext,
} from './config-warning'
import type {
  CommandAction,
  ConfigWarningNotification,
  FileUpdateChange,
  ImageGenerationFailure,
  ThreadItem,
  ThreadTokenUsage,
  TurnError,
  TurnPlanStep,
  UserInput,
} from './protocol'
import { unwrapSubagentNotification } from './subagent-notification'

type Item<K extends ThreadItem['type']> = Extract<ThreadItem, { type: K }>
type ToolChanges = Partial<Omit<ToolEntry, 'kind' | 'id'>>

function output(): MapperOutput {
  return { patches: [], effects: [] }
}

/** `/bin/zsh -lc 'ls -la'` as `ls -la`, the command Codex runs inside its shell. */
export function stripShellPrefix(command: string): string {
  const inner = command.replace(/^(?:\/bin\/)?(?:bash|zsh|sh)\s+(?:-[lc]+\s+)?/, '')
  return inner.length > 1 && inner.startsWith("'") && inner.endsWith("'")
    ? inner.slice(1, -1)
    : inner
}

/** `text` as one fenced block, with a fence longer than any it holds. */
export const fenced = fenceToolOutput

const cut = cutToolOutput

function toolStatus(status: string | null | undefined): ToolEntry['status'] {
  switch (status) {
    case 'completed':
      return 'completed'
    case 'failed':
    case 'declined':
      return 'failed'
    case 'interrupted':
      return 'cancelled'
    default:
      return 'in_progress'
  }
}

function absolute(cwd: string, file: string): string {
  return path.isAbsolute(file) ? file : path.resolve(cwd, file)
}

function searchTitle(query: string | null, where: string | null): string {
  if (query && where) return t('codex.tool.searchIn', { query, path: where })
  if (query) return t('codex.tool.search', { query })
  if (where) return t('codex.tool.searchPath', { path: where })
  return t('codex.tool.searchAll')
}

/** A command as codex-acp showed it: a file it reads, a search, a listing or a shell command. */
export function commandFacts(
  command: string,
  cwd: string,
  actions: readonly CommandAction[] | null | undefined,
): Pick<ToolEntry, 'title' | 'toolKind' | 'locations'> & { rawInput?: string } {
  const action = actions?.length === 1 ? actions[0]! : null
  switch (action?.type) {
    case 'read':
      return {
        title: t('codex.tool.readFile', { path: action.path }),
        toolKind: 'read',
        locations: [{ path: absolute(cwd, action.path) }],
      }
    case 'search':
      return { title: searchTitle(action.query, action.path), toolKind: 'search', locations: [] }
    case 'listFiles':
      return {
        title: action.path
          ? t('codex.tool.listFilesIn', { path: action.path })
          : t('codex.tool.listFiles'),
        toolKind: 'read',
        locations: [],
      }
    default: {
      const shown = toLf(action?.command ?? stripShellPrefix(command))
      return { title: shown, toolKind: 'execute', locations: [], rawInput: shown }
    }
  }
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

export interface ParsedDiffHunk {
  oldText: string
  newText: string
  oldStart?: number
  newStart?: number
}

/**
 * Encodes unified diff hunk lines so `hunkTextToLines(..., false)` and `splitHunkLinesWithEol`
 * preserve a trailing blank line while leaving non-blank endings unchanged.
 */
function encodeUnifiedHunkLines(lines: readonly string[]): string {
  if (lines.length === 0) return ''
  const joined = lines.join('\n')
  return lines[lines.length - 1] === '' ? `${joined}\n` : joined
}

/** A unified diff's hunks as old and new text with 1-based line starts, or null when it has none. */
export function diffHunks(diff: string): ParsedDiffHunk[] | null {
  const hunks: { old: string[]; new: string[]; oldStart?: number; newStart?: number }[] = []
  let hunk: { old: string[]; new: string[]; oldStart?: number; newStart?: number } | null = null
  for (const line of toLf(diff).replace(/\n$/, '').split('\n')) {
    if (line.startsWith('@@')) {
      const match = HUNK_HEADER.exec(line)
      let range: { oldStart: number; newStart: number } | undefined
      if (match) {
        const rawOldStart = Number(match[1])
        const rawOldCount = match[2] === undefined ? 1 : Number(match[2])
        const rawNewStart = Number(match[3])
        const rawNewCount = match[4] === undefined ? 1 : Number(match[4])
        const oldStart = rawOldCount === 0 ? rawOldStart + 1 : rawOldStart
        const newStart = rawNewCount === 0 ? rawNewStart + 1 : rawNewStart
        if (
          Number.isSafeInteger(oldStart) &&
          oldStart >= 1 &&
          Number.isSafeInteger(newStart) &&
          newStart >= 1
        ) {
          range = { oldStart, newStart }
        }
      }
      hunk = { old: [], new: [], ...range }
      hunks.push(hunk)
      continue
    }
    if (!hunk || line.startsWith('\\')) continue
    const body = line.slice(1)
    if (line.startsWith('-')) hunk.old.push(body)
    else if (line.startsWith('+')) hunk.new.push(body)
    else if (line.startsWith(' ') || line === '') {
      hunk.old.push(body)
      hunk.new.push(body)
    }
  }
  if (hunks.length === 0) return null
  return hunks.map((h) => ({
    oldText: encodeUnifiedHunkLines(h.old),
    newText: encodeUnifiedHunkLines(h.new),
    ...(h.oldStart !== undefined && h.newStart !== undefined
      ? { oldStart: h.oldStart, newStart: h.newStart }
      : {}),
  }))
}

export function fileChangeContent(changes: readonly FileUpdateChange[]): ToolContent[] {
  return changes.flatMap((change): ToolContent[] => {
    const diff = crlfToLf(change.diff)
    switch (change.kind.type) {
      case 'add':
        return [{ type: 'diff', path: change.path, oldText: null, newText: diff }]
      case 'delete': {
        const oldEol = encodeOldEol(change.diff)
        return [
          {
            type: 'diff',
            path: change.path,
            oldText: diff,
            newText: '',
            ...(oldEol ? { oldEol } : {}),
          },
        ]
      }
      default: {
        const target = change.kind.move_path ?? change.path
        const hunks = diffHunks(diff)
        if (!hunks) return [{ type: 'markdown', markdown: fenced(diff) }]
        return hunks.map((hunk) => ({ type: 'diff', path: target, ...hunk }))
      }
    }
  })
}

function changedPaths(changes: readonly FileUpdateChange[]): ToolEntry['locations'] {
  const locations: ToolEntry['locations'] = []
  const seen = new Set<string>()
  const push = (file: string | null | undefined): void => {
    if (!file || seen.has(file)) return
    seen.add(file)
    locations.push({ path: file })
  }
  for (const change of changes) {
    push(change.path)
    if (change.kind.type === 'update' && change.kind.move_path) {
      push(change.kind.move_path)
    }
  }
  return locations
}

function webSearchFacts(item: Item<'webSearch'>): Pick<ToolEntry, 'title' | 'toolKind'> {
  const action = item.action
  if (action?.type === 'openPage' && action.url) {
    return { title: t('codex.tool.openPage', { url: action.url }), toolKind: 'fetch' }
  }
  if (action?.type === 'findInPage' && action.url) {
    return { title: t('codex.tool.findInPage', { url: action.url }), toolKind: 'fetch' }
  }
  const query = item.query || (action?.type === 'search' ? (action.query ?? '') : '')
  return {
    title: query ? t('codex.tool.webSearch', { query }) : t('codex.tool.webSearchAll'),
    toolKind: 'search',
  }
}

function agentToolTitle(tool: string): string {
  const key = `codex.tool.agent.${tool}`
  return hasMessage(key) ? t(key as 'codex.tool.agent.spawnAgent') : tool
}

function mcpContent(item: Item<'mcpToolCall'>): ToolContent[] {
  if (item.error) return [{ type: 'markdown', markdown: item.error.message }]
  const content: ToolContent[] = []
  for (const block of item.result?.content ?? []) {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) continue
    const value = block as Record<string, unknown>
    if (value.type === 'text' && typeof value.text === 'string') {
      content.push({ type: 'markdown', markdown: value.text })
    } else if (
      value.type === 'image' &&
      typeof value.data === 'string' &&
      typeof value.mimeType === 'string'
    ) {
      content.push({
        type: 'ref',
        ref: { kind: 'image', mimeType: value.mimeType, data: value.data },
      })
    } else if (value.type === 'resource_link' && typeof value.uri === 'string') {
      const name = typeof value.name === 'string' ? value.name : value.uri
      content.push({ type: 'ref', ref: { kind: 'link', uri: value.uri, name } })
    }
  }
  return content
}

function dynamicContent(item: Item<'dynamicToolCall'>): ToolContent[] {
  return (item.contentItems ?? []).flatMap((part): ToolContent[] =>
    part.type === 'inputText' ? [{ type: 'markdown', markdown: part.text }] : [],
  )
}

/** Maximum decoded size accepted for a generated image, matching main's carried-media cap. */
export const IMAGE_GENERATION_MAX_BYTES = CARRIED_MEDIA_BYTES

const DATA_IMAGE_HEADER = /^data:image\/[a-z0-9][a-z0-9.+-]*(?:;[^;,]*)*;base64$/i
// A search for one stray character, not an anchored `^[...]+={0,2}$` match: on a payload of tens of
// megabytes that pattern can overflow V8's regexp backtracking stack and throw a RangeError.
const NON_BASE64 = /[^A-Za-z0-9+/]/

export type ParsedGeneratedImage =
  | { ok: true; mimeType: Exclude<MediaImageType, 'image/svg+xml'>; data: string }
  | { ok: false; reason: 'too_large'; bytes: number }
  | { ok: false; reason: 'invalid' }

/**
 * Validates a Codex `imageGeneration.result` payload (raw Base64 or `data:image/*;base64,...`),
 * enforces the byte budget, and sniffs the real raster MIME type from its decoded magic bytes.
 */
export function parseImageGenerationResult(
  raw: string,
  maxBytes = IMAGE_GENERATION_MAX_BYTES,
): ParsedGeneratedImage {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: 'invalid' }

  let payload = trimmed
  if (trimmed.slice(0, 5).toLowerCase() === 'data:') {
    const comma = trimmed.indexOf(',')
    if (comma < 0 || comma > 128) return { ok: false, reason: 'invalid' }
    if (!DATA_IMAGE_HEADER.test(trimmed.slice(0, comma))) return { ok: false, reason: 'invalid' }
    payload = trimmed.slice(comma + 1).trimStart()
  }

  const maxBase64Chars = Math.ceil(maxBytes / 3) * 4
  if (payload.length > maxBase64Chars * 2) {
    const headChunk = payload.slice(0, 64).replace(/\s+/g, '')
    const headLen = Math.floor(Math.min(headChunk.length, 24) / 4) * 4
    if (headLen >= 4 && /^[A-Za-z0-9+/]+$/.test(headChunk.slice(0, headLen))) {
      const mimeType = imageType(Buffer.from(headChunk.slice(0, headLen), 'base64'))
      if (mimeType !== null) {
        return { ok: false, reason: 'too_large', bytes: Math.floor((payload.length / 4) * 3) }
      }
    }
    return { ok: false, reason: 'invalid' }
  }

  const compact = /\s/.test(payload) ? payload.replace(/\s+/g, '') : payload
  const trailing = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  const body = compact.slice(0, compact.length - trailing)
  if (body.length === 0 || NON_BASE64.test(body)) return { ok: false, reason: 'invalid' }

  const hasPadding = trailing > 0
  const remainder = compact.length % 4
  if (remainder === 1 || (hasPadding && remainder !== 0)) return { ok: false, reason: 'invalid' }
  const normalized = remainder === 0 ? compact : compact + '='.repeat(4 - remainder)

  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  const decodedBytes = (normalized.length / 4) * 3 - padding
  if (decodedBytes <= 0) return { ok: false, reason: 'invalid' }

  // 24 base64 chars decode to 18 bytes, covering every signature checked by `imageType`.
  const mimeType = imageType(Buffer.from(normalized.slice(0, 24), 'base64'))
  if (mimeType === null) return { ok: false, reason: 'invalid' }
  if (decodedBytes > maxBytes) return { ok: false, reason: 'too_large', bytes: decodedBytes }

  return { ok: true, mimeType, data: normalized }
}

function formatMegabytes(bytes: number): string {
  return new Intl.NumberFormat(currentLocale(), {
    style: 'unit',
    unit: 'megabyte',
    unitDisplay: 'short',
    maximumFractionDigits: 0,
  }).format(bytes / 1_000_000)
}

function formatImageGenerationFailure(
  failure: ImageGenerationFailure | null | undefined,
  now: number,
): string | null {
  if (failure === null || failure === undefined) return null
  if (typeof failure === 'string') {
    const trimmed = failure.trim()
    return trimmed === '' ? null : trimmed
  }
  if (typeof failure !== 'object' || Array.isArray(failure)) return null
  const record = failure as Record<string, unknown>
  if (typeof record.message === 'string' && record.message.trim() !== '') {
    return record.message.trim()
  }
  if (record.type === 'usageLimitExceeded') {
    const resetsAt =
      typeof record.resetsAt === 'number' && Number.isFinite(record.resetsAt)
        ? record.resetsAt < 1e12
          ? record.resetsAt * 1000
          : record.resetsAt
        : null
    return resetsAt !== null
      ? t('codex.tool.imageGenerationUsageLimitReset', {
          time: resetTimeText(resetsAt, now, currentLocale()),
        })
      : t('codex.tool.imageGenerationUsageLimit')
  }
  for (const field of ['reason', 'detail', 'error', 'type'] as const) {
    const value = record[field]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  try {
    const serialized = JSON.stringify(failure)
    return serialized && serialized !== '{}' ? serialized : null
  } catch {
    return null
  }
}

function imageGenerationContent(
  item: Item<'imageGeneration'>,
  status: ToolEntry['status'],
  now: number,
): ToolContent[] {
  const failure = formatImageGenerationFailure(item.failure, now)
  if (failure !== null) return [{ type: 'markdown', markdown: failure }]
  if (typeof item.result === 'string' && item.result.trim() !== '') {
    const parsed = parseImageGenerationResult(item.result)
    if (parsed.ok) {
      return [{ type: 'ref', ref: { kind: 'image', mimeType: parsed.mimeType, data: parsed.data } }]
    }
    const label =
      parsed.reason === 'too_large'
        ? t('content.imageTooLarge', { size: formatMegabytes(parsed.bytes) })
        : t('codex.tool.imageInvalid')
    return [{ type: 'ref', ref: { kind: 'unsupported', label } }]
  }
  if (status === 'completed') {
    return [{ type: 'ref', ref: { kind: 'unsupported', label: t('codex.tool.imageUnavailable') } }]
  }
  return []
}

/** The thread ids of the subagents an item names. */
export function childThreads(item: ThreadItem, ownerThreadId?: string): string[] {
  if (item.type === 'collabAgentToolCall') {
    return ownerThreadId
      ? item.receiverThreadIds.filter((id) => id !== ownerThreadId)
      : item.receiverThreadIds
  }
  if (item.type === 'subAgentActivity') {
    if (isReservedCodexTitle(item.agentPath)) return []
    if (ownerThreadId && item.agentThreadId === ownerThreadId) return []
    return [item.agentThreadId]
  }
  return []
}

/** The thoughts one reasoning item made, in order. */
interface ReasoningParts {
  ids: string[]
  /** The part that streams now, as `s<summaryIndex>` or `c<contentIndex>`. */
  key: string | null
  /** Codex announced a new part that has no text yet. */
  announced: boolean
}

/** Streaming parser state for a leading `<thinking>...</thinking>` prefix in an `agentMessage`. */
interface AgentMessageThinking {
  parser: LeadingThinkingStream
  thoughtId: string | null
  thoughtDone: boolean
  streamedThought: string
  bodyId: string | null
  bodyStreaming: boolean
  streamedBody: string
}

/** An item the model writes itself, which a lost stream can leave unfinished. */
type WrittenItem = Extract<ThreadItem, { type: 'agentMessage' | 'reasoning' | 'plan' }>

function isWritten(item: ThreadItem): item is WrittenItem {
  if (item.type === 'agentMessage') return !isAsyncQuestion(item)
  return item.type === 'reasoning' || item.type === 'plan'
}

/** One Codex thread's mapper: what Kettu shows of its items, live and replayed. */
export class ThreadMapper {
  /** What each running command printed so far. */
  private readonly outputs = new Map<string, string>()
  /** The thoughts each reasoning item made so far, one per part, by the item's id. */
  private readonly reasoningParts = new Map<string, ReasoningParts>()
  /** Streaming leading-`<thinking>` parsers for in-flight `agentMessage` items, by item id. */
  private readonly messageThinking = new Map<string, AgentMessageThinking>()
  /** Thoughts with a summary, whose raw reasoning is not shown beside it. */
  private readonly summarized = new Set<string>()
  /** The items the model has started writing and not finished, by item id. */
  private readonly writing = new Map<string, { turnId: string; type: WrittenItem['type'] }>()
  /** What a lost stream left unfinished, until the request sent again writes something. */
  private abandoned: { turnId: string; entryIds: Set<string> } | null = null
  /** Deduplication keys for config warnings already emitted in this thread. */
  private readonly seenConfigWarnings = new Set<string>()
  /** Subagent thread ids that already received a fallback or formal title on this parent thread. */
  private readonly titledSubagents = new Set<string>()
  /** Context used to label known config file layers (e.g. `codexHome` vs thread `cwd`). */
  private configContext: CodexConfigWarningContext
  /** When the thread last sent the model something: a message, a tool's result, a request's end. */
  private sentAt: number | null = null
  /** When the request running now first showed output, if it has. */
  private firstOutputAt: number | null = null
  /** Whether that request's reasoning reached Kettu, so its tokens came after its first output. */
  private reasoned = false
  /** The number of the request reported last, which Codex may report again. */
  private reported = 0
  /** Whether the last completed agent message was a final answer rather than commentary. */
  private answered = false
  /** Configured `model_auto_compact_token_limit` for this thread, or null when unset. */
  private autoCompactLimit: number | null = null

  constructor(
    configContext: CodexConfigWarningContext = {},
    private readonly isSubagentTitled?: (sessionId: string) => boolean,
  ) {
    this.configContext = { ...configContext }
  }

  /** Marks a child subagent thread as already having a title so later fallback items keep it. */
  noteSubagentTitled(sessionId: string): void {
    this.titledSubagents.add(sessionId)
  }

  /** Whether this mapper (or its connection) already emitted a title for `sessionId`. */
  hasSubagentTitle(sessionId: string): boolean {
    return this.titledSubagents.has(sessionId) || this.isSubagentTitled?.(sessionId) === true
  }

  /** Clears local fallback-title tracking before replaying a thread's history from scratch. */
  resetSubagentFallbackTitles(): void {
    this.titledSubagents.clear()
  }

  private claimSubagentFallbackTitle(sessionId: string, candidate: string | null): string | null {
    if (!candidate || this.hasSubagentTitle(sessionId)) return null
    this.titledSubagents.add(sessionId)
    return candidate
  }

  /** Updates the `codexHome` and `cwd` metadata used when formatting config warnings. */
  setConfigContext(configContext: CodexConfigWarningContext): void {
    this.configContext = { ...this.configContext, ...configContext }
  }

  /** Sets Codex's configured `model_auto_compact_token_limit` for this thread. */
  setAutoCompactLimit(limit: number | null): void {
    this.autoCompactLimit =
      typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.round(limit) : null
  }

  private addConfigWarning(
    ctx: MapperContext,
    out: MapperOutput,
    warning: ConfigWarningNotification,
  ): void {
    const key = configWarningDedupeKey(warning)
    const summaryKey = warning.summary.trim()
    if (
      this.seenConfigWarnings.has(key) ||
      (summaryKey && this.seenConfigWarnings.has(summaryKey))
    ) {
      return
    }
    const notice = buildCodexConfigWarningNotice(warning, ctx.nextId(), this.configContext)
    if (!notice) return
    this.seenConfigWarnings.add(key)
    if (summaryKey) this.seenConfigWarnings.add(summaryKey)
    addEntry(ctx, out, notice)
  }

  /** Maps one notification; null for one this mapper does not take. */
  notification(method: string, params: unknown, ctx: MapperContext): MapperOutput | null {
    const out = output()
    const p = params as Record<string, unknown>
    const threadId = typeof p.threadId === 'string' ? p.threadId : undefined
    if (!ctx.replaying) this.timeOutput(ctx, out, method, p)
    switch (method) {
      case 'item/started':
        if (!ctx.replaying) this.writes(p.turnId, p.item as ThreadItem)
        this.item(ctx, out, p.item as ThreadItem, false, threadId)
        break
      case 'item/completed':
        this.writing.delete((p.item as ThreadItem).id)
        this.item(ctx, out, p.item as ThreadItem, true, threadId)
        break
      case 'item/agentMessage/delta':
        this.appendMessage(ctx, out, p.itemId as string, p.delta as string)
        break
      case 'item/plan/delta':
        this.appendPlan(ctx, out, p.itemId as string, p.delta as string)
        break
      case 'item/reasoning/summaryPartAdded':
        this.partsOf(p.itemId as string).announced = true
        this.summarized.add(p.itemId as string)
        break
      case 'item/reasoning/summaryTextDelta':
        this.summarized.add(p.itemId as string)
        this.appendThought(ctx, out, p.itemId as string, `s${p.summaryIndex as number}`, p.delta)
        break
      case 'item/reasoning/textDelta':
        if (!this.summarized.has(p.itemId as string)) {
          this.appendThought(ctx, out, p.itemId as string, `c${p.contentIndex as number}`, p.delta)
        }
        break
      case 'item/commandExecution/outputDelta':
        this.appendOutput(ctx, out, p.itemId as string, p.delta as string)
        break
      case 'item/fileChange/patchUpdated':
        this.updateTool(ctx, out, p.itemId as string, {
          content: fileChangeContent(p.changes as FileUpdateChange[]),
          locations: changedPaths(p.changes as FileUpdateChange[]),
        })
        break
      case 'turn/plan/updated':
        this.plan(ctx, out, p.plan as TurnPlanStep[])
        break
      case 'thread/tokenUsage/updated':
        this.usage(ctx, out, p.tokenUsage as ThreadTokenUsage)
        break
      case 'thread/name/updated':
        if (p.threadName !== undefined) {
          this.title(ctx, out, p.threadName as string | null)
        }
        break
      case 'model/rerouted':
        addEntry(ctx, out, {
          kind: 'notice',
          id: ctx.nextId(),
          severity: 'info',
          title: t('codex.notice.rerouted', {
            from: p.fromModel as string,
            to: p.toModel as string,
          }),
        })
        break
      case 'configWarning': {
        const warning = parseConfigWarningNotification(p)
        if (warning) this.addConfigWarning(ctx, out, warning)
        break
      }
      case 'warning': {
        const message = String(p.message ?? '')
        if (isOmittedServiceTierWarningMessage(message)) break
        if (isCodexConfigWarningMessage(message)) {
          this.addConfigWarning(ctx, out, { summary: message })
        } else {
          addEntry(ctx, out, {
            kind: 'notice',
            id: ctx.nextId(),
            severity: 'warning',
            title: message,
          })
        }
        break
      }
      default:
        return null
    }
    return out
  }

  /** Notes an item the model starts: it writes one at a time, but a plan beside its message. */
  private writes(turnId: unknown, item: ThreadItem): void {
    if (!isWritten(item)) return
    const turn = typeof turnId === 'string' ? turnId : ''
    for (const [id, open] of this.writing) {
      if (open.turnId !== turn || (open.type !== 'plan' && item.type !== 'plan')) {
        this.writing.delete(id)
      }
    }
    this.writing.set(item.id, { turnId: turn, type: item.type })
  }

  /**
   * Whether an item that starts tells of a stream lost before it. Codex keeps the first lost
   * WebSocket and the change to HTTPS to itself, so all there is to see is a message that never
   * ended, or a plan, which keeps its id, starting over.
   */
  showsLostStream(turnId: string, item: ThreadItem): boolean {
    if (!isWritten(item)) return false
    if (item.type === 'plan') return this.writing.get(item.id)?.turnId === turnId
    return [...this.writing].some(
      ([id, open]) => id !== item.id && open.turnId === turnId && open.type === 'agentMessage',
    )
  }

  /** Gives up what the model was writing: it ends as it is unless `takeAbandoned` takes it. */
  streamLost(turnId: string, ctx: MapperContext): MapperOutput {
    const out = output()
    const entryIds = new Set(this.abandoned?.turnId === turnId ? this.abandoned.entryIds : [])
    for (const [itemId, open] of this.writing) {
      if (open.turnId !== turnId) continue
      for (const id of this.giveUp(ctx, out, itemId, open.type)) entryIds.add(id)
    }
    this.writing.clear()
    this.abandoned = entryIds.size > 0 ? { turnId, entryIds } : null
    return out
  }

  /** Takes what a lost stream of the turn left off the thread; null when it left nothing. */
  takeAbandoned(turnId: string): MapperOutput | null {
    const { abandoned } = this
    this.abandoned = null
    if (abandoned?.turnId !== turnId) return null
    return { patches: [], effects: [{ kind: 'retract', entryIds: [...abandoned.entryIds] }] }
  }

  /** Forgets an unfinished item; the ids of its entries. */
  private giveUp(
    ctx: MapperContext,
    out: MapperOutput,
    itemId: string,
    type: WrittenItem['type'],
  ): string[] {
    if (type === 'plan') {
      const id = findActiveToolEntryId(ctx, itemId)
      return id === null ? [] : [id]
    }
    if (type === 'reasoning') {
      const ids = this.reasoningParts.get(itemId)?.ids ?? []
      this.reasoningParts.delete(itemId)
      this.summarized.delete(itemId)
      return ids
    }
    const state = this.messageThinking.get(itemId)
    if (!state) return []
    this.applyThinkingChunk(ctx, out, itemId, state, state.parser.finish())
    this.messageThinking.delete(itemId)
    return [state.thoughtId, state.bodyId].filter((id) => id !== null)
  }

  /** Flushes any buffered leading-`<thinking>` stream state at turn end or abort. */
  flushMessages(ctx: MapperContext): MapperOutput {
    this.answered = false
    const out = output()
    if (this.messageThinking.size === 0) return out
    for (const [itemId, state] of this.messageThinking) {
      this.applyThinkingChunk(ctx, out, itemId, state, state.parser.finish())
      if (state.thoughtId !== null && !state.thoughtDone) {
        this.closePart(ctx, out, state.thoughtId)
        state.thoughtDone = true
      }
    }
    this.messageThinking.clear()
    return out
  }

  /** One item of the thread's history, as `session/load` replays one. */
  replay(item: ThreadItem, ctx: MapperContext, threadId?: string): MapperOutput {
    const out = output()
    this.item(ctx, out, item, true, threadId)
    return out
  }

  /** A message Kettu writes as the agent's, such as the answer to a command. */
  say(ctx: MapperContext, markdown: string): MapperOutput {
    const out = output()
    addEntry(ctx, out, {
      kind: 'agent',
      id: ctx.nextId(),
      markdown,
      attachments: [],
      streaming: false,
      at: ctx.now,
    })
    return out
  }

  private item(
    ctx: MapperContext,
    out: MapperOutput,
    item: ThreadItem,
    done: boolean,
    threadId?: string,
  ): void {
    if (item.type !== 'userMessage') this.answered = false
    switch (item.type) {
      case 'userMessage':
        // A steered user message delivered after a final answer opens a new round of its own.
        if (!ctx.replaying && done && this.answered) {
          this.answered = false
          out.effects.push({ kind: 'roundResumed', background: false })
        }
        // In a live turn the host already added the user entry, steered ones too.
        if (ctx.replaying && done) this.userMessage(ctx, out, item)
        break
      case 'agentMessage':
        if (isAsyncQuestion(item)) this.askedQuestion(ctx, out, item)
        else {
          if (done) this.answered = item.phase === 'final_answer'
          const text = ctx.replaying ? stripSuggestionMarker(item.text).text : item.text
          this.message(ctx, out, item.id, text, done)
        }
        break
      case 'plan':
        this.proposedPlan(ctx, out, item.id, item.text, done)
        break
      case 'reasoning':
        this.reasoning(ctx, out, item, done)
        break
      case 'commandExecution':
        this.command(ctx, out, item, done)
        break
      case 'fileChange':
        this.tool(ctx, out, item.id, {
          title: t('codex.tool.editFiles'),
          toolKind: 'edit',
          status: done ? toolStatus(item.status) : 'in_progress',
          content: fileChangeContent(item.changes),
          locations: changedPaths(item.changes),
        })
        break
      case 'mcpToolCall': {
        // The host wrote the plan, the report or the memory from the call itself, so the call
        // shows no row; a memory write that failed wrote nothing, so it shows as failed.
        if (
          isRowlessCall(item.server, item.tool) &&
          !(done && item.status === 'failed' && isRowWhenFailed(item.server, item.tool))
        ) {
          break
        }
        const raw = rawInputText(item.arguments)
        const own =
          done && item.server === SERVICE_NAME
            ? workflowToolStructured(
                kettuGatewayCallOf(`mcp__${SERVICE_NAME}__${item.tool}`, item.arguments)?.tool ??
                  item.tool,
                item.result?.structuredContent,
              )
            : undefined
        const entryId = this.tool(ctx, out, item.id, {
          title: t('codex.tool.mcp', { server: item.server, tool: item.tool }),
          toolKind: 'other',
          status: done ? toolStatus(item.status) : 'in_progress',
          ...(done ? { content: mcpContent(item) } : {}),
          ...(raw !== undefined ? { rawInput: raw } : {}),
          ...(own ? { structured: own } : {}),
        })
        if (!ctx.replaying && isSleepMcpTool(item.server, item.tool)) {
          out.effects.push({ kind: 'interruptibleWait', id: entryId, active: !done })
        }
        break
      }
      case 'dynamicToolCall': {
        const raw = rawInputText(item.arguments)
        const entryId = this.tool(ctx, out, item.id, {
          title: item.tool,
          toolKind: 'other',
          status: done ? toolStatus(item.status) : 'in_progress',
          ...(done ? { content: dynamicContent(item) } : {}),
          ...(raw !== undefined ? { rawInput: raw } : {}),
        })
        if (!ctx.replaying && isSleepToolName(item.tool)) {
          out.effects.push({ kind: 'interruptibleWait', id: entryId, active: !done })
        }
        break
      }
      case 'collabAgentToolCall': {
        const description = item.prompt ? oneLine(item.prompt) : ''
        const fallbackTitle = normalizeSubagentTitle(item.prompt)
        this.tool(ctx, out, item.id, {
          title: agentToolTitle(item.tool),
          toolKind: 'other',
          status: done ? toolStatus(item.status) : 'in_progress',
          ...(description ? { description } : {}),
        })
        for (const sessionId of item.receiverThreadIds) {
          if (threadId !== undefined && sessionId === threadId) continue
          const title = this.claimSubagentFallbackTitle(sessionId, fallbackTitle)
          out.effects.push({
            kind: 'subagent',
            sessionId,
            canCancel: true,
            ...(title ? { title } : {}),
            ...(item.tool === 'spawnAgent' && description ? { description } : {}),
          })
        }
        break
      }
      case 'subAgentActivity': {
        if (
          isReservedCodexTitle(item.agentPath) ||
          (threadId !== undefined && item.agentThreadId === threadId)
        ) {
          break
        }
        const title = this.claimSubagentFallbackTitle(
          item.agentThreadId,
          subagentPathTitle(item.agentPath),
        )
        out.effects.push({
          kind: 'subagent',
          sessionId: item.agentThreadId,
          canCancel: true,
          ...(title ? { title } : {}),
        })
        break
      }
      case 'webSearch':
        this.tool(ctx, out, item.id, {
          ...webSearchFacts(item),
          status: done ? 'completed' : 'in_progress',
        })
        break
      case 'imageView':
        this.tool(ctx, out, item.id, {
          title: t('codex.tool.viewImage', { path: item.path }),
          toolKind: 'read',
          status: done ? 'completed' : 'in_progress',
          locations: [{ path: item.path }],
        })
        break
      case 'imageGeneration': {
        const status = done
          ? item.failure && toolStatus(item.status) !== 'cancelled'
            ? 'failed'
            : toolStatus(item.status)
          : 'in_progress'
        this.tool(ctx, out, item.id, {
          title: t('codex.tool.generateImage'),
          toolKind: 'other',
          status,
          ...(item.revisedPrompt ? { description: oneLine(item.revisedPrompt) } : {}),
          ...(done ? { content: imageGenerationContent(item, status, ctx.now) } : {}),
          ...(done && item.savedPath ? { locations: [{ path: item.savedPath }] } : {}),
        })
        break
      }
      case 'contextCompaction':
        this.compaction(ctx, out, item.id, done)
        break
      case 'sleep':
        if (!ctx.replaying) {
          out.effects.push({ kind: 'interruptibleWait', id: `sleep:${item.id}`, active: !done })
        }
        break
      case 'enteredReviewMode':
      case 'exitedReviewMode':
        // The review's findings follow as an agent message of their own.
        break
      default:
        out.effects.push({
          kind: 'ignored',
          variant: `item ${(item as { type: string }).type}`,
          detail: 'not shown by Kettu',
        })
    }
  }

  private userMessage(ctx: MapperContext, out: MapperOutput, item: Item<'userMessage'>): void {
    ctx.scope.planId = null
    const text = item.content
      .flatMap((input) =>
        input.type === 'text' ? [withoutAhead(unwrapSubagentNotification(input.text))] : [],
      )
      .join('')
    const replies = parseReply(text)
    if (replies) {
      this.answeredQuestions(ctx, out, replies)
      return
    }
    const undeliveredId = parseUndeliveredQuestion(text)
    if (undeliveredId) {
      const id = findToolEntryId(ctx, undeliveredId)
      if (id && ctx.thread.byId[id]?.kind === 'tool') {
        out.patches.push({ op: 'entry.update', id, changes: { permissionResult: 'withdrawn' } })
      }
      return
    }
    const id = messageEntryId(ctx, 'user', item.id) ?? ctx.nextId()
    let content: UserContent[] = []
    for (const input of item.content)
      content = [...content, ...replayedInput(input, id, content, out)]
    if (content.length === 0 && item.content.length > 0) return
    addEntry(ctx, out, { kind: 'user', id, content })
  }

  /** A question the agent asked without waiting: a finished step, which a card may answer. */
  private askedQuestion(ctx: MapperContext, out: MapperOutput, item: AsyncQuestionItem): void {
    const first = item.questions[0]!.title
    this.tool(ctx, out, item.id, {
      title: first,
      toolKind: 'other',
      status: 'completed',
      question: first,
      content: [{ type: 'markdown', markdown: questionsMarkdown(item.questions) }],
    })
  }

  /** The reply to questions is no message of the user's; it settles the steps that asked them. */
  private answeredQuestions(
    ctx: MapperContext,
    out: MapperOutput,
    replies: readonly QuestionReply[],
  ): void {
    const byItem = new Map<string, QuestionReply[]>()
    for (const reply of replies)
      byItem.set(reply.itemId, [...(byItem.get(reply.itemId) ?? []), reply])
    for (const [itemId, answers] of byItem) {
      const id = findToolEntryId(ctx, itemId)
      if (!id || ctx.thread.byId[id]?.kind !== 'tool') continue
      out.patches.push({
        op: 'entry.update',
        id,
        changes: {
          permissionResult: {
            optionId: ANSWERS_OPTION,
            kind: 'allow_once',
            questions: answers.map(({ question, answer }) => ({
              question,
              answered: true,
              answer,
            })),
          },
        },
      })
    }
  }

  private messageThinkingOf(itemId: string): AgentMessageThinking {
    let state = this.messageThinking.get(itemId)
    if (!state) {
      state = {
        parser: new LeadingThinkingStream(),
        thoughtId: null,
        thoughtDone: false,
        streamedThought: '',
        bodyId: null,
        bodyStreaming: false,
        streamedBody: '',
      }
      this.messageThinking.set(itemId, state)
    }
    return state
  }

  private applyThinkingChunk(
    ctx: MapperContext,
    out: MapperOutput,
    itemId: string,
    state: AgentMessageThinking,
    chunk: LeadingThinkingChunk,
  ): void {
    if (chunk.thoughtDelta !== '') {
      state.streamedThought += chunk.thoughtDelta
      if (state.thoughtId === null) {
        const id = messageEntryId(ctx, 'thought', itemId, { preferSuffix: true }) ?? ctx.nextId()
        const streaming = !ctx.replaying && !chunk.thoughtDone
        state.thoughtId = id
        state.thoughtDone = !streaming
        addEntry(ctx, out, { kind: 'thought', id, markdown: chunk.thoughtDelta, streaming })
        if (streaming) ctx.scope.thoughts.set(id, ctx.now)
      } else {
        out.patches.push({ op: 'entry.appendText', id: state.thoughtId, text: chunk.thoughtDelta })
        if (chunk.thoughtDone && !state.thoughtDone) {
          this.closePart(ctx, out, state.thoughtId)
          state.thoughtDone = true
        }
      }
    } else if (chunk.thoughtDone && state.thoughtId !== null && !state.thoughtDone) {
      this.closePart(ctx, out, state.thoughtId)
      state.thoughtDone = true
    }

    if (chunk.bodyDelta !== '') {
      state.streamedBody += chunk.bodyDelta
      if (state.bodyId !== null) {
        out.patches.push({ op: 'entry.appendText', id: state.bodyId, text: chunk.bodyDelta })
        return
      }
      const existingId = findMessageEntryId(ctx, 'agent', itemId)
      if (existingId && ctx.thread.byId[existingId]?.kind === 'agent') {
        state.bodyId = existingId
        state.bodyStreaming = ctx.thread.byId[existingId].streaming
        out.patches.push({ op: 'entry.appendText', id: existingId, text: chunk.bodyDelta })
        return
      }
      const id = messageEntryId(ctx, 'agent', itemId) ?? ctx.nextId()
      const streaming = !ctx.replaying
      state.bodyId = id
      state.bodyStreaming = streaming
      addEntry(ctx, out, {
        kind: 'agent',
        id,
        markdown: chunk.bodyDelta,
        attachments: [],
        streaming,
        ...(ctx.replaying ? {} : { at: ctx.now }),
      })
    }
  }

  private message(
    ctx: MapperContext,
    out: MapperOutput,
    itemId: string,
    text: string,
    done: boolean,
  ): void {
    if (!done) {
      if (text !== '') this.appendMessage(ctx, out, itemId, text)
      return
    }

    const state = this.messageThinking.get(itemId)
    if (state) {
      this.messageThinking.delete(itemId)
      this.applyThinkingChunk(ctx, out, itemId, state, state.parser.finish())
      const parsed = text !== '' ? splitLeadingThinking(text) : null

      if (state.thoughtId !== null) {
        if (!state.thoughtDone) {
          this.closePart(ctx, out, state.thoughtId)
          state.thoughtDone = true
        }
        if (parsed && parsed.thought !== null && parsed.thought !== state.streamedThought) {
          out.patches.push({
            op: 'entry.update',
            id: state.thoughtId,
            changes: { markdown: parsed.thought },
          })
        }
      } else if (parsed && parsed.thought !== null) {
        const id = messageEntryId(ctx, 'thought', itemId, { preferSuffix: true }) ?? ctx.nextId()
        addEntry(ctx, out, { kind: 'thought', id, markdown: parsed.thought, streaming: false })
      }

      const existingId = state.bodyId ?? findMessageEntryId(ctx, 'agent', itemId)
      if (existingId !== null) {
        const changes: EntryChanges = {}
        if (parsed && parsed.body !== '' && parsed.body !== state.streamedBody) {
          Object.assign(changes, { markdown: parsed.body })
        }
        const existing = ctx.thread.byId[existingId]
        if (state.bodyStreaming || (existing?.kind === 'agent' && existing.streaming)) {
          Object.assign(changes, { streaming: false })
        }
        if (Object.keys(changes).length > 0) {
          out.patches.push({ op: 'entry.update', id: existingId, changes })
        }
      } else if (parsed && parsed.body !== '') {
        const id = messageEntryId(ctx, 'agent', itemId) ?? ctx.nextId()
        addEntry(ctx, out, {
          kind: 'agent',
          id,
          markdown: parsed.body,
          attachments: [],
          streaming: false,
          ...(ctx.replaying ? {} : { at: ctx.now }),
        })
      }
      return
    }

    // Not streamed through deltas: a replay or a completed item arriving directly.
    if (text === '') {
      const existingId = findMessageEntryId(ctx, 'agent', itemId)
      const existing = existingId ? ctx.thread.byId[existingId] : undefined
      if (existingId && existing?.kind === 'agent' && existing.streaming) {
        out.patches.push({ op: 'entry.update', id: existingId, changes: { streaming: false } })
      }
      return
    }
    const parsed = splitLeadingThinking(text)
    if (parsed.thought !== null) {
      const existingThoughtId = findMessageEntryId(ctx, 'thought', itemId)
      const existingThought = existingThoughtId ? ctx.thread.byId[existingThoughtId] : undefined
      if (existingThoughtId && existingThought?.kind === 'thought') {
        const changes: EntryChanges = {}
        if (existingThought.markdown !== parsed.thought) {
          Object.assign(changes, { markdown: parsed.thought })
        }
        if (existingThought.streaming) Object.assign(changes, { streaming: false })
        if (Object.keys(changes).length > 0) {
          out.patches.push({ op: 'entry.update', id: existingThoughtId, changes })
        }
      } else {
        const id = messageEntryId(ctx, 'thought', itemId, { preferSuffix: true }) ?? ctx.nextId()
        addEntry(ctx, out, { kind: 'thought', id, markdown: parsed.thought, streaming: false })
      }
    }
    const existingId = findMessageEntryId(ctx, 'agent', itemId)
    const existing = existingId ? ctx.thread.byId[existingId] : undefined
    if (existingId && existing?.kind === 'agent') {
      const changes: EntryChanges = {}
      if (parsed.body !== '' && existing.markdown !== parsed.body) {
        Object.assign(changes, { markdown: parsed.body })
      }
      if (existing.streaming) Object.assign(changes, { streaming: false })
      if (Object.keys(changes).length > 0) {
        out.patches.push({ op: 'entry.update', id: existingId, changes })
      }
      return
    }
    if (parsed.body === '') return
    const id = messageEntryId(ctx, 'agent', itemId) ?? ctx.nextId()
    addEntry(ctx, out, {
      kind: 'agent',
      id,
      markdown: parsed.body,
      attachments: [],
      streaming: false,
      ...(ctx.replaying ? {} : { at: ctx.now }),
    })
  }

  private appendMessage(
    ctx: MapperContext,
    out: MapperOutput,
    itemId: string,
    delta: string,
  ): void {
    if (!delta) return
    const state = this.messageThinkingOf(itemId)
    this.applyThinkingChunk(ctx, out, itemId, state, state.parser.push(delta))
  }

  /**
   * A plan Codex proposes in plan mode, as a plan to approve, numbered among the session's plans;
   * the connection asks once its turn has ended. It shows once it has text.
   */
  private proposedPlan(
    ctx: MapperContext,
    out: MapperOutput,
    itemId: string,
    text: string,
    done: boolean,
  ): void {
    const existingId = findActiveToolEntryId(ctx, itemId)
    const existing = existingId ? ctx.thread.byId[existingId] : undefined
    const status = done ? 'completed' : 'in_progress'
    if (existing?.kind === 'tool') {
      const markdown = text !== '' ? text : planMarkdown(existing)
      this.tool(ctx, out, itemId, { status, content: [{ type: 'markdown', markdown }] })
      return
    }
    if (text === '') return
    const id = toolEntryId(ctx, itemId)
    this.tool(ctx, out, itemId, {
      title: t('codex.plan.title'),
      toolKind: 'switch_mode',
      status,
      content: [{ type: 'markdown', markdown: text }],
      planVersion: planRevision(ctx.thread, id).version,
    })
  }

  private appendPlan(ctx: MapperContext, out: MapperOutput, itemId: string, delta: string): void {
    if (!delta) return
    const existingId = findActiveToolEntryId(ctx, itemId)
    const existing = existingId ? ctx.thread.byId[existingId] : undefined
    const text = existing?.kind === 'tool' ? planMarkdown(existing) + delta : delta
    this.proposedPlan(ctx, out, itemId, text, false)
  }

  private reasoning(
    ctx: MapperContext,
    out: MapperOutput,
    item: Item<'reasoning'>,
    done: boolean,
  ): void {
    const texts = (item.summary.length > 0 ? item.summary : item.content).filter((t) => t !== '')
    const state = this.reasoningParts.get(item.id)
    if (state && state.ids.length > 0) {
      if (!done) return
      this.closePart(ctx, out, state.ids[state.ids.length - 1]!)
      if (texts.length === state.ids.length) {
        texts.forEach((text, i) => {
          const id = state.ids[i]!
          const existing = ctx.thread.byId[id]
          if (existing?.kind === 'thought' && existing.markdown !== text) {
            out.patches.push({ op: 'entry.update', id, changes: { markdown: text } })
          }
        })
      }
    } else {
      // Not streamed here: a replay, or an item that started with its text. Codex starts some
      // that stay empty, and a thought shows once it has text.
      const streaming = !ctx.replaying && !done
      const ids: string[] = []
      texts.forEach((text, i) => {
        const id = this.partId(ctx, item.id, i)
        ids.push(id)
        const existing = ctx.thread.byId[id]
        if (existing?.kind === 'thought') {
          if (!done) return
          const changes: EntryChanges = { streaming: false }
          if (existing.markdown !== text) Object.assign(changes, { markdown: text })
          out.patches.push({ op: 'entry.update', id, changes })
          return
        }
        addEntry(ctx, out, { kind: 'thought', id, markdown: text, streaming })
        if (streaming) ctx.scope.thoughts.set(id, ctx.now)
      })
      if (!done && ids.length > 0) {
        this.reasoningParts.set(item.id, { ids, key: null, announced: false })
        return
      }
    }
    this.reasoningParts.delete(item.id)
    this.summarized.delete(item.id)
  }

  private partsOf(itemId: string): ReasoningParts {
    let state = this.reasoningParts.get(itemId)
    if (!state) {
      state = { ids: [], key: null, announced: false }
      this.reasoningParts.set(itemId, state)
    }
    return state
  }

  /** The first part keeps the item's entry id, so a thought of one part keeps the id it always had. */
  private partId(ctx: MapperContext, itemId: string, n: number): string {
    const base = messageEntryId(ctx, 'thought', itemId) ?? ctx.nextId()
    if (n === 0) return base
    const id = `${base}#part${n}`
    ctx.scope?.claimed?.add(id)
    return id
  }

  private closePart(ctx: MapperContext, out: MapperOutput, id: string): void {
    const startedAt = ctx.scope.thoughts.get(id)
    ctx.scope.thoughts.delete(id)
    const changes: EntryChanges = { streaming: false }
    if (startedAt !== undefined) {
      Object.assign(changes, { durationMs: Math.max(0, ctx.now - startedAt) })
    }
    out.patches.push({ op: 'entry.update', id, changes })
  }

  /** Text of the part `key` names: it goes to the thought of that part, or starts one. */
  private appendThought(
    ctx: MapperContext,
    out: MapperOutput,
    itemId: string,
    key: string,
    delta: unknown,
  ): void {
    if (typeof delta !== 'string' || delta === '') return
    const state = this.partsOf(itemId)
    const last = state.ids[state.ids.length - 1]
    if (last !== undefined && !state.announced && state.key === key) {
      out.patches.push({ op: 'entry.appendText', id: last, text: delta })
      return
    }
    if (last !== undefined) this.closePart(ctx, out, last)
    const id = this.partId(ctx, itemId, state.ids.length)
    state.ids.push(id)
    state.key = key
    state.announced = false
    addEntry(ctx, out, { kind: 'thought', id, markdown: delta, streaming: !ctx.replaying })
    if (!ctx.replaying) ctx.scope.thoughts.set(id, ctx.now)
  }

  private command(
    ctx: MapperContext,
    out: MapperOutput,
    item: Item<'commandExecution'>,
    done: boolean,
  ): void {
    const facts = commandFacts(item.command, item.cwd, item.commandActions)
    const changes: ToolChanges = {
      ...facts,
      status: done ? toolStatus(item.status) : 'in_progress',
    }
    if (done) {
      const printed = item.aggregatedOutput ?? this.outputs.get(item.id) ?? ''
      this.outputs.delete(item.id)
      // codex-acp showed no output for a file Codex read, only the read.
      if (printed !== '' && facts.toolKind !== 'read') {
        changes.content = [{ type: 'markdown', markdown: fenced(cut(toLf(printed))) }]
      }
    }
    this.tool(ctx, out, item.id, changes)
  }

  private appendOutput(ctx: MapperContext, out: MapperOutput, itemId: string, delta: string): void {
    if (!delta) return
    const normalized = toLf(delta)
    const printed = cut((this.outputs.get(itemId) ?? '') + normalized)
    this.outputs.set(itemId, printed)
    const entryId = findActiveToolEntryId(ctx, itemId)
    const entry = entryId ? ctx.thread.byId[entryId] : undefined
    if (entry?.kind !== 'tool' || entry.toolKind === 'read') return
    // 仅下发本次增量片段，由新客户端本地维护 64 KiB 围栏尾窗，避免每块重发整段输出。
    out.patches.push({
      op: 'entry.appendOutput',
      id: entry.id,
      text: trimToolOutputDelta(normalized),
    })
  }

  /** Adds or updates the tool entry of item `itemId`; returns its entry id. */
  tool(ctx: MapperContext, out: MapperOutput, itemId: string, changes: ToolChanges): string {
    const id = toolEntryId(ctx, itemId)
    const existing = ctx.thread.byId[id]
    if (existing?.kind === 'tool') {
      const next: ToolChanges = {}
      for (const [key, value] of Object.entries(changes) as [keyof ToolChanges, unknown][]) {
        if (JSON.stringify(existing[key]) !== JSON.stringify(value)) {
          ;(next as Record<string, unknown>)[key] = value
        }
      }
      if (Object.keys(next).length > 0) {
        out.patches.push({ op: 'entry.update', id, changes: next as EntryChanges })
      }
      toolEffects(out, itemId, id, existing.status, { ...existing, ...next })
      return id
    }
    const entry: ToolEntry = {
      kind: 'tool',
      id,
      title: changes.title ?? t('content.toolCall'),
      toolKind: changes.toolKind ?? 'other',
      status: changes.status ?? 'pending',
      content: changes.content ?? [],
      locations: changes.locations ?? [],
      permission: null,
      permissionResult: null,
      ...(changes.rawInput !== undefined ? { rawInput: changes.rawInput } : {}),
      ...(changes.description !== undefined ? { description: changes.description } : {}),
      ...(changes.question !== undefined ? { question: changes.question } : {}),
      ...(changes.planVersion !== undefined ? { planVersion: changes.planVersion } : {}),
      ...(changes.elicitation !== undefined ? { elicitation: changes.elicitation } : {}),
      ...(changes.structured !== undefined ? { structured: changes.structured } : {}),
    }
    addEntry(ctx, out, entry)
    toolEffects(out, itemId, id, null, entry)
    return id
  }

  private updateTool(
    ctx: MapperContext,
    out: MapperOutput,
    itemId: string,
    changes: ToolChanges,
  ): void {
    if (!findActiveToolEntryId(ctx, itemId)) return
    this.tool(ctx, out, itemId, changes)
  }

  private plan(ctx: MapperContext, out: MapperOutput, steps: readonly TurnPlanStep[]): void {
    const items: PlanItem[] = steps.map((step) => ({
      content: step.step,
      priority: 'medium',
      status:
        step.status === 'completed'
          ? 'completed'
          : step.status === 'inProgress'
            ? 'in_progress'
            : 'pending',
    }))
    const current = ctx.scope.planId ? ctx.thread.byId[ctx.scope.planId] : undefined
    if (current?.kind === 'plan') {
      out.patches.push({ op: 'entry.update', id: current.id, changes: { items } })
      return
    }
    const id = ctx.nextId()
    ctx.scope.planId = id
    addEntry(ctx, out, { kind: 'plan', id, items })
  }

  private compaction(ctx: MapperContext, out: MapperOutput, itemId: string, done: boolean): void {
    const id = compactionEntryId(ctx, itemId)
    const existing = ctx.thread.byId[id]
    const status = done ? 'completed' : 'in_progress'
    if (existing?.kind === 'compaction') {
      if (existing.status !== status) {
        out.patches.push({ op: 'entry.update', id, changes: { status } })
      }
      return
    }
    addEntry(ctx, out, { kind: 'compaction', id, status, summary: '' })
  }

  /**
   * Times each request for its speed, from when it went out to its token usage. It went out with
   * the user's message, the end of the request before it, or the last of that request's tools to
   * complete after it. A tool that completes while a request is still running (Codex runs a call
   * as soon as the model has written it, and reports the request's usage only when its stream
   * ends) belongs to that request and does not move its start.
   */
  private timeOutput(
    ctx: MapperContext,
    out: MapperOutput,
    method: string,
    p: Record<string, unknown>,
  ): void {
    switch (method) {
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.firstOutputAt ??= ctx.now
        if (method.startsWith('item/reasoning/')) this.reasoned = true
        return
      case 'item/started': {
        // Any item the model writes, a tool call or hidden reasoning included, is its first output.
        const type = (p.item as ThreadItem | undefined)?.type
        if (type !== undefined && type !== 'userMessage' && type !== 'subAgentActivity') {
          this.firstOutputAt ??= ctx.now
          if (type === 'reasoning') this.reasoned = true
        }
        return
      }
      case 'item/completed': {
        const type = (p.item as ThreadItem | undefined)?.type
        if (type === 'agentMessage' || type === 'reasoning' || type === 'plan') return
        if (this.firstOutputAt === null) this.sentAt = ctx.now
        return
      }
      case 'thread/tokenUsage/updated': {
        const { last: told, total } = (p.tokenUsage ?? {}) as Partial<ThreadTokenUsage>
        // Only a new request moves these. Not every provider sums them up.
        const id = total ? total.inputTokens + total.outputTokens : 0
        const again = id > 0 && id === this.reported && (told?.inputTokens || told?.outputTokens)
        if (id > 0) this.reported = id
        // A repeat tells of a next request that was cut off. One that has yet to write goes on.
        if (again && this.firstOutputAt === null) return
        const last = again ? undefined : told
        const firstOutputAt = this.firstOutputAt
        const sentAt = latestTime(this.sentAt, ctx.thread.session.turnStartedAt)
        const reasoned = this.reasoned
        this.firstOutputAt = null
        this.reasoned = false
        this.sentAt = ctx.now
        // A compaction reports a total with no input or output.
        if (!last || ctx.cancelling || (last.inputTokens === 0 && last.outputTokens === 0)) return
        const hidden = reasoned ? 0 : last.reasoningOutputTokens
        const sample = timeRequest(last.outputTokens, sentAt, firstOutputAt, ctx.now, hidden)
        const session = ctx.thread.session
        const speed = sample && addSpeedSample(session.speed, sample, session.turnStartedAt)
        // Codex counts the cached and cache-written input in its input.
        const lastRequest = {
          ...(id > 0 ? { id } : {}),
          at: sentAt ?? ctx.now,
          input: Math.max(
            0,
            last.inputTokens - last.cachedInputTokens - last.cacheWriteInputTokens,
          ),
          cacheRead: last.cachedInputTokens,
          cacheWrite: last.cacheWriteInputTokens,
          output: last.outputTokens,
          ms: sentAt === null ? null : ctx.now - sentAt,
        }
        out.patches.push({
          op: 'session.update',
          changes: { ...(speed ? { speed } : {}), lastRequest },
        })
        return
      }
    }
  }

  private usage(ctx: MapperContext, out: MapperOutput, usage: ThreadTokenUsage): void {
    const { last } = usage
    // A compaction reports a total with no input or output; leave context and cache untouched.
    if (!last || (last.inputTokens === 0 && last.outputTokens === 0)) return
    const previous = ctx.thread.session.usage
    const used = last.totalTokens
    if (used === 0 && previous?.pending) return
    const request = !ctx.replaying && !ctx.cancelling && used !== previous?.used
    const cache = request
      ? { lastRequestAt: ctx.now, ttl: previous?.cache?.ttl ?? null }
      : previous?.cache
    const size = usage.modelContextWindow ?? previous?.size ?? 0
    const autoCompactWindow =
      this.autoCompactLimit !== null && size > 0 && this.autoCompactLimit < size
        ? this.autoCompactLimit
        : undefined
    out.patches.push({
      op: 'session.update',
      changes: {
        usage: {
          used,
          size,
          ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
          cost: previous?.cost ?? null,
          tokens: previous?.tokens ?? null,
          ...(cache ? { cache } : {}),
        },
      },
    })
    if (request) out.effects.push({ kind: 'request' })
  }

  private title(ctx: MapperContext, out: MapperOutput, title: string | null): void {
    const cleaned = title === null ? null : cleanCodexTitle(title)
    if (cleaned === '') return
    // Never clear an already-titled session on null thread-name notifications from Codex.
    if (cleaned === null && ctx.thread.session.title !== null) return
    // Ignore Codex internal multi-agent root node names so they never overwrite session titles.
    if (cleaned !== null && isReservedCodexTitle(cleaned)) return
    // A repeat of the first message is no title: the cut first line stays until a real one comes.
    if (cleaned !== null && repeatsFirstMessage(cleaned, firstUserMessage(ctx.thread))) return
    out.patches.push({ op: 'session.update', changes: { title: cleaned, updatedAt: ctx.now } })
    out.effects.push({ kind: 'title', title: cleaned })
  }
}

const SUBAGENT_TITLE_LIMIT = 80
const CODEX_RESERVED_ROOT_TITLE = /^[/\\]*root[/\\]*$/i

/** Strips Kettu preambles and `<subagent_notification>` envelopes from raw Codex title text. */
export function cleanCodexTitle(raw: string): string {
  return titleWithoutAhead(
    unwrapSubagentNotification(titleWithoutAhead(unwrapSubagentNotification(raw))),
  ).trim()
}

/** Whether a raw Codex title or agent path names only its internal `/root` multi-agent node. */
export function isReservedCodexTitle(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false
  const cleaned = cleanCodexTitle(raw)
  return cleaned !== '' && CODEX_RESERVED_ROOT_TITLE.test(cleaned)
}

/** Collapses a raw subagent label or prompt snippet into a concise single-line title. */
export function normalizeSubagentTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = cleanCodexTitle(raw).replace(/\s+/g, ' ').trim()
  if (cleaned === '' || isReservedCodexTitle(cleaned)) return null
  const chars = [...cleaned]
  return chars.length > SUBAGENT_TITLE_LIMIT
    ? `${chars.slice(0, SUBAGENT_TITLE_LIMIT).join('').trimEnd()}…`
    : cleaned
}

/** Extracts a concise fallback title from a Codex subagent path such as `/root/scout`. */
export function subagentPathTitle(agentPath: string | null | undefined): string | null {
  if (typeof agentPath !== 'string') return null
  const segments = agentPath
    .split(/[/\\]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  const leaf = segments.at(-1)
  return leaf ? normalizeSubagentTitle(leaf) : null
}

function oneLine(text: string): string {
  const line = [...text.replace(/\s+/g, ' ').trim()]
  return line.length > 200 ? `${line.slice(0, 200).join('').trimEnd()}…` : line.join('')
}

const DATA_URL = /^data:([^;,]+);base64,([\s\S]+)$/

/** One input of a replayed user message as the content a sent message holds. */
function replayedInput(
  input: UserInput,
  entryId: string,
  existing: readonly UserContent[],
  out: MapperOutput,
): UserContent[] {
  switch (input.type) {
    case 'text': {
      const text = withoutAhead(unwrapSubagentNotification(input.text))
      // A text block holding only Kettu's wire-only preamble adds no user bubble content.
      if (text === '' && input.text !== '') return []
      return parseReplayedText(text, entryId, existing, out) ?? [{ type: 'text', text }]
    }
    case 'image': {
      const data = 'url' in input ? DATA_URL.exec(input.url) : null
      if (data && data[1]!.startsWith('image/')) {
        return (
          replayedBlock(
            { type: 'image', mimeType: data[1]!, data: data[2]! },
            entryId,
            existing,
            out,
          ) ?? []
        )
      }
      const ref: ContentRef =
        'url' in input
          ? { kind: 'link', uri: input.url, name: input.url }
          : { kind: 'unsupported', label: t('content.unknown') }
      return [{ type: 'ref', ref }]
    }
    case 'localImage':
    case 'mention': {
      const uri = `file://${input.path}`
      const name = input.type === 'mention' ? input.name : path.basename(input.path)
      return (
        replayedBlock({ type: 'resource_link', uri, name }, entryId, existing, out) ?? [
          { type: 'ref', ref: { kind: 'link', uri, name } },
        ]
      )
    }
    default:
      return [{ type: 'ref', ref: { kind: 'unsupported', label: input.type } }]
  }
}

const SIGN_IN_ERROR =
  /\b(?:token_revoked|token_expired|token_invalidated|refresh_token_(?:reused|expired|invalidated)|invalid_grant)\b|\b401 Unauthorized\b/i

/** Codex's HTTP status for a failed request, when it names one. */
export function turnErrorStatus(error: TurnError | null): number | undefined {
  const info = error?.codexErrorInfo
  if (typeof info !== 'object' || info === null || Array.isArray(info)) return undefined
  const status = (Object.values(info)[0] as { httpStatusCode?: unknown } | undefined)
    ?.httpStatusCode
  return typeof status === 'number' ? status : undefined
}

/**
 * Whether the request failed for the sign-in, which no retry gets past. `ownSignIn`: the thread
 * runs on Codex's own, so the error's text counts too; a provider's may be about its key.
 */
export function isSignInError(error: TurnError | null, ownSignIn: boolean): boolean {
  if (!error) return false
  if (error.codexErrorInfo === 'unauthorized' || turnErrorStatus(error) === 401) return true
  return ownSignIn && SIGN_IN_ERROR.test(`${error.message} ${error.additionalDetails ?? ''}`)
}

/** Codex's notice that it lost the model's stream and asks again, as "Reconnecting... 2/5". */
export function streamRetryEffect(error: TurnError | null | undefined, now: number): MapperEffect {
  const notice = error?.message ?? ''
  const count = /^Reconnecting\.\.\. (\d+)\/(\d+)$/.exec(notice.trim())
  const cleaned = sanitizeModelRetryError(error?.additionalDetails || (count ? '' : notice))
  return {
    kind: 'modelRetry',
    ...(count ? { attempt: Number(count[1]), maxAttempts: Number(count[2]) } : {}),
    ...(cleaned ? { error: cleaned } : {}),
    observedAt: now,
  }
}

/** The subagent state a child thread's turn reports to its parent. */
export function childTurnEffect(
  childId: string,
  turn: { status: string; error: { message: string } | null } | null,
  tokens: TokenTotals | null,
  model?: string | null,
): MapperEffect {
  if (!turn) return { kind: 'subagent', sessionId: childId, state: { kind: 'running' } }
  const stopReason =
    turn.status === 'interrupted' ? 'cancelled' : turn.status === 'failed' ? 'error' : 'end_turn'
  return {
    kind: 'subagent',
    sessionId: childId,
    state: {
      kind: 'idle',
      stopReason,
      error:
        turn.status === 'failed'
          ? { message: turn.error?.message ?? t('session.subagent.failed') }
          : null,
      tokens,
      ...(tokens && model ? { model } : {}),
    },
  }
}
