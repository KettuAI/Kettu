// 将 ZCode CLI `--output-format stream-json` 输出的 NDJSON 会话事件与终态结果行
// 映射为 Kettu 线程补丁（MapperOutput）与回合统计（PromptResult）。

import {
  cutToolOutput,
  type StopReason,
  type TokenTotals,
  type ToolContent,
  type ToolEntry,
  type ToolKind,
} from '@shared/thread'
import { extractMutationInputPaths, extractPatchInputPaths } from '../patch-paths'
import {
  addEntry,
  addTokenTotals,
  closeThoughts,
  commandDescription,
  rawInputText,
  toolEffects,
  type MapperContext,
  type MapperOutput,
} from '../session-updates'

export interface ZCodeResultSummary {
  sessionId: string | null
  turnId: string | null
  response: string
  usage: TokenTotals | null
  contextUsed: number | null
  contextWindow: number | null
}

function emptyOutput(): MapperOutput {
  return { patches: [], effects: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 根据 ZCode 内置与插件工具名称推导 Kettu 语义分类。 */
export function zcodeToolKind(toolName: string): ToolKind {
  const lower = toolName.toLowerCase()
  if (/^(?:read|view|cat|inspect|read_?file|list_?dir)/.test(lower)) return 'read'
  if (
    /^(?:write|edit|patch|replace|multi_?edit|notebook_?edit|create_?file|apply_?patch)/.test(lower)
  ) {
    return 'edit'
  }
  if (/^(?:delete|remove|rm)/.test(lower)) return 'delete'
  if (/^(?:move|rename|mv)/.test(lower)) return 'move'
  if (/^(?:glob|grep|search|find|ripgrep|list|web_?search)/.test(lower)) return 'search'
  if (/^(?:bash|shell|exec|run_?command|terminal|command)/.test(lower)) return 'execute'
  if (/^(?:fetch|web_?fetch|http|curl|browse|browser)/.test(lower)) return 'fetch'
  if (/^(?:think|plan|todo)/.test(lower)) return 'think'
  return 'other'
}

/** 从 ZCode 的 usage 结构中提取 Kettu TokenTotals（兼容多版本字段命名）。 */
export function parseZCodeTokens(raw: unknown): TokenTotals | null {
  if (!isRecord(raw)) return null
  const input =
    num(raw.inputTokens) ??
    num(raw.input_tokens) ??
    num(raw.promptTokens) ??
    num(raw.prompt_tokens) ??
    0
  const output =
    num(raw.outputTokens) ??
    num(raw.output_tokens) ??
    num(raw.completionTokens) ??
    num(raw.completion_tokens) ??
    0
  const thought =
    num(raw.reasoningTokens) ??
    num(raw.reasoning_tokens) ??
    num(raw.thoughtTokens) ??
    num(raw.thought_tokens)
  const cacheRead =
    num(raw.cacheReadTokens) ??
    num(raw.cache_read_tokens) ??
    num(raw.cacheReadInputTokens) ??
    num(raw.cachedInputTokens)
  const cacheWrite =
    num(raw.cacheWriteTokens) ?? num(raw.cache_write_tokens) ?? num(raw.cacheCreationInputTokens)
  const total =
    num(raw.totalTokens) ??
    num(raw.total_tokens) ??
    input + output + (thought ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (total <= 0 && input <= 0 && output <= 0) return null
  return {
    total,
    input,
    output,
    thought: thought !== null && thought >= 0 ? thought : null,
    cacheRead: cacheRead !== null && cacheRead >= 0 ? cacheRead : null,
    cacheWrite: cacheWrite !== null && cacheWrite >= 0 ? cacheWrite : null,
  }
}

/** 将 ZCode turn.completed 的 resultType 映射为 Kettu StopReason。 */
export function mapZCodeStopReason(resultType: string | null): StopReason {
  switch (resultType) {
    case 'cancelled':
      return 'cancelled'
    case 'error_max_turns':
    case 'error_max_tool_calls':
      return 'max_turn_requests'
    case 'error_max_budget':
      return 'max_tokens'
    default:
      return 'end_turn'
  }
}

function toolOutputText(value: unknown): string {
  if (typeof value === 'string') return cutToolOutput(value)
  if (value === null || value === undefined) return ''
  try {
    return cutToolOutput(JSON.stringify(value, null, 2))
  } catch {
    return cutToolOutput(String(value))
  }
}

function toolContentOf(text: string): ToolContent[] {
  return text ? [{ type: 'markdown', markdown: text }] : []
}

/** Extracts target file locations from a ZCode tool call payload for mapping and scope checks. */
export function extractZCodeToolLocations(toolName: string, input: unknown): { path: string }[] {
  const lower = toolName.toLowerCase()
  if (/^(?:patch|apply_?patch)/.test(lower)) {
    return extractPatchInputPaths(input).map((target) => ({ path: target }))
  }
  const kind = zcodeToolKind(toolName)
  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    return extractMutationInputPaths(kind, input).map((target) => ({ path: target }))
  }
  if (!isRecord(input)) return []
  const out: { path: string }[] = []
  const seen = new Set<string>()
  for (const key of ['filePath', 'file_path', 'path', 'targetPath', 'target_path']) {
    const candidate = str(input[key])
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate)
      out.push({ path: candidate })
    }
  }
  return out
}

