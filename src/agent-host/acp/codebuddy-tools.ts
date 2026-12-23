// Shapes CodeBuddy Code 2.188+ ACP tool updates to match Kettu's standard tool lifecycle:
// 1. Streaming argument deltas carry raw JSON fragments (e.g. `":"`) in `content` alongside
//    parsed `rawInput`; drop that fragment content so the output pane never flashes JSON noise.
// 2. Once arguments complete, CodeBuddy re-announces the call with `status: "pending"` even when
//    the initial `tool_call` already started as `"in_progress"`; keep `"in_progress"` so status
//    stays monotonic and tool-started effects fire once.
// 3. Successful Bash calls omit `content` on completion and put stdout/stderr in `rawOutput`
//    (`{ type: "text", text }` or `{ output }`); promote it into `content` so Kettu renders output.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { ContextBreakdown } from '@shared/context'
import { timeRequest, type SpeedSample } from '@shared/output-speed'
import type { ConfigOption } from '@shared/thread'
import { findActiveToolEntryId, type MapperContext } from '../session-updates'

type ToolUpdate = Extract<acp.SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
type UsageUpdate = Extract<acp.SessionUpdate, { sessionUpdate: 'usage_update' }>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extracts plain text from CodeBuddy's `rawOutput` payload when `content` was omitted. */
function rawOutputText(raw: unknown): string | null {
  if (typeof raw === 'string') return raw.length > 0 ? raw : null
  if (!isRecord(raw)) return null
  if (raw.type === 'text' && typeof raw.text === 'string') {
    return raw.text.length > 0 ? raw.text : null
  }
  if (typeof raw.output === 'string') {
    return raw.output.length > 0 ? raw.output : null
  }
  if (typeof raw.message === 'string') {
    return raw.message.length > 0 ? raw.message : null
  }
  return null
}

/**
 * Whether `update` is one of CodeBuddy's mid-stream tool argument delta notifications, whose
 * `content` holds raw JSON argument chunks while parsed fields already live in `rawInput`.
 */
function isArgumentDelta(update: ToolUpdate): boolean {
  if (update.sessionUpdate !== 'tool_call_update') return false
  if (update.status != null || update.rawInput == null || update.rawOutput != null) return false
  if (update.content == null) return false
  const meta = isRecord(update._meta) ? update._meta : null
  if (meta?.['codebuddy.ai/toolArgumentsComplete'] === true) return false
  if (meta?.['codebuddy.ai/rawResponse'] != null) return false
  return true
}

/** Normalizes a CodeBuddy ACP tool call or tool call update before mapping into thread patches. */
export function fromCodebuddy<T extends ToolUpdate>(update: T, ctx: MapperContext): T {
  let next: T = update

  if (isArgumentDelta(next)) {
    const copy: ToolUpdate = { ...next }
    delete copy.content
    next = copy as T
  }

  if (next.status === 'pending') {
    const existingId = findActiveToolEntryId(ctx, next.toolCallId)
    const existing = existingId ? ctx.thread.byId[existingId] : undefined
    if (existing?.kind === 'tool' && existing.status === 'in_progress') {
      const copy: ToolUpdate = { ...next }
      delete copy.status
      next = copy as T
    }
  }

  if (
    next.content == null &&
    (next.status === 'completed' || next.status === 'failed') &&
    next.rawOutput != null
  ) {
    const text = rawOutputText(next.rawOutput)
    if (text !== null) {
      next = {
        ...next,
        content: [{ type: 'content', content: { type: 'text', text } }],
      }
    }
  }

  return next
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.round(value)
}

/**
 * CodeBuddy 2.184+ times each model call under `usage_update._meta.usage.model_calls`, but only for
 * a client that declares this.
 */
export const CODEBUDDY_CLIENT_META = { 'codebuddy.ai': { modelCallMetrics: true } }

/**
 * The model call a `usage_update` settles, timed by CodeBuddy from sending it to its end. The list
 * holds one entry per attempt, so a retried call counts only the attempt that succeeded, without
 * the failed ones and the waits between them. Null when its tokens or its time are missing.
 * Reasoning text counts as its first token, so only reasoning it did not show came before that.
 */
