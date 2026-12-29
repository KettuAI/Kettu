// The ACP v1 mapper: turns ACP messages into patches against Kettu's session model.
// Together with connection.ts, the only code that knows ACP types. Another protocol's mapper
// produces the same patches and effects, from session-updates.ts.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { AgentAccount } from '@shared/agent-host'
import { compactDiffItem, crlfToLf, encodeOldEol } from '@shared/diff-hunks'
import {
  formatRawToolFailureOutput,
  parseHookFailureTitle,
  rawOutputHookCommand,
} from '@shared/hook-failure'
import { WORKFLOW_CARD_TOOLS, workflowToolOfCall } from '@shared/mcp-call'
import type { Platform } from '@shared/platform'
import { isAgentBuiltinSource } from '@shared/slash'
import {
  isSkillCommand,
  isToolContent,
  type AgentId,
  type ConfigOption,
  type ContentRef,
  type DiffContent,
  type EntryChanges,
  type Patch,
  type PendingPermission,
  type PermissionKind,
  type PlanItem,
  type SlashCommand,
  type ThreadEntry,
  type TokenTotals,
  type ToolContent,
  type ToolEntry,
  type ToolKind,
  type UserContent,
} from '@shared/thread'
import { isPlaceholderSessionCost } from '@shared/turn-usage'
import type { ModelTokens } from '../connection'
import { currentLocale, t } from '../i18n'
import { extractMutationInputPaths } from '../patch-paths'
import { normalizeLocalPath } from '../paths'
import { parseAutoReview } from './agy-auto-review'
import {
  appendContent,
  attachmentCount,
  base64Size,
  fileBaseName,
  imageCount,
  parseReplayedText,
  replayedAttachment,
  upgradeContext,
} from '../replayed-content'
import { withoutRepeatedReply } from './repeated-replies'
import {
  addEntry,
  closeThoughts,
  commandDescription,
  compactionEntryId,
  findMessageEntryId,
  firstUserMessage,
  isPreambleSummaryTitle,
  lastEntry,
  mergeConfig,
  messageEntryId,
  rateLimitEffects,
  rawInputText,
  repeatsFirstMessage,
  sessionMessageEntryId,
  SYNTHETIC_MODE_ID,
  titleWithoutAhead,
  toLf,
  toolEffects,
  toolEntryId,
  withoutAhead,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
  type SubagentState,
} from '../session-updates'
import { workflowToolStructured } from '../workflow/tools'

/** Every `sessionUpdate` the SDK's unstable v1 schema accepts; others never reach the SDK. */
export const KNOWN_UPDATES: ReadonlySet<string> = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
  'notice',
  'compaction_update',
  'compaction_summary_chunk',
  'subagent_update',
  'session_message',
  'session_message_chunk',
])

// Content blocks.

/** The most base64 a sound or a clip keeps, so one block cannot swell the thread and its snapshots. */
export const CARRIED_DATA_LIMIT = 20 * 1024 * 1024