interface TrackedTool {
  entryId: string
  entry: ToolEntry
}

/**
 * 单个回合内的 ZCode `stream-json` 状态机映射器：
 * 跟踪流式助手文本条目、思考块、工具调用条目、回合用量与错误信息。
 */
export class ZCodeTurnMapper {
  private agentEntryId: string | null = null
  private thoughtEntryId: string | null = null
  private assistantText = ''
  private readonly tools = new Map<string, TrackedTool>()
  private tokens: TokenTotals | null = null
  private stopReason: StopReason = 'end_turn'
  private turnError: string | null = null
  private resultSummary: ZCodeResultSummary | null = null
  private modelId: string | null = null

  get summary(): ZCodeResultSummary | null {
    return this.resultSummary
  }

  get error(): string | null {
    return this.turnError
  }

  get finalTokens(): TokenTotals | null {
    return this.resultSummary?.usage ?? this.tokens
  }

  get finalStopReason(): StopReason {
    return this.stopReason
  }

  get currentModelId(): string | null {
    return this.modelId
  }

  get streamedText(): string {
    return this.assistantText
  }

  /** 处理一行从 `zcode --output-format stream-json` 收到的已解析 JSON 对象。 */
  mapLine(line: unknown, ctx: MapperContext): MapperOutput | null {
    if (!isRecord(line)) return null
    const type = str(line.type)
    if (!type) return null

    if (type === 'result') {
      return this.mapResultLine(line, ctx)
    }

    const payload = isRecord(line.payload) ? line.payload : {}
    switch (type) {
      case 'model.streaming':
        return this.mapModelStreaming(payload, ctx)
      case 'tool.updated':
        return this.mapToolUpdated(payload, ctx)
      case 'permission.resolved':
        return this.mapPermissionResolved(payload)
      case 'session.titleUpdated':
        return this.mapTitleUpdated(payload)
      case 'turn.completed':
        return this.mapTurnCompleted(payload, ctx)
      case 'turn.failed':
        return this.mapTurnFailed(payload, ctx)
      case 'session.updated': {
        const model = str(payload.modelId)
        if (model) this.modelId = model
        return null
      }
      default:
        return null
    }
  }

  /** 在回合结束但尚未关闭流式文本/思考条目时做统一收尾。 */
  finalize(ctx: MapperContext): MapperOutput | null {
    const out = emptyOutput()
    this.closeThought(ctx, out)
    this.closeAgentText(out)
    return out.patches.length > 0 || out.effects.length > 0 ? out : null
  }

  /** Creates or updates a tool entry before prompting for permission so cards bind to the live row. */
  announceTool(
    toolCallId: string,
    toolName: string,
    rawInput: unknown,
    ctx: MapperContext,
  ): { toolEntryId: string; output: MapperOutput } {
    const status = this.tools.get(toolCallId)?.entry.status ?? 'pending'
    const output = this.ensureTool(toolCallId, toolName, rawInput, status, ctx)
    const entryId = this.tools.get(toolCallId)!.entryId
    return { toolEntryId: entryId, output }
  }

  private mapModelStreaming(
    payload: Record<string, unknown>,
    ctx: MapperContext,
  ): MapperOutput | null {
    const kind = str(payload.kind)
    if (kind === 'reasoning_delta') {
      const delta = str(payload.delta)
      if (!delta) return null
      return this.appendThoughtDelta(delta, ctx)
    }
    if (kind === 'text_delta') {
      const delta = str(payload.delta)
      if (!delta) return null
      return this.appendAgentText(delta, ctx)
    }
    if (kind === 'tool_input_start' || kind === 'tool_call') {
      const toolCallId =
        str(payload.toolCallId) ?? str(payload.callId) ?? str(payload.id) ?? ctx.nextId()
      const toolName = str(payload.toolName) ?? str(payload.name) ?? 'Tool'
      return this.ensureTool(toolCallId, toolName, payload.input ?? payload.args, 'pending', ctx)
    }
    return null
  }

