// Computes active Codex context usage aligned with codex-rs's internal compaction accounting
// (`ContextManager::get_total_token_usage` in codex-rs/core/src/context_manager/history.rs).
//
// `codex app-server` only emits raw server-reported `last_token_usage.total_tokens` in
// `thread/tokenUsage/updated`, omitting:
// 1. Historical encrypted reasoning items before the latest user turn boundary when
//    `last_usage_includes_reasoning` is not true.
// 2. Unreported history items appended after the last model-generated output covered by server
//    usage (especially large tool call outputs before the next model request completes).

import { stat } from 'node:fs/promises'
import { findCodexRollout } from '../model-requests/codex'
import {
  eachLine,
  fileSource,
  resumeOffset,
  tailHash,
  TooLargeError,
  zstdSource,
  type ByteSource,
} from '../usage/lines'

const DEFAULT_FUNCTION_NAMESPACE = 'default'
const RESIZED_IMAGE_BYTES_ESTIMATE = 7373
const SUMMARY_PREFIX =
  'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\n'

const CONTEXTUAL_USER_PREFIXES = [
  '# agents.md instructions for ',
  '<instructions>',
  '<user_instructions>',
  '<environment_context>',
  '<environments>',
  '<additional_context>',
  '<agent_message_board>',
  '<skill>',
  '<user_shell_command>',
  '<turn_aborted>',
  '<subagent_notification>',
  '<internal_context>',
  '<recommended_plugins>',
  '<permissions instructions>',
]

const INTER_AGENT_ASSISTANT_PREFIXES = ['<subagent_notification>', '<inter_agent_communication>']

type Rec = Record<string, unknown>

function asRecord(value: unknown): Rec | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function jsonBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value)
    return serialized ? utf8Bytes(serialized) : 0
  } catch {
    return 0
  }
}

/** Matches `approx_tokens_from_byte_count_i64` (ceiling division by 4 bytes/token). */
export function approxTokensFromByteCount(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0
  return Math.ceil(bytes / 4)
}

/** Matches `estimate_reasoning_length` in codex-rs/core/src/context_manager/history.rs. */
export function estimateReasoningBytes(encodedLen: number): number {
  if (!Number.isFinite(encodedLen) || encodedLen <= 0) return 0
  return Math.max(0, Math.floor((encodedLen * 3) / 4) - 650)
}

/** Matches `estimate_encrypted_function_output_length` in codex-rs. */
export function estimateEncryptedOutputBytes(encodedLen: number): number {
  if (!Number.isFinite(encodedLen) || encodedLen <= 0) return 0
  return Math.ceil((encodedLen * 9) / 16)
}

/** Matches `estimate_compaction_content_length` in codex-rs/protocol/src/protocol.rs. */
export function estimateCompactionBytes(encodedLen: number): number {
  if (!Number.isFinite(encodedLen) || encodedLen <= 0) return 0
  return Math.ceil(encodedLen / 3)
}

function estimateFunctionOutputBodyBytes(output: unknown): number {
  if (typeof output === 'string') return utf8Bytes(output)
  if (Array.isArray(output)) {
    let total = 0
    for (const part of output) {
      const rec = asRecord(part)
      if (!rec) continue
      const type = asString(rec.type)
      if (type === 'input_text') {
        const text = asString(rec.text)
        if (text) total += utf8Bytes(text)
      } else if (type === 'input_image') {
        total += RESIZED_IMAGE_BYTES_ESTIMATE
      } else if (type === 'encrypted_content') {
        const enc = asString(rec.encrypted_content)
        if (enc) total += estimateEncryptedOutputBytes(enc.length)
      }
    }
    return total
  }
  const rec = asRecord(output)
  if (rec && 'body' in rec) return estimateFunctionOutputBodyBytes(rec.body)
  return 0
}