/** The file name a resource's URI ends in, if any. */
function uriName(uri: string): string | null {
  const last = URL.parse(uri)?.pathname.split('/').pop()
  if (!last) return null
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

/** A sound or a clip from its bytes, or named by its kind and size when it is larger than that. */
function carriedRef(
  kind: 'audio' | 'video',
  mimeType: string,
  data: string,
  name: string | null,
): ContentRef {
  const size = Buffer.byteLength(data, 'base64')
  if (data.length <= CARRIED_DATA_LIMIT) return { kind, mimeType, data, size, name }
  const megabytes = new Intl.NumberFormat(currentLocale(), {
    style: 'unit',
    unit: 'megabyte',
    unitDisplay: 'short',
    maximumFractionDigits: 0,
  }).format(size / 1_000_000)
  return {
    kind: 'unsupported',
    label: t(kind === 'audio' ? 'content.audioTooLarge' : 'content.videoTooLarge', {
      size: megabytes,
    }),
  }
}

export function contentRef(block: acp.ContentBlock): ContentRef {
  switch (block.type) {
    case 'image':
      return { kind: 'image', mimeType: block.mimeType, data: block.data }
    case 'resource_link':
      return { kind: 'link', uri: block.uri, name: block.title || block.name }
    case 'audio':
      return carriedRef('audio', block.mimeType, block.data, null)
    case 'resource': {
      const { resource } = block
      const kind = /^(audio|video)\//i.exec(resource.mimeType ?? '')?.[1]?.toLowerCase()
      if ('blob' in resource && /^image\/(?!svg)/i.test(resource.mimeType ?? '')) {
        return { kind: 'image', mimeType: resource.mimeType!, data: resource.blob }
      }
      if ('blob' in resource && resource.mimeType && (kind === 'audio' || kind === 'video')) {
        return carriedRef(kind, resource.mimeType, resource.blob, uriName(resource.uri))
      }
      return { kind: 'unsupported', label: t('content.resource', { uri: resource.uri }) }
    }
    case 'text':
      return { kind: 'unsupported', label: t('content.text') }
    default:
      return { kind: 'unsupported', label: t('content.unknown') }
  }
}

export function userContent(block: acp.ContentBlock): UserContent {
  return block.type === 'text'
    ? { type: 'text', text: block.text }
    : { type: 'ref', ref: contentRef(block) }
}

/** Appends a block to user content, merging adjacent text. */
function appendUserContent(content: UserContent[], block: acp.ContentBlock): UserContent[] {
  const next = userContent(block)
  const last = content[content.length - 1]
  if (next.type === 'text' && last?.type === 'text') {
    return [...content.slice(0, -1), { type: 'text', text: last.text + next.text }]
  }
  return [...content, next]
}

/** A replayed content block as attachment refs, or null when it is not one of those forms. */
export function replayedBlock(
  block: acp.ContentBlock,
  entryId: string,
  existing: readonly UserContent[],
  out: MapperOutput,
): UserContent[] | null {
  const index = attachmentCount(existing)
  if (block.type === 'image') {
    const attachment = replayedAttachment(entryId, index + 1, {
      type: 'image',
      name: t('content.image', { number: imageCount(existing) + 1 }),
      uri: block.uri ?? null,
      mimeType: block.mimeType,
      size: base64Size(block.data),
      sent: 'image',
    })
    out.effects.push({
      kind: 'replayImage',
      entryId,
      attachmentId: attachment.id,
      mimeType: block.mimeType,
      data: block.data,
    })
    return [{ type: 'ref', ref: { kind: 'attachment', attachment } }]
  }
  if (block.type === 'resource_link') {
    if (!block.uri.startsWith('file:')) return null
    return [
      {
        type: 'ref',
        ref: {
          kind: 'attachment',
          attachment: replayedAttachment(entryId, index + 1, {
            type: 'file',
            name: block.title || block.name,
            uri: block.uri,
            mimeType: block.mimeType ?? null,
            size: block.size ?? null,
            sent: 'linked',
          }),
        },
      },
    ]
  }
  if (block.type === 'resource') {
    const { uri, mimeType } = block.resource
    if (!uri.startsWith('file:')) return null
    const size =
      'text' in block.resource
        ? Buffer.byteLength(block.resource.text, 'utf8')
        : base64Size(block.resource.blob)
    return [
      {
        type: 'ref',
        ref: {
          kind: 'attachment',
          attachment: replayedAttachment(entryId, index + 1, {
            type: 'file',
            name: fileBaseName(uri),
            uri,
            mimeType: mimeType ?? null,
            size,
            sent: 'embedded',
          }),
        },
      },
    ]
  }
  return null
}

function blocksText(blocks: readonly acp.ContentBlock[]): string {
  return blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
}

export function toolContent(
  item: acp.ToolCallContent,
  platform: Platform = process.platform as Platform,
): ToolContent {
  switch (item.type) {
    case 'content':
      return item.content.type === 'text'
        ? { type: 'markdown', markdown: toLf(item.content.text) }
        : { type: 'ref', ref: contentRef(item.content) }
    case 'diff': {
      const raw = item as acp.ToolCallContent & Partial<DiffContent>
      const oldText = raw.oldText == null ? null : crlfToLf(raw.oldText)
      const newText = crlfToLf(raw.newText)
      const oldEol =
        oldText === null
          ? undefined
          : (raw.oldEol ??
            (typeof raw.oldText === 'string' ? encodeOldEol(raw.oldText) : undefined))
      const plain: DiffContent = {
        type: 'diff',
        path: normalizeLocalPath(raw.path, platform),
        oldText,
        newText,
        ...(oldText === null && raw.beforeUnknown === true ? { beforeUnknown: true } : {}),
        ...(oldEol ? { oldEol } : {}),
      }
      const hasStructured =
        raw.oldStart !== undefined ||
        raw.newStart !== undefined ||
        raw.atStart !== undefined ||
        raw.atEnd !== undefined ||
        raw.hunks !== undefined ||
        raw.oldLineCount !== undefined ||
        raw.newLineCount !== undefined
      if (!hasStructured) return plain
      const hunks = Array.isArray(raw.hunks)
        ? raw.hunks.map((hunk) =>
            typeof hunk === 'object' &&
            hunk !== null &&
            typeof hunk.oldText === 'string' &&
            typeof hunk.newText === 'string'
              ? { ...hunk, oldText: crlfToLf(hunk.oldText), newText: crlfToLf(hunk.newText) }
              : hunk,
          )
        : raw.hunks
      const candidate: Record<string, unknown> = {
        ...plain,
        ...(raw.oldStart !== undefined ? { oldStart: raw.oldStart } : {}),
        ...(raw.newStart !== undefined ? { newStart: raw.newStart } : {}),
        ...(raw.atStart !== undefined ? { atStart: raw.atStart } : {}),
        ...(raw.atEnd !== undefined ? { atEnd: raw.atEnd } : {}),
        ...(hunks !== undefined ? { hunks } : {}),
        ...(raw.oldLineCount !== undefined ? { oldLineCount: raw.oldLineCount } : {}),
        ...(raw.newLineCount !== undefined ? { newLineCount: raw.newLineCount } : {}),
      }
      return isToolContent(candidate) ? candidate : plain
    }
    case 'terminal':
      // Cannot occur while the terminal capability is off; shown rather than dropped.
      return {
        type: 'ref',
        ref: { kind: 'unsupported', label: t('content.terminal', { id: item.terminalId }) },
      }
    default:
      return { type: 'ref', ref: { kind: 'unsupported', label: t('content.unknownTool') } }
  }
}

function toolLocations(
  locations: readonly acp.ToolCallLocation[],
  platform: Platform = process.platform as Platform,
): ToolEntry['locations'] {
  return locations.map((location) => {
    const path = normalizeLocalPath(location.path, platform)
    return location.line == null ? { path } : { path, line: location.line }
  })
}

const TOOL_KINDS: ReadonlySet<string> = new Set([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
])

function toolKind(kind: string | null | undefined): ToolKind {
  return kind && TOOL_KINDS.has(kind) ? (kind as ToolKind) : 'other'
}

// The mapper.

class Output implements MapperOutput {
  patches: Patch[] = []
  effects: MapperEffect[] = []
}

/**
 * Finds an active entry of `kind` within the current uninterrupted message run (consecutive
 * `agent` / `thought` entries at the tail of the thread, stopping at any tool call, user message,
 * notice, or already-finalized agent reply). Handles adapters such as `agy acp` that omit
 * `messageId` and occasionally interleave late thought tail chunks with early reply chunks.
 */
function findContiguousMessageEntry(
  ctx: MapperContext,
  kind: 'agent' | 'thought',
): Extract<ThreadEntry, { kind: 'agent' | 'thought' }> | null {
  let matched: Extract<ThreadEntry, { kind: 'agent' | 'thought' }> | null = null
  let hasStreaming = false
  for (let i = ctx.thread.order.length - 1; i >= 0; i--) {
    const id = ctx.thread.order[i]
    const entry = id !== undefined ? ctx.thread.byId[id] : undefined
    if (!entry) continue
    if (entry.kind !== 'agent' && entry.kind !== 'thought') break
    if (!ctx.replaying && entry.kind === 'agent' && !entry.streaming) break
    if (
      !ctx.replaying &&
      entry.kind === 'thought' &&
      !entry.streaming &&
      !ctx.scope.thoughtStarts.has(entry.id)
    ) {
      break
    }

    if (entry.streaming) hasStreaming = true
    if (entry.kind === kind && matched === null) {
      matched = entry
    }
  }
  if (!matched) return null
  if (ctx.replaying) return matched
  return matched.streaming || hasStreaming ? matched : null
}

function mapMessageChunk(
  ctx: MapperContext,
  out: Output,
  kind: 'agent' | 'thought',
  chunk: acp.ContentChunk,
): void {
  // During a live turn, never append across tool/user boundaries or to an already-finalized reply
  // (e.g. after pausing to wait for background tasks); merge only within the active message run.
  const existingId = chunk.messageId
    ? findMessageEntryId(ctx, kind, chunk.messageId)
    : (findContiguousMessageEntry(ctx, kind)?.id ?? null)
  const existing = existingId ? ctx.thread.byId[existingId] : undefined
  const isText = chunk.content.type === 'text'
  let text = chunk.content.type === 'text' ? chunk.content.text : ''
  if (kind === 'agent' && !ctx.replaying) {
    const shown = existing?.kind === 'agent' ? existing : null
    const added = withoutRepeatedReply(text, shown, chunk.messageId, ctx.scope)
    if (added === null) return
    text = added
  }

  if (existing && existing.kind === kind) {
    if (isText) {
      if (text !== '') {
        out.patches.push({ op: 'entry.appendText', id: existing.id, text })
        if (existing.kind === 'agent' && ctx.scope.thoughts.size > 0) {
          closeThoughts(ctx, out)
        } else if (existing.kind === 'thought' && !ctx.replaying && !existing.streaming) {
          const startedAt = ctx.scope.thoughtStarts.get(existing.id)
          if (startedAt !== undefined) {
            out.patches.push({
              op: 'entry.update',
              id: existing.id,
              changes: {
                durationMs: Math.max(existing.durationMs ?? 0, ctx.now - startedAt),
              },
            })
          }
        }
      }
    } else if (existing.kind === 'agent') {
      out.patches.push({
        op: 'entry.update',
        id: existing.id,
        changes: { attachments: [...existing.attachments, contentRef(chunk.content)] },
      })
    } else {
      out.effects.push({
        kind: 'ignored',
        variant: 'agent_thought_chunk',
        detail: `${chunk.content.type} content in a thought`,
      })
    }
    return
  }

  // Drop leading whitespace-only text chunks (e.g. bare "\n" between agy tool steps) so they do
  // not materialize blank bubbles or prematurely close an active thought block.
  if (isText && text.trim() === '') return
  if (kind === 'thought' && !isText) {
    out.effects.push({
      kind: 'ignored',
      variant: 'agent_thought_chunk',
      detail: `${chunk.content.type} content in a thought`,
    })
    return
  }

  const id = messageEntryId(ctx, kind, chunk.messageId) ?? ctx.nextId()
  const streaming = !ctx.replaying
  if (kind === 'agent') {
    addEntry(ctx, out, {
      kind: 'agent',
      id,
      markdown: text,
      attachments: isText ? [] : [contentRef(chunk.content)],
      streaming,
      ...(streaming ? { at: ctx.now } : {}),
    })
  } else {
    addEntry(ctx, out, { kind: 'thought', id, markdown: text, streaming })
    if (streaming) {
      ctx.scope.thoughts.set(id, ctx.now)
      ctx.scope.thoughtStarts.set(id, ctx.now)
    }
  }
}

function mapUserChunk(ctx: MapperContext, out: Output, chunk: acp.ContentChunk): void {
  // In a live turn the host already added the user entry when it sent the prompt.
  if (!ctx.replaying) return
  const existingId = findMessageEntryId(ctx, 'user', chunk.messageId)
  const last = lastEntry(ctx.thread)
  const target = existingId
    ? ctx.thread.byId[existingId]
    : last?.kind === 'user' && !chunk.messageId
      ? last
      : undefined
  if (target?.kind === 'user') {
    const upgraded =
      chunk.content.type === 'text' ? upgradeContext(target.content, chunk.content.text) : null
    if (upgraded) {
      out.patches.push({ op: 'entry.update', id: target.id, changes: { content: upgraded } })
      return
    }
    const parts =
      chunk.content.type === 'text'
        ? parseReplayedText(chunk.content.text, target.id, target.content, out)
        : replayedBlock(chunk.content, target.id, target.content, out)
    out.patches.push({
      op: 'entry.update',
      id: target.id,
      changes: {
        content: parts
          ? appendContent(target.content, parts)
          : appendUserContent(target.content, chunk.content),
      },
    })
    return
  }
  let content = chunk.content
  if (content.type === 'text') {
    const text = withoutAhead(content.text)
    // A chunk of what went ahead alone starts no message; the chunk after it does.
    if (text === '' && content.text !== '') return
    content = { ...content, text }
  }
  // Each replayed user message starts a turn, which scopes "current" plans.
  ctx.scope.planId = null
  const id = messageEntryId(ctx, 'user', chunk.messageId) ?? ctx.nextId()
  const parts =
    content.type === 'text'
      ? parseReplayedText(content.text, id, [], out)
      : replayedBlock(content, id, [], out)
  addEntry(ctx, out, {
    kind: 'user',
    id,
    content: parts ?? [userContent(content)],
  })
}

/**
 * Whether a tool call leaves work running once it ends: Claude Code's command with
 * `run_in_background`, or its Monitor tool, which watches in the background. Claude Code reports
 * when such work ends only to clients it renders terminals or AIR's async tasks for.
 */
function startsBackgroundWork(update: acp.ToolCallUpdate): boolean {
  const input = update.rawInput
  if (
    typeof input === 'object' &&
    input !== null &&
    (input as Record<string, unknown>).run_in_background === true &&
    typeof (input as Record<string, unknown>).command === 'string'
  ) {
    return true
  }
  const meta = update._meta as { claudeCode?: { toolName?: unknown } } | null | undefined
  return meta?.claudeCode?.toolName === 'Monitor'
}

/** 当 ACP 工具完成帧在 `rawOutput` 中携带工作流结构化结果时，提取为 `ToolEntry.structured`。 */
function acpWorkflowStructured(
  title: string | undefined,
  rawOutput: unknown,
  rawInput?: unknown,
): Record<string, unknown> | undefined {
  if (!title || rawOutput == null) return undefined
  const cardTool = workflowToolOfCall(title, rawInput)
  if (!cardTool) return undefined
  const toolName = WORKFLOW_CARD_TOOLS[cardTool]
  let raw: Record<string, unknown> | null = null
  if (typeof rawOutput === 'object' && rawOutput !== null && !Array.isArray(rawOutput)) {
    raw = rawOutput as Record<string, unknown>
  } else if (typeof rawOutput === 'string') {
    const trimmed = rawOutput.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          raw = parsed as Record<string, unknown>
        }
      } catch {
        // 忽略非 JSON 文本输出。
      }
    }
  }
  if (raw && 'structuredContent' in raw && raw.structuredContent !== undefined) {
    return workflowToolStructured(toolName, raw.structuredContent)
  }
  if (
    raw &&
    ('suggestion' in raw || 'saved' in raw || 'accepted' in raw || 'checks' in raw || 'code' in raw)
  ) {
    return workflowToolStructured(toolName, raw)
  }
  return undefined
}