  private mapToolUpdated(
    payload: Record<string, unknown>,
    ctx: MapperContext,
  ): MapperOutput | null {
    const kind = str(payload.kind)
    const toolCallId = str(payload.toolCallId) ?? str(payload.callId) ?? str(payload.id)
    if (!toolCallId) return null
    const toolName = str(payload.toolName) ?? str(payload.name) ?? 'Tool'

    if (kind === 'scheduled' || kind === 'started') {
      const status: ToolEntry['status'] = kind === 'started' ? 'in_progress' : 'pending'
      return this.ensureTool(toolCallId, toolName, payload.input ?? payload.args, status, ctx)
    }

    const out = emptyOutput()
    if (!this.tools.has(toolCallId)) {
      const created = this.ensureTool(
        toolCallId,
        toolName,
        payload.input ?? payload.args,
        'in_progress',
        ctx,
      )
      out.patches.push(...created.patches)
      out.effects.push(...created.effects)
    }
    const tracked = this.tools.get(toolCallId)
    if (!tracked) return out

    if (kind === 'progress') {
      const text = toolOutputText(payload.output ?? payload.message ?? payload.delta)
      if (text) {
        out.patches.push({ op: 'entry.appendOutput', id: tracked.entryId, text })
      }
      return out.patches.length > 0 || out.effects.length > 0 ? out : null
    }

    if (kind === 'result' || kind === 'error') {
      const before = tracked.entry.status
      const failed = kind === 'error' || payload.isError === true
      const rawOutput = failed
        ? (payload.error ?? payload.message ?? payload.output ?? payload.result)
        : (payload.output ?? payload.result)
      const output = toolOutputText(rawOutput)
      const content = toolContentOf(output)
      const next: ToolEntry = {
        ...tracked.entry,
        status: failed ? 'failed' : 'completed',
        ...(content.length > 0 ? { content } : {}),
      }
      tracked.entry = next
      out.patches.push({
        op: 'entry.update',
        id: tracked.entryId,
        changes: {
          status: next.status,
          ...(content.length > 0 ? { content } : {}),
        },
      })
      toolEffects(out, toolCallId, tracked.entryId, before, next)
      return out
    }

    return out.patches.length > 0 || out.effects.length > 0 ? out : null
  }

  private mapPermissionResolved(payload: Record<string, unknown>): MapperOutput | null {
    if (payload.decision !== 'deny') return null
    const toolCallId = str(payload.toolCallId) ?? str(payload.requestId)
    if (!toolCallId) return null
    const tracked = this.tools.get(toolCallId)
    if (!tracked) return null
    const before = tracked.entry.status
    const reason = str(payload.reason) ?? 'Permission denied'
    const content = toolContentOf(reason)
    const next: ToolEntry = {
      ...tracked.entry,
      status: 'failed',
      content,
    }
    tracked.entry = next
    const out = emptyOutput()
    out.patches.push({
      op: 'entry.update',
      id: tracked.entryId,
      changes: { status: 'failed', content },
    })
    toolEffects(out, toolCallId, tracked.entryId, before, next)
    return out
  }

  private mapTitleUpdated(payload: Record<string, unknown>): MapperOutput | null {
    const title = str(payload.title)?.trim()
    if (!title) return null
    return { patches: [], effects: [{ kind: 'title', title }] }
  }

  private mapTurnCompleted(
    payload: Record<string, unknown>,
    ctx: MapperContext,
  ): MapperOutput | null {
    this.stopReason = mapZCodeStopReason(str(payload.resultType))
    const parsedTokens = parseZCodeTokens(payload.usage)
    if (parsedTokens) {
      this.tokens = this.tokens ? addTokenTotals(this.tokens, parsedTokens) : parsedTokens
    }
    const response = str(payload.response)
    if (response && this.assistantText.length === 0) {
      return this.appendAgentText(response, ctx)
    }
    return null
  }

  private mapTurnFailed(payload: Record<string, unknown>, ctx: MapperContext): MapperOutput | null {
    const directError = str(payload.error)
    const err = isRecord(payload.error) ? payload.error : payload
    const parts = [
      directError,
      str(err.message),
      str(err.code) ? `(${str(err.code)})` : null,
      str(err.detail),
      str(err.underlyingErrorMessage),
    ].filter((part): part is string => part !== null)
    this.turnError = parts.join(' ').trim() || 'ZCode turn failed'
    return this.finalize(ctx)
  }