/** Matches `estimate_response_item_model_visible_bytes` in codex-rs. */
export function estimateResponseItemBytes(item: Rec): number {
  const type = asString(item.type)
  switch (type) {
    case 'message': {
      const content = Array.isArray(item.content) ? item.content : []
      let total = 0
      for (const part of content) {
        const rec = asRecord(part)
        if (!rec) continue
        const partType = asString(rec.type)
        if (partType === 'input_text' || partType === 'output_text') {
          const text = asString(rec.text)
          if (text) total += utf8Bytes(text)
        } else if (partType === 'input_image') {
          total += RESIZED_IMAGE_BYTES_ESTIMATE
        }
      }
      return total
    }
    case 'agent_message': {
      let total = utf8Bytes(asString(item.author) ?? '') + utf8Bytes(asString(item.recipient) ?? '')
      const content = Array.isArray(item.content) ? item.content : []
      for (const part of content) {
        const rec = asRecord(part)
        if (!rec) continue
        const partType = asString(rec.type)
        if (partType === 'input_text') {
          const text = asString(rec.text)
          if (text) total += utf8Bytes(text)
        } else if (partType === 'encrypted_content') {
          const enc = asString(rec.encrypted_content)
          if (enc) total += estimateEncryptedOutputBytes(enc.length)
        }
      }
      return total
    }
    case 'reasoning': {
      const enc = asString(item.encrypted_content)
      return enc ? estimateReasoningBytes(enc.length) : 0
    }
    case 'compaction':
    case 'context_compaction': {
      const enc = asString(item.encrypted_content)
      return enc ? estimateCompactionBytes(enc.length) : 0
    }
    case 'function_call': {
      const name = asString(item.name) ?? ''
      const namespace = asString(item.namespace) ?? DEFAULT_FUNCTION_NAMESPACE
      const args = asString(item.arguments) ?? ''
      return utf8Bytes(name) + utf8Bytes(namespace) + utf8Bytes(args)
    }
    case 'custom_tool_call': {
      const name = asString(item.name) ?? ''
      const namespace = asString(item.namespace) ?? DEFAULT_FUNCTION_NAMESPACE
      const input = asString(item.input) ?? ''
      return utf8Bytes(name) + utf8Bytes(namespace) + utf8Bytes(input)
    }
    case 'function_call_output': {
      return (
        estimateFunctionOutputBodyBytes(item.output) +
        utf8Bytes(asString(item.call_id) ?? '') +
        utf8Bytes(asString(item.name) ?? '') +
        utf8Bytes(asString(item.namespace) ?? '')
      )
    }
    case 'custom_tool_call_output': {
      return (
        estimateFunctionOutputBodyBytes(item.output) +
        utf8Bytes(asString(item.call_id) ?? '') +
        utf8Bytes(asString(item.name) ?? '')
      )
    }
    case 'additional_tools':
      return item.tools !== undefined ? jsonBytes(item.tools) : 0
    case 'tool_search_call':
      return item.arguments !== undefined ? jsonBytes(item.arguments) : 0
    case 'tool_search_output':
      return item.tools !== undefined ? jsonBytes(item.tools) : 0
    case 'local_shell_call':
      return item.action !== undefined ? jsonBytes(item.action) : 0
    case 'web_search_call':
      return item.action !== undefined && item.action !== null ? jsonBytes(item.action) : 0
    case 'image_generation_call': {
      const prompt = asString(item.revised_prompt) ?? ''
      const result = asString(item.result) ?? ''
      return utf8Bytes(prompt) + (result.length > 0 ? RESIZED_IMAGE_BYTES_ESTIMATE : 0)
    }
    default:
      return 0
  }
}

export function estimateResponseItemTokens(item: Rec): number {
  return approxTokensFromByteCount(estimateResponseItemBytes(item))
}

/** Matches `is_model_generated_item` in codex-rs/core/src/context_manager/history.rs. */
export function isModelGeneratedItem(item: Rec): boolean {
  const type = asString(item.type)
  if (type === 'message') return asString(item.role) === 'assistant'
  return (
    type === 'reasoning' ||
    type === 'function_call' ||
    type === 'tool_search_call' ||
    type === 'web_search_call' ||
    type === 'image_generation_call' ||
    type === 'custom_tool_call' ||
    type === 'local_shell_call' ||
    type === 'compaction' ||
    type === 'context_compaction'
  )
}