/**
 * Applies a `tool_call` or `tool_call_update`: only the fields present change, and both
 * add the entry when it is new, since agents may announce a call twice or update it first.
 */
function mapToolCall(
  ctx: MapperContext,
  out: Output,
  update: acp.ToolCallUpdate,
  question?: string,
): string {
  const id = toolEntryId(ctx, update.toolCallId)
  const existing = ctx.thread.byId[id]
  const changes: Partial<Omit<ToolEntry, 'kind' | 'id'>> = {}
  if (update.title != null) changes.title = update.title
  if (update.kind != null) changes.toolKind = toolKind(update.kind)
  if (update.status != null) changes.status = update.status
  const platform = ctx.platform ?? (process.platform as Platform)
  const effectiveToolKind =
    changes.toolKind ?? (existing?.kind === 'tool' ? existing.toolKind : undefined)
  const derivedDiffLocations: ToolEntry['locations'] = []
  const derivedDiffSeen = new Set<string>()
  if (update.content != null) {
    changes.content = update.content.map((item) => {
      const mapped = toolContent(item, platform)
      if (mapped.type === 'diff' && mapped.path !== '' && !derivedDiffSeen.has(mapped.path)) {
        derivedDiffSeen.add(mapped.path)
        derivedDiffLocations.push({ path: mapped.path })
      }
      return mapped.type === 'diff'
        ? compactDiffItem(mapped, { toolKind: effectiveToolKind })
        : mapped
    })
  }
  const explicitLocations =
    update.locations != null ? toolLocations(update.locations, platform) : undefined
  const isFileMutation =
    effectiveToolKind === 'edit' || effectiveToolKind === 'delete' || effectiveToolKind === 'move'
  if (explicitLocations !== undefined && (explicitLocations.length > 0 || !isFileMutation)) {
    changes.locations = explicitLocations
  } else if (
    isFileMutation &&
    (!existing || (existing.kind === 'tool' && existing.locations.length === 0))
  ) {
    if (derivedDiffLocations.length > 0) {
      changes.locations = derivedDiffLocations
    } else if (update.rawInput != null) {
      const inferred = extractMutationInputPaths(effectiveToolKind, update.rawInput).map(
        (target) => ({ path: normalizeLocalPath(target, platform) }),
      )
      if (inferred.length > 0) changes.locations = inferred
      else if (explicitLocations !== undefined) changes.locations = explicitLocations
    } else if (explicitLocations !== undefined) {
      changes.locations = explicitLocations
    }
  } else if (explicitLocations !== undefined) {
    changes.locations = explicitLocations
  }
  const raw = rawInputText(update.rawInput)
  if (raw !== undefined) changes.rawInput = raw
  const description = commandDescription(update.rawInput)
  if (description !== undefined) changes.description = description
  const autoReview = parseAutoReview(update._meta)
  if (autoReview) changes.autoReview = autoReview
  if (question !== undefined) changes.question = question
  const effectiveTitle = changes.title ?? (existing?.kind === 'tool' ? existing.title : undefined)
  const effectiveStatus =
    changes.status ?? (existing?.kind === 'tool' ? existing.status : undefined)
  const effectiveRawInput =
    update.rawInput ??
    changes.rawInput ??
    (existing?.kind === 'tool' ? existing.rawInput : undefined)
  if (
    (effectiveStatus === 'completed' || effectiveStatus === 'failed') &&
    update.rawOutput != null
  ) {
    const own = acpWorkflowStructured(effectiveTitle, update.rawOutput, effectiveRawInput)
    if (own) changes.structured = own
  }
  const rawOutputCommand = rawOutputHookCommand(update.rawOutput)
  if (
    rawOutputCommand &&
    !changes.rawInput &&
    !(existing?.kind === 'tool' && existing.rawInput) &&
    effectiveTitle &&
    parseHookFailureTitle(effectiveTitle) !== null
  ) {
    changes.rawInput = toLf(rawOutputCommand)
  }
  const effectiveContent = changes.content ?? (existing?.kind === 'tool' ? existing.content : [])
  if (effectiveStatus === 'failed' && effectiveContent.length === 0 && update.rawOutput != null) {
    const hasRawCommand = Boolean(
      changes.rawInput ?? (existing?.kind === 'tool' ? existing.rawInput : undefined),
    )
    const failureText = formatRawToolFailureOutput(update.rawOutput, {
      includeCommand: !hasRawCommand,
    })
    if (failureText !== null) {
      changes.content = [{ type: 'markdown', markdown: toLf(failureText) }]
    }
  }
  if (!ctx.replaying && startsBackgroundWork(update)) out.effects.push({ kind: 'background' })

  if (existing?.kind === 'tool') {
    if (Object.keys(changes).length > 0) {
      out.patches.push({ op: 'entry.update', id, changes: changes as EntryChanges })
    }
    toolEffects(out, update.toolCallId, id, existing.status, { ...existing, ...changes })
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
    ...(description !== undefined ? { description } : {}),
    ...(autoReview ? { autoReview } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(changes.structured ? { structured: changes.structured } : {}),
  }
  addEntry(ctx, out, entry)
  toolEffects(out, update.toolCallId, id, null, entry)
  return id
}

function mapPlan(ctx: MapperContext, out: Output, plan: acp.Plan): void {
  const items: PlanItem[] = plan.entries.map((entry) => ({
    content: entry.content,
    priority: entry.priority,
    status: entry.status,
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

const CONFIG_CATEGORIES: ReadonlySet<string> = new Set([
  'mode',
  'model',
  'model_config',
  'thought_level',
])

function mapConfigOption(option: acp.SessionConfigOption): ConfigOption | null {
  // ACP 上下文窗口选项（如 CodeBuddy 2.188+ 的 `context_window`）归入 `model_config`，
  // 使其在模型选择器、新建会话面板与偏好记忆中与模型强联动。
  const category: ConfigOption['category'] =
    option.category && CONFIG_CATEGORIES.has(option.category)
      ? (option.category as ConfigOption['category'])
      : option.category === 'context_window' ||
          (option.id === 'context_window' && option.type === 'select')
        ? 'model_config'
        : 'other'
  const base = {
    id: option.id,
    name: option.name,
    ...(option.description ? { description: option.description } : {}),
    category,
  }
  if (option.type === 'boolean') return { ...base, type: 'boolean', value: option.currentValue }
  if (option.type === 'select') {
    const choices: NonNullable<ConfigOption['choices']> = []
    for (const item of option.options) {
      if ('group' in item) {
        for (const choice of item.options) {
          choices.push({
            value: choice.value,
            name: choice.name,
            ...(choice.description ? { description: choice.description } : {}),
            group: item.name,
          })
        }
      } else {
        choices.push({
          value: item.value,
          name: item.name,
          ...(item.description ? { description: item.description } : {}),
        })
      }
    }
    return { ...base, type: 'select', value: option.currentValue, choices }
  }
  return null
}

/**
 * Config options as Kettu shows them. Legacy `modes` become a synthetic `__mode`
 * select, unless a real option already covers the mode category.
 */
export function mapConfig(
  options: readonly acp.SessionConfigOption[] | null | undefined,
  modes: acp.SessionModeState | null | undefined,
): ConfigOption[] {
  const mapped = (options ?? []).map(mapConfigOption).filter((o): o is ConfigOption => o !== null)
  if (modes && modes.availableModes.length > 0 && !mapped.some((o) => o.category === 'mode')) {
    mapped.unshift({
      id: SYNTHETIC_MODE_ID,
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: modes.currentModeId,
      choices: modes.availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        ...(mode.description ? { description: mode.description } : {}),
      })),
    })
  }
  return mapped
}

/** Whether an ACP command carries skill metadata or matches a discovered skill name. */
export function isAcpCommandSkill(
  command: { readonly name: string; readonly _meta?: unknown },
  skills?: ReadonlySet<string>,
): boolean {
  if (skills?.has(command.name)) return true
  const meta = command._meta
  if (typeof meta !== 'object' || meta === null) return false
  const record = meta as Record<string, unknown>
  return (
    record.kind === 'skill' ||
    record.source === 'skill' ||
    record.type === 'skill' ||
    record.category === 'skill' ||
    record.isSkill === true ||
    record.skill === true
  )
}

/** Whether an ACP command carries metadata marking it as built into the agent itself. */
export function isAcpCommandBuiltin(command: { readonly _meta?: unknown }): boolean {
  const meta = command._meta
  if (typeof meta !== 'object' || meta === null) return false
  const record = meta as Record<string, unknown>
  return (
    record.builtin === true ||
    record.isBuiltin === true ||
    isAgentBuiltinSource(record.source) ||
    isAgentBuiltinSource(record.origin)
  )
}

/** Each name once, the first sent: agy sends a skill once for each folder it found it in. */
export function mapCommands(
  commands: readonly acp.AvailableCommand[],
  skills?: ReadonlySet<string>,
  stackable?: readonly string[],
): SlashCommand[] {
  const listed = new Map<string, SlashCommand>()
  for (const command of commands) {
    const isSkill = isAcpCommandSkill(command, skills)
    const agentBuiltin = !isSkill && isAcpCommandBuiltin(command)
    const existing = listed.get(command.name)
    if (existing) {
      if (isSkill && existing.kind !== 'skill') {
        const next: SlashCommand = { ...existing, kind: 'skill' }
        delete next.agentBuiltin
        listed.set(command.name, next)
      }
      continue
    }
    listed.set(command.name, {
      name: command.name,
      description: command.description,
      ...(command.input?.hint ? { inputHint: command.input.hint } : {}),
      ...(isSkill ? { kind: 'skill' as const } : {}),
      ...(agentBuiltin ? { agentBuiltin: true } : {}),
    })
  }
  return markStackable([...listed.values()], stackable)
}

/** The commands with those `names` lists, what their agent stacks, marked; a skill already stacks. */
export function markStackable(
  commands: SlashCommand[],
  names: readonly string[] | undefined,
): SlashCommand[] {
  if (!names || names.length === 0) return commands
  return commands.map((command) =>
    names.includes(command.name) && !isSkillCommand(command)
      ? { ...command, stackable: true }
      : command,
  )
}

function parseTime(value: string | null | undefined, fallback: number): number {
  if (!value) return fallback
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : fallback
}

/**
 * 规范化 ACP `usage_update.cost` 字段：
 * - `undefined` 沿用已有费用，避免上下文帧与结算帧互相覆盖；
 * - `null` 显式清空费用；
 * - 对象仅在 `amount` 为有限数值且 `currency` 去除首尾空白后非空时生效，否则忽略脏数据并保留原值；
 * - OpenCode 协议层 `amount === 0` 属于无定价/订阅零占位，予以忽略（不影响其他智能体显式实报的零费用）。
 */
export function normalizeUsageCost(
  incoming: { amount: number; currency: string } | null | undefined,
  previous: { amount: number; currency: string } | null | undefined,
  agentId?: AgentId | null,
): { amount: number; currency: string } | null {
  const prev = previous && !isPlaceholderSessionCost(previous, agentId) ? previous : null
  if (incoming === undefined) return prev
  if (incoming === null) return null
  if (typeof incoming.amount !== 'number' || !Number.isFinite(incoming.amount)) {
    return prev
  }
  const currency = typeof incoming.currency === 'string' ? incoming.currency.trim() : ''
  if (currency.length === 0) return prev
  const next = { amount: incoming.amount, currency }
  return isPlaceholderSessionCost(next, agentId) ? prev : next
}

/**
 * Whether a `usage_update` reports a request of the session's own thread: each request reports
 * the context it read, so one that repeats the last count asked the model nothing. claude-agent-acp
 * repeats it with each turn's result, which comes after the stopped work on a cancel and after the
 * wait of a turn held open for background subagents, and with each plan limit report; an agent
 * may also repeat the context's size between turns, as on a resume. Once the user has stopped the
 * turn, an update can come long after the request it counts, as OpenCode's single one at a turn's
 * end does, so none counts.
 */
function isRequest(ctx: MapperContext, used: number, rateLimit: boolean): boolean {
  if (ctx.replaying || ctx.cancelling || rateLimit || used <= 0) return false
  return used !== ctx.thread.session.usage?.used
}

const ACCOUNT_KINDS: ReadonlySet<string> = new Set([
  'account',
  'api_key',
  'external',
  'gateway',
  'none',
])

/** The `_auth/status_update` extension: `{ authStatus: { kind, label, account?: { email } } }`. */
export function mapAuthStatus(params: unknown): AgentAccount | null {
  if (typeof params !== 'object' || params === null) return null
  const status = (params as { authStatus?: unknown }).authStatus
  if (typeof status !== 'object' || status === null) return null
  const { kind, label, account } = status as Record<string, unknown>
  if (typeof kind !== 'string' || !ACCOUNT_KINDS.has(kind) || typeof label !== 'string') return null
  const email =
    typeof account === 'object' &&
    account !== null &&
    typeof (account as { email?: unknown }).email === 'string'
      ? (account as { email: string }).email
      : null
  return { kind: kind as AgentAccount['kind'], label, email }
}

/** Maps ACP's draft auth state without carrying its credentials or arbitrary metadata. */
export function mapReportedAuthStatus(params: unknown): {
  state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'
  account: AgentAccount | null
} | null {
  if (typeof params !== 'object' || params === null) return null
  const value = params as { state?: unknown; accounts?: unknown }
  if (
    value.state !== 'authenticated' &&
    value.state !== 'unauthenticated' &&
    value.state !== 'not_required' &&
    value.state !== 'unknown'
  )
    return null
  const accounts = Array.isArray(value.accounts) ? value.accounts : []
  const active = accounts.find(
    (item) =>
      typeof item === 'object' && item !== null && (item as { active?: unknown }).active === true,
  )
  const selected = active ?? accounts[0]
  const record =
    typeof selected === 'object' && selected !== null ? (selected as Record<string, unknown>) : null
  const pickString = (key: string): string | null => {
    const raw = record?.[key]
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null
  }
  const email = pickString('email')
  // 兼容部分 ACP 适配器仅返回 name / login / username / email 而不填 label 的情况。
  const label =
    pickString('label') ??
    pickString('name') ??
    pickString('login') ??
    pickString('username') ??
    email
  return {
    state: value.state,
    account:
      value.state === 'authenticated' && label
        ? {
            kind: 'account',
            label,
            email,
          }
        : null,
  }
}

/**
 * How much of a report's input is the cache's, which Kettu's totals count apart from it. ACP
 * leaves open whether `inputTokens` holds the cache reads and writes, and agents differ; its
 * total, the sum of every kind, tells them apart, since a count kept apart adds to it. Without a
 * total that adds up, the input is taken as it stands.
 */
export function cachedInInput(counts: {
  total: number | null
  input: number
  output: number
  thought: number | null
  cacheRead: number | null
  cacheWrite: number | null
}): number {
  const { total, input, output } = counts
  const read = counts.cacheRead ?? 0
  const write = counts.cacheWrite ?? 0
  if (total === null || read + write === 0) return 0
  const thought = counts.thought ?? 0
  // Apart first, so a total that fits more than one reading keeps the input whole.
  for (const held of [0, read + write, read, write]) {
    if (held > input) continue
    const sum = input + output + read + write - held
    if (total === sum || total === sum + thought) return held
  }
  return 0
}

export function mapTokenTotals(usage: acp.Usage | null | undefined): TokenTotals | null {
  if (!usage) return null
  const tokens = {
    total: usage.totalTokens,
    input: usage.inputTokens,
    output: usage.outputTokens,
    thought: usage.thoughtTokens ?? null,
    cacheRead: usage.cachedReadTokens ?? null,
    cacheWrite: usage.cachedWriteTokens ?? null,
  }
  return { ...tokens, input: tokens.input - cachedInInput(tokens) }
}

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/**
 * `_meta.quota.model_usage` of a prompt response: the turn's tokens per model, the only counts
 * of Claude Code's that include its subagents. Claude Code names the cache write
 * `cachedWriteTokens`, Codex `cacheWriteInputTokens`.
 */
export function mapModelUsage(meta: unknown): ModelTokens[] {
  if (typeof meta !== 'object' || meta === null) return []
  const quota = (meta as { quota?: unknown }).quota
  if (typeof quota !== 'object' || quota === null) return []
  const list = (quota as { model_usage?: unknown }).model_usage
  if (!Array.isArray(list)) return []
  const models: ModelTokens[] = []
  for (const item of list as unknown[]) {
    if (typeof item !== 'object' || item === null) continue
    const { model, token_count: tokenCount } = item as Record<string, unknown>
    if (typeof model !== 'string' || typeof tokenCount !== 'object' || tokenCount === null) continue
    const fields = tokenCount as Record<string, unknown>
    const input = count(fields.inputTokens)
    const output = count(fields.outputTokens)
    if (input === null || output === null) continue
    const cacheRead = count(fields.cachedInputTokens)
    const cacheWrite = count(fields.cachedWriteTokens) ?? count(fields.cacheWriteInputTokens)
    const thought = count(fields.reasoningOutputTokens)
    const total = count(fields.totalTokens)
    const counts = { total, input, output, thought, cacheRead, cacheWrite }
    models.push({
      model,
      tokens: {
        total: total ?? input + output + (cacheRead ?? 0) + (cacheWrite ?? 0),
        input: input - cachedInInput(counts),
        output,
        thought,
        cacheRead,
        cacheWrite,
      },
    })
  }
  return models
}

/**
 * The tokens of one model call that an agent attaches to an `agent_message_chunk` under
 * `_meta.usage`, in ACP's usage fields. Qwen Code sends one such chunk per call, its own and its
 * subagents', with an empty text and no id, and reports no usage on its prompt response.
 */
export function chunkTokens(update: acp.SessionUpdate): TokenTotals | null {
  if (update.sessionUpdate !== 'agent_message_chunk') return null
  const usage = (update._meta as { usage?: unknown } | null | undefined)?.usage
  if (typeof usage !== 'object' || usage === null) return null
  const fields = usage as Record<string, unknown>
  const totalTokens = count(fields.totalTokens)
  const inputTokens = count(fields.inputTokens)
  const outputTokens = count(fields.outputTokens)
  if (totalTokens === null || inputTokens === null || outputTokens === null) return null
  return mapTokenTotals({
    totalTokens,
    inputTokens,
    outputTokens,
    thoughtTokens: count(fields.thoughtTokens),
    cachedReadTokens: count(fields.cachedReadTokens),
    cachedWriteTokens: count(fields.cachedWriteTokens),
  })
}

/** goose's own session notification, sent beside `session/update` to a client that asks for it. */
export const GOOSE_SESSION_UPDATE = '_goose/unstable/session/update'

/**
 * One model call of a goose turn, from the `message_usage` update of goose's own session
 * notification, in ACP's usage fields; goose's prompt response reports only the latest call. Its
 * input holds the call's cache reads and writes, and its total is input plus output.
 */
export function gooseCallUsage(
  params: unknown,
): { messageId: string | null; usage: acp.Usage } | null {
  const update = (params as { update?: unknown } | null | undefined)?.update
  if (typeof update !== 'object' || update === null) return null
  const { sessionUpdate, messageId, usage } = update as Record<string, unknown>
  if (sessionUpdate !== 'message_usage' || typeof usage !== 'object' || usage === null) return null
  const fields = usage as Record<string, unknown>
  const inputTokens = count(fields.inputTokens)
  const outputTokens = count(fields.outputTokens)
  if (inputTokens === null || outputTokens === null) return null
  return {
    messageId: typeof messageId === 'string' ? messageId : null,
    usage: {
      totalTokens: count(fields.totalTokens) ?? inputTokens + outputTokens,
      inputTokens,
      outputTokens,
      cachedReadTokens: count(fields.cacheReadTokens),
      cachedWriteTokens: count(fields.cacheWriteTokens),
    },
  }
}

type CompactionStatus = Extract<ThreadEntry, { kind: 'compaction' }>['status']

const NOTICE_SEVERITIES: ReadonlySet<string> = new Set(['info', 'warning', 'error'])
const COMPACTION_STATUSES: ReadonlySet<string> = new Set([
  'in_progress',
  'completed',
  'failed',
  'cancelled',
])
function mapCompaction(ctx: MapperContext, out: Output, update: acp.CompactionUpdate): void {
  const id = compactionEntryId(ctx, update.compactionId)
  const existing = ctx.thread.byId[id]
  const known = COMPACTION_STATUSES.has(update.status)
  const summary = update.summary != null ? blocksText(update.summary) : null
  const errorText = update.status === 'failed' && update.error ? update.error : null
  const status = known ? (update.status as CompactionStatus) : null
  if (existing?.kind === 'compaction') {
    const changes: { status?: CompactionStatus; summary?: string } = {}
    if (status) changes.status = status
    if (summary !== null) changes.summary = summary
    else if (errorText && existing.summary === '') changes.summary = errorText
    if (Object.keys(changes).length > 0) out.patches.push({ op: 'entry.update', id, changes })
    return
  }
  // An unknown status on a new compaction is shown as in progress until a known one arrives.
  addEntry(ctx, out, {
    kind: 'compaction',
    id,
    status: status ?? 'in_progress',
    summary: summary ?? errorText ?? '',
  })
}

function mapSubagentState(state: acp.StateUpdate | null | undefined): SubagentState | undefined {
  if (state === undefined) return undefined
  if (state === null) return { kind: 'cleared' }
  switch (state.state) {
    case 'running':
      return { kind: 'running' }
    case 'requires_action':
      return { kind: 'requires_action' }
    case 'idle': {
      const idle = state as acp.IdleStateUpdate & { error?: acp.Error | null }
      const stopReason = typeof idle.stopReason === 'string' ? idle.stopReason : null
      const error =
        stopReason === 'error'
          ? {
              message: idle.error?.message ?? t('session.subagent.failed'),
              ...(idle.error?.data !== undefined
                ? { detail: JSON.stringify(idle.error.data) }
                : {}),
            }
          : null
      return { kind: 'idle', stopReason, error, tokens: mapTokenTotals(idle.usage) }
    }
    default:
      return { kind: 'unknown' }
  }
}

function mapSessionMessage(
  ctx: MapperContext,
  out: Output,
  update: {
    messageId: string
    senderSessionId?: string | null
    content?: acp.ContentBlock[] | null
  },
  chunk: acp.ContentBlock | null,
): void {
  const id = sessionMessageEntryId(ctx, update.messageId)
  const existing = ctx.thread.byId[id]
  const sender = update.senderSessionId ? ctx.sessionIdFor(update.senderSessionId) : undefined
  if (existing?.kind === 'session_message') {
    const changes: { content?: UserContent[]; senderId?: string | null } = {}
    if (chunk) changes.content = appendUserContent(existing.content, chunk)
    else if (update.content !== undefined) changes.content = (update.content ?? []).map(userContent)
    if (sender !== undefined) changes.senderId = sender
    if (Object.keys(changes).length > 0) out.patches.push({ op: 'entry.update', id, changes })
    return
  }
  addEntry(ctx, out, {
    kind: 'session_message',
    id,
    senderId: sender ?? null,
    content: chunk ? [userContent(chunk)] : (update.content ?? []).map(userContent),
  })
}

/** Maps one `session/update`. Unknown variants are ignored and reported as an effect. */
export function mapSessionUpdate(
  update: acp.SessionUpdate,
  ctx: MapperContext,
  skills?: ReadonlySet<string>,
  stackable?: readonly string[],
): MapperOutput {
  const out = new Output()
  switch (update.sessionUpdate) {
    case 'user_message_chunk':
      mapUserChunk(ctx, out, update)
      break
    case 'agent_message_chunk':
      mapMessageChunk(ctx, out, 'agent', update)
      break
    case 'agent_thought_chunk':
      mapMessageChunk(ctx, out, 'thought', update)
      break
    case 'tool_call':
    case 'tool_call_update':
      mapToolCall(ctx, out, update)
      break
    case 'plan':
      mapPlan(ctx, out, update)
      break
    case 'available_commands_update':
      out.patches.push({
        op: 'session.update',
        changes: { commands: mapCommands(update.availableCommands, skills, stackable) },
      })
      break
    case 'config_option_update':
      out.patches.push({
        op: 'session.update',
        changes: {
          config: mergeConfig(ctx.thread.session.config, mapConfig(update.configOptions, null)),
        },
      })
      break
    case 'current_mode_update': {
      const config = ctx.thread.session.config
      const target =
        config.find((option) => option.id === SYNTHETIC_MODE_ID) ??
        config.find((option) => option.category === 'mode' && option.type === 'select')
      if (!target) {
        out.effects.push({
          kind: 'ignored',
          variant: update.sessionUpdate,
          detail: 'no mode option',
        })
        break
      }
      out.patches.push({
        op: 'session.update',
        changes: {
          config: config.map((option) =>
            option === target ? { ...option, value: update.currentModeId } : option,
          ),
        },
      })
      break
    }
    case 'session_info_update': {
      const changes: { title?: string | null; updatedAt: number } = {
        updatedAt: parseTime(update.updatedAt, ctx.now),
      }
      // An agent that titles a session from its prompt may quote what Kettu sent ahead of it.
      const title =
        typeof update.title === 'string' ? titleWithoutAhead(update.title) : update.title
      // A repeat of the first message or an LLM summary of Kettu's injected preamble is no title.
      const firstMessage = firstUserMessage(ctx.thread)
      if (
        title !== undefined &&
        title !== '' &&
        (title === null ||
          (!repeatsFirstMessage(title, firstMessage) &&
            !isPreambleSummaryTitle(title, firstMessage)))
      ) {
        changes.title = title
        out.effects.push({ kind: 'title', title })
      }
      out.patches.push({ op: 'session.update', changes })
      break
    }
    case 'usage_update': {
      const previous = ctx.thread.session.usage
      const rateLimit = update._meta?.['_claude/rateLimit']
      // 部分智能体（如 CodeBuddy 2.189+ 积分结算帧）会发送只含 `cost`、省略 `used`/`size` 的
      // `usage_update`，反之常规上下文帧会省略 `cost`；合并保留已有字段避免互相抹零。
      const hasUsed =
        update._meta?.['sh.kettu/omittedUsed'] !== true &&
        typeof update.used === 'number' &&
        Number.isFinite(update.used)
      const hasSize =
        update._meta?.['sh.kettu/omittedSize'] !== true &&
        typeof update.size === 'number' &&
        Number.isFinite(update.size)
      const nextUsed = hasUsed ? update.used : (previous?.used ?? 0)
      const nextSize = hasSize ? update.size : (previous?.size ?? 0)
      const request = hasUsed
        ? isRequest(ctx, nextUsed, rateLimit !== undefined)
        : rateLimit !== undefined && !ctx.replaying
      // Preserve pending post-compaction state until a real model call reports non-zero usage.
      const keepPending = Boolean(previous?.pending && nextUsed === 0 && !request)
      const cache = keepPending
        ? undefined
        : request
          ? { lastRequestAt: ctx.now, ttl: previous?.cache?.ttl ?? null }
          : previous?.cache
      const cost = normalizeUsageCost(update.cost, previous?.cost, ctx.thread.session.agentId)
      out.patches.push({
        op: 'session.update',
        changes: {
          usage: {
            used: keepPending ? 0 : nextUsed,
            size: nextSize,
            cost,
            tokens: previous?.tokens ?? null,
            ...(cache ? { cache } : {}),
            ...(keepPending ? { pending: true } : {}),
          },
        },
      })
      if (request) out.effects.push({ kind: 'request' })
      out.effects.push(...rateLimitEffects(rateLimit, ctx.now))
      break
    }
    case 'notice':
      addEntry(ctx, out, {
        kind: 'notice',
        id: ctx.nextId(),
        severity: NOTICE_SEVERITIES.has(update.severity) ? (update.severity as 'info') : 'info',
        title: update.title,
        ...(update.description ? { description: update.description } : {}),
      })
      break
    case 'compaction_update':
      mapCompaction(ctx, out, update)
      break
    case 'compaction_summary_chunk': {
      const id = compactionEntryId(ctx, update.compactionId)
      const text = update.content.type === 'text' ? update.content.text : ''
      if (ctx.thread.byId[id]?.kind === 'compaction') {
        if (text !== '') out.patches.push({ op: 'entry.appendText', id, text })
      } else {
        addEntry(ctx, out, { kind: 'compaction', id, status: 'in_progress', summary: text })
      }
      break
    }
    case 'subagent_update': {
      const effect: Extract<MapperEffect, { kind: 'subagent' }> = {
        kind: 'subagent',
        sessionId: update.sessionId,
      }
      if (update.title !== undefined) effect.title = update.title
      if (update.description !== undefined) effect.description = update.description
      if (update.capabilities !== undefined) effect.canCancel = update.capabilities?.cancel != null
      const state = mapSubagentState(update.state)
      if (state) effect.state = state
      out.effects.push(effect)
      break
    }
    case 'session_message':
      mapSessionMessage(ctx, out, update, null)
      break
    case 'session_message_chunk':
      mapSessionMessage(ctx, out, { messageId: update.messageId }, update.content)
      break
    default:
      out.effects.push({
        kind: 'ignored',
        variant: (update as { sessionUpdate: string }).sessionUpdate,
        detail: 'not shown by Kettu',
      })
  }
  return out
}

/**
 * The tool entry a permission request belongs to, added first if the thread has not
 * seen that tool call. A request that asks a question gives it, which the entry then carries.
 */
export function mapPermissionToolCall(
  toolCall: acp.ToolCallUpdate,
  ctx: MapperContext,
  question?: string,
): { entryId: string; output: MapperOutput } {
  const out = new Output()
  const entryId = mapToolCall(ctx, out, toolCall, question)
  return { entryId, output: out }
}

export function mapPermissionOptions(
  options: readonly acp.PermissionOption[],
): PendingPermission['options'] {
  return options.map((option) => ({
    id: option.optionId,
    name: option.name,
    kind: option.kind as PermissionKind,
  }))
}