export function codebuddyCallSpeed(
  update: { _meta?: unknown },
  showedThought: boolean,
): SpeedSample | null {
  const usage = isRecord(update._meta) ? update._meta.usage : null
  const attempts = isRecord(usage) ? usage.model_calls : null
  if (!Array.isArray(attempts)) return null
  const call: unknown = attempts.at(-1)
  if (!isRecord(call) || call.result !== 'success') return null
  const tokens = nonNegativeInt(call.output_tokens)
  const ms = nonNegativeInt(call.duration_ms)
  if (!tokens || !ms) return null
  const details = isRecord(usage) ? usage.completion_tokens_details : null
  const reasoning =
    nonNegativeInt(isRecord(usage) ? usage.completion_thinking_tokens : null) ??
    nonNegativeInt(isRecord(details) ? details.reasoning_tokens : null)
  const hidden = showedThought ? 0 : reasoning
  return timeRequest(tokens, 0, nonNegativeInt(call.time_to_first_token_ms), ms, hidden)
}

function shareOf(tokens: number, size: number): number | null {
  if (size <= 0) return null
  return Math.round((tokens / size) * 1000) / 10
}

/**
 * 将 CodeBuddy 2.188+/2.189+ 在 `usage_update._meta['codebuddy.ai/usageByCategory']`
 * 中上报的五类上下文用量（系统提示词 / 工具 / MCP / 技能 / 对话）映射为 Kettu 标准
 * `ContextBreakdown`，直接复用上下文详情面板与多色进度条。
 */
export function parseCodebuddyContextBreakdown(
  update: UsageUpdate,
  model: string | null,
  now: number,
  fallbackSize = 0,
): ContextBreakdown | null {
  const meta = isRecord(update._meta) ? update._meta : null
  const raw = meta ? meta['codebuddy.ai/usageByCategory'] : null
  if (!isRecord(raw)) return null

  const systemPrompt = nonNegativeInt(raw.systemPrompt) ?? 0
  const tools = nonNegativeInt(raw.tools) ?? 0
  const mcp = nonNegativeInt(raw.mcp) ?? 0
  const skills = nonNegativeInt(raw.skills) ?? 0
  const conversation = nonNegativeInt(raw.conversation) ?? 0
  const sum = systemPrompt + tools + mcp + skills + conversation

  const reportedUsed = meta?.['sh.kettu/omittedUsed'] === true ? null : nonNegativeInt(update.used)
  const reportedSize = meta?.['sh.kettu/omittedSize'] === true ? null : nonNegativeInt(update.size)
  const used = reportedUsed !== null ? reportedUsed : sum
  const size = reportedSize !== null && reportedSize > 0 ? reportedSize : fallbackSize
  if (used <= 0 && sum <= 0) return null

  const categories: ContextBreakdown['categories'] = []
  const add = (name: string, tokens: number): void => {
    if (tokens <= 0) return
    categories.push({ name, tokens, share: shareOf(tokens, size) })
  }
  add('Messages', conversation)
  add('System tools', tools)
  add('MCP tools', mcp)
  add('System prompt', systemPrompt)
  add('Skills', skills)

  if (categories.length === 0) return null
  if (size > 0) {
    const free = Math.max(0, size - used)
    categories.push({ name: 'Free space', tokens: free, share: shareOf(free, size) })
  }

  return {
    model,
    used,
    size,
    categories,
    lists: [],
    observedAt: now,
  }
}

/** Pending initial model reported by CodeBuddy before the client has explicitly set one. */
export interface CodebuddyInitialModel {
  readonly optionId: string
  readonly value: string
}

/** Outcome of explicitly syncing CodeBuddy's reported initial model before the first prompt. */
export type CodebuddyModelSyncResult =
  | { status: 'synced'; config: ConfigOption[] | null }
  | { status: 'unsupported' }
  | { status: 'failed'; model: string; error: unknown }

/** Extracts the selectable model option and non-empty current value from a CodeBuddy session config. */
export function codebuddyModelSelection(
  config: readonly ConfigOption[],
): CodebuddyInitialModel | null {
  const option = config.find(
    (item) => item.type === 'select' && (item.category === 'model' || item.id === 'model'),
  )
  if (!option || typeof option.value !== 'string') return null
  const value = option.value.trim()
  return value !== '' ? { optionId: option.id, value } : null
}

/**
 * Whether `optionId` depends on CodeBuddy's active runtime model (such as `context_window` or
 * `thought_level`), so an unsynced initial model must be pinned before setting it.
 */
export function isCodebuddyModelDependentOption(
  optionId: string,
  config: readonly ConfigOption[],
): boolean {
  if (optionId === 'context_window' || optionId === 'thought_level') return true
  return config.some(
    (option) =>
      option.id === optionId &&
      (option.category === 'model_config' || option.category === 'thought_level'),
  )
}