export function isContextualUserText(text: string): boolean {
  const lower = text.trimStart().toLowerCase()
  return CONTEXTUAL_USER_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

function isInterAgentAssistantText(text: string): boolean {
  const lower = text.trimStart().toLowerCase()
  return INTER_AGENT_ASSISTANT_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

/** Matches `is_instruction_turn_boundary` / `is_user_turn_boundary` in codex-rs. */
export function isInstructionTurnBoundary(item: Rec): boolean {
  const type = asString(item.type)
  if (type === 'agent_message') return true
  if (type !== 'message') return false
  const role = asString(item.role)
  const content = Array.isArray(item.content) ? item.content : []
  if (role === 'user') {
    for (const part of content) {
      const rec = asRecord(part)
      if (!rec || asString(rec.type) !== 'input_text') continue
      const text = asString(rec.text)
      if (!text) continue
      if (isContextualUserText(text) || text.startsWith(SUMMARY_PREFIX)) return false
    }
    return true
  }
  if (role === 'assistant') {
    for (const part of content) {
      const rec = asRecord(part)
      if (!rec) continue
      const partType = asString(rec.type)
      if (partType !== 'input_text' && partType !== 'output_text') continue
      const text = asString(rec.text)
      if (text && isInterAgentAssistantText(text)) return true
    }
  }
  return false
}

interface HistoryItemSummary {
  tokens: number
  encryptedReasoning: boolean
  modelGenerated: boolean
  userBoundary: boolean
}

function summarizeResponseItem(item: Rec): HistoryItemSummary {
  const type = asString(item.type)
  const encryptedReasoning =
    type === 'reasoning' &&
    typeof item.encrypted_content === 'string' &&
    item.encrypted_content.length > 0
  return {
    tokens: estimateResponseItemTokens(item),
    encryptedReasoning,
    modelGenerated: isModelGeneratedItem(item),
    userBoundary: isInstructionTurnBoundary(item),
  }
}

export interface CodexContextUsageSnapshot {
  /** Active context tokens matching `ContextManager::get_total_token_usage()`, or null when pending/unavailable. */
  activeTokens: number | null
  /** Last real server-reported `last_token_usage.total_tokens` seen in the rollout. */
  lastTokens: number | null
  /** Estimated tokens for history items appended after the last server-reported model output. */
  unreportedTokens: number
  /** Estimated tokens for historical encrypted reasoning items before the latest user boundary. */
  nonLastReasoningTokens: number
  /** Whether the latest server usage report already includes historical reasoning tokens. */
  lastUsageIncludesReasoning: boolean
  /** Latest model context window recorded in the rollout, if present. */
  modelContextWindow: number | null
  /** True right after compaction before a subsequent real model request reports usage. */
  compactedPending: boolean
}

/**
 * Incrementally folds Codex rollout JSONL lines into the same active context token calculation
 * that codex-rs uses for auto-compaction.
 */
export class CodexContextAccumulator {
  private items: HistoryItemSummary[] = []
  private lastModelOutputItemCount = 0
  private lastServerReportedUsageItemCount = 0
  private lastTokens: number | null = null
  private lastUsageIncludesReasoning = false
  private modelContextWindow: number | null = null
  private compactedPending = false
  private lastTotalSignature: string | null = null

  reset(): void {
    this.items = []
    this.lastModelOutputItemCount = 0
    this.lastServerReportedUsageItemCount = 0
    this.lastTokens = null
    this.lastUsageIncludesReasoning = false
    this.modelContextWindow = null
    this.compactedPending = false
    this.lastTotalSignature = null
  }

  feedLine(line: string): void {
    // Fast substring pre-filter avoids parsing unrelated rollout records (e.g. turn_context, deltas).
    const head = line.slice(0, 180)
    const relevant =
      head.includes('"response_item"') ||
      head.includes('"token_count"') ||
      head.includes('"token_usage_record"') ||
      head.includes('"compacted"') ||
      head.includes('"event_msg"')
    if (!relevant) return

    let parsed: Rec | null
    try {
      parsed = asRecord(JSON.parse(line))
    } catch {
      return
    }
    if (!parsed) return
    this.feedRecord(parsed)
  }

  feedRecord(record: Rec): void {
    const type = asString(record.type)
    const payload = asRecord(record.payload)
    if (!payload) return

    if (type === 'response_item') {
      const summary = summarizeResponseItem(payload)
      this.items.push(summary)
      if (summary.modelGenerated) {
        this.lastModelOutputItemCount = this.items.length
      }
      return
    }

    if (type === 'compacted') {
      const replacement = Array.isArray(payload.replacement_history)
        ? payload.replacement_history
        : null
      this.items = []
      this.lastModelOutputItemCount = 0
      if (replacement) {
        for (const entry of replacement) {
          const itemRec = asRecord(entry)
          if (!itemRec) continue
          const summary = summarizeResponseItem(itemRec)
          this.items.push(summary)
          if (summary.modelGenerated) {
            this.lastModelOutputItemCount = this.items.length
          }
        }
      }
      this.lastServerReportedUsageItemCount = this.items.length
      this.lastTokens = null
      this.compactedPending = true
      this.lastTotalSignature = null
      return
    }

    if (type === 'token_usage_record') {
      const usage = asRecord(payload.usage)
      if (!usage) return
      const inputTokens = asNumber(usage.input_tokens) ?? 0
      const outputTokens = asNumber(usage.output_tokens) ?? 0
      const totalTokens = asNumber(usage.total_tokens)
      if (totalTokens === null || (inputTokens === 0 && outputTokens === 0)) return
      this.lastTokens = totalTokens
      this.lastServerReportedUsageItemCount = this.lastModelOutputItemCount
      this.compactedPending = false
      return
    }

    if (type === 'event_msg' && asString(payload.type) === 'token_count') {
      const info = asRecord(payload.info)
      if (!info) return
      const windowSize = asNumber(info.model_context_window)
      if (windowSize !== null && windowSize > 0) {
        this.modelContextWindow = windowSize
      }
      const last = asRecord(info.last_token_usage)
      if (!last) return
      const inputTokens = asNumber(last.input_tokens) ?? 0
      const outputTokens = asNumber(last.output_tokens) ?? 0
      const totalTokens = asNumber(last.total_tokens)
      if (totalTokens === null) return

      // Ignore synthetic post-compaction or zero reports (preserves pending state after compaction).
      if (inputTokens === 0 && outputTokens === 0) return

      const totalSig = info.total_token_usage ? JSON.stringify(info.total_token_usage) : null
      if (totalSig !== null && totalSig === this.lastTotalSignature) {
        // Rate-limit re-emissions repeat identical total/last counters without a new model request.
        if (typeof info.last_usage_includes_reasoning === 'boolean') {
          this.lastUsageIncludesReasoning = info.last_usage_includes_reasoning
        }
        return
      }
      this.lastTotalSignature = totalSig
      this.lastTokens = totalTokens
      this.lastUsageIncludesReasoning = info.last_usage_includes_reasoning === true
      this.lastServerReportedUsageItemCount = this.lastModelOutputItemCount
      this.compactedPending = false
    }
  }

  snapshot(): CodexContextUsageSnapshot {
    let unreportedTokens = 0
    for (let i = this.lastServerReportedUsageItemCount; i < this.items.length; i++) {
      unreportedTokens += this.items[i]!.tokens
    }

    let lastUserIndex = -1
    for (let i = this.items.length - 1; i >= 0; i--) {
      if (this.items[i]!.userBoundary) {
        lastUserIndex = i
        break
      }
    }

    let nonLastReasoningTokens = 0
    if (lastUserIndex > 0) {
      const reasoningEnd = Math.min(lastUserIndex, this.lastServerReportedUsageItemCount)
      for (let i = 0; i < reasoningEnd; i++) {
        const item = this.items[i]!
        if (item.encryptedReasoning) nonLastReasoningTokens += item.tokens
      }
    }

    const activeTokens =
      this.compactedPending || this.lastTokens === null
        ? null
        : this.lastTokens +
          unreportedTokens +
          (this.lastUsageIncludesReasoning ? 0 : nonLastReasoningTokens)

    return {
      activeTokens,
      lastTokens: this.lastTokens,
      unreportedTokens,
      nonLastReasoningTokens,
      lastUsageIncludesReasoning: this.lastUsageIncludesReasoning,
      modelContextWindow: this.modelContextWindow,
      compactedPending: this.compactedPending,
    }
  }
}

/**
 * Reconciles the rollout snapshot with the latest live `thread/tokenUsage/updated` total so a
 * slightly delayed disk flush never drops below live usage or double-counts stale tail items.
 */
export function resolveCodexActiveContextTokens(
  snapshot: CodexContextUsageSnapshot | null,
  liveLastTotalTokens: number | null,
): number | null {
  if (!snapshot || snapshot.compactedPending || snapshot.activeTokens === null) return null
  if (liveLastTotalTokens === null || snapshot.lastTokens === liveLastTotalTokens) {
    return snapshot.activeTokens
  }
  // Live usage is ahead of the last flushed `token_count` on disk: keep historical reasoning
  // adjustment (when not already included by server) without re-adding already-consumed tail items.
  const reasoningAdjustment = snapshot.lastUsageIncludesReasoning
    ? 0
    : snapshot.nonLastReasoningTokens
  return liveLastTotalTokens + reasoningAdjustment
}

export interface RolloutSyncHints {
  codexHome: string | null
  threadId: string
  filePath?: string | null
}

/**
 * Tracks one Codex thread's rollout file incrementally, re-reading only appended bytes while
 * automatically falling back to a full rescan if the file is rewritten (for example on rewind).
 */
export class CodexRolloutContextTracker {
  private readonly accumulator = new CodexContextAccumulator()
  private filePath: string | null = null
  private offset = 0
  private tail: number | null = null
  private zstMtimeMs: number | null = null
  /** Whether that compressed file is too large to read, which it stays until it changes. */
  private tooLarge = false
  private cached: CodexContextUsageSnapshot | null = null

  reset(): void {
    this.accumulator.reset()
    this.offset = 0
    this.tail = null
    this.zstMtimeMs = null
    this.tooLarge = false
    this.cached = null
  }

  latest(): CodexContextUsageSnapshot | null {
    return this.cached
  }

  async sync(hints: RolloutSyncHints): Promise<CodexContextUsageSnapshot | null> {
    const resolvedPath = await this.resolveFilePath(hints)
    if (!resolvedPath) return null

    if (this.filePath !== resolvedPath) {
      this.filePath = resolvedPath
      this.reset()
    }

    let fileInfo: { size: number; mtimeMs: number }
    try {
      const info = await stat(resolvedPath)
      fileInfo = { size: info.size, mtimeMs: info.mtimeMs }
    } catch {
      // File may have moved (e.g. archived) or not yet flushed; allow re-discovery next time.
      this.filePath = null
      return this.cached
    }

    if (resolvedPath.endsWith('.zst')) {
      if (this.zstMtimeMs === fileInfo.mtimeMs && (this.cached || this.tooLarge)) return this.cached
      this.accumulator.reset()
      const source: ByteSource = zstdSource(resolvedPath)
      try {
        await eachLine(source, 0, (line) => this.accumulator.feedLine(line))
      } catch (error) {
        if (error instanceof TooLargeError) {
          this.zstMtimeMs = fileInfo.mtimeMs
          this.tooLarge = true
          this.cached = null
        }
        throw error
      }
      this.tooLarge = false
      this.zstMtimeMs = fileInfo.mtimeMs
      this.cached = this.accumulator.snapshot()
      return this.cached
    }

    const source = fileSource(resolvedPath, fileInfo.size)
    const cursor =
      this.offset > 0 && this.tail !== null ? { offset: this.offset, tail: this.tail } : null
    const start = await resumeOffset(source, cursor)
    if (start === 0 && this.offset > 0) {
      this.accumulator.reset()
    }
    if (start < fileInfo.size) {
      const nextOffset = await eachLine(source, start, (line) => this.accumulator.feedLine(line))
      if (nextOffset > 0) {
        this.offset = nextOffset
        this.tail = await tailHash(source, nextOffset)
      } else {
        this.offset = 0
        this.tail = null
      }
      this.cached = this.accumulator.snapshot()
    } else if (!this.cached) {
      this.cached = this.accumulator.snapshot()
    }
    return this.cached
  }

  private async resolveFilePath(hints: RolloutSyncHints): Promise<string | null> {
    if (hints.filePath && hints.filePath.trim()) return hints.filePath.trim()
    if (this.filePath) return this.filePath
    if (!hints.codexHome) return null
    return findCodexRollout(hints.codexHome, hints.threadId)
  }
}