  private mapResultLine(line: Record<string, unknown>, ctx: MapperContext): MapperOutput | null {
    const projection = isRecord(line.projection) ? line.projection : {}
    const response = typeof line.response === 'string' ? line.response : ''
    const usage = parseZCodeTokens(line.usage)
    const contextUsed = num(projection.contextUsed)
    const contextWindow = num(projection.contextWindow)
    this.resultSummary = {
      sessionId: str(line.sessionId),
      turnId: str(line.turnId),
      response,
      usage,
      contextUsed,
      contextWindow,
    }

    const out = emptyOutput()
    if (response.length > 0 && this.assistantText.length === 0) {
      const appended = this.appendAgentText(response, ctx)
      out.patches.push(...appended.patches)
      out.effects.push(...appended.effects)
    }
    if (contextUsed !== null && contextWindow !== null && contextWindow > 0) {
      out.patches.push({
        op: 'session.update',
        changes: {
          usage: {
            used: contextUsed,
            size: contextWindow,
            cost: null,
            tokens: this.finalTokens,
          },
        },
      })
    }
    this.closeThought(ctx, out)
    this.closeAgentText(out)
    return out.patches.length > 0 || out.effects.length > 0 ? out : null
  }

  private appendThoughtDelta(delta: string, ctx: MapperContext): MapperOutput {
    const out = emptyOutput()
    if (!this.thoughtEntryId) {
      this.closeAgentText(out)
      const id = ctx.nextId()
      this.thoughtEntryId = id
      ctx.scope.thoughts.set(id, ctx.now)
      ctx.scope.thoughtStarts.set(id, ctx.now)
      addEntry(ctx, out, {
        kind: 'thought',
        id,
        markdown: delta,
        streaming: true,
      })
      return out
    }
    out.patches.push({ op: 'entry.appendText', id: this.thoughtEntryId, text: delta })
    return out
  }

  private appendAgentText(delta: string, ctx: MapperContext): MapperOutput {
    const out = emptyOutput()
    this.closeThought(ctx, out)
    if (!this.agentEntryId) {
      const id = ctx.nextId()
      this.agentEntryId = id
      this.assistantText = delta
      addEntry(ctx, out, {
        kind: 'agent',
        id,
        markdown: delta,
        attachments: [],
        streaming: true,
        at: ctx.now,
      })
      return out
    }
    this.assistantText += delta
    out.patches.push({ op: 'entry.appendText', id: this.agentEntryId, text: delta })
    return out
  }

  private ensureTool(
    toolCallId: string,
    toolName: string,
    rawInput: unknown,
    status: ToolEntry['status'],
    ctx: MapperContext,
  ): MapperOutput {
    const out = emptyOutput()
    this.closeThought(ctx, out)
    this.closeAgentText(out)

    const existing = this.tools.get(toolCallId)
    const rawText = rawInputText(rawInput)
    const description = commandDescription(rawInput)
    const locations = extractZCodeToolLocations(toolName, rawInput)

    if (existing) {
      const before = existing.entry.status
      const next: ToolEntry = {
        ...existing.entry,
        status,
        ...(rawText !== undefined ? { rawInput: rawText } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(locations.length > 0 ? { locations } : {}),
      }
      existing.entry = next
      out.patches.push({
        op: 'entry.update',
        id: existing.entryId,
        changes: {
          status,
          ...(rawText !== undefined ? { rawInput: rawText } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(locations.length > 0 ? { locations } : {}),
        },
      })
      toolEffects(out, toolCallId, existing.entryId, before, next)
      return out
    }

    const entryId = ctx.nextId()
    const entry: ToolEntry = {
      kind: 'tool',
      id: entryId,
      title: toolName,
      toolKind: zcodeToolKind(toolName),
      status,
      content: [],
      locations,
      permission: null,
      permissionResult: null,
      ...(rawText !== undefined ? { rawInput: rawText } : {}),
      ...(description !== undefined ? { description } : {}),
    }
    this.tools.set(toolCallId, { entryId, entry })
    addEntry(ctx, out, entry)
    toolEffects(out, toolCallId, entryId, null, entry)
    return out
  }

  private closeThought(ctx: MapperContext, out: MapperOutput): void {
    if (!this.thoughtEntryId) return
    closeThoughts(ctx, out)
    this.thoughtEntryId = null
  }

  private closeAgentText(out: MapperOutput): void {
    if (!this.agentEntryId) return
    out.patches.push({
      op: 'entry.update',
      id: this.agentEntryId,
      changes: { streaming: false },
    })
    this.agentEntryId = null
  }
}
