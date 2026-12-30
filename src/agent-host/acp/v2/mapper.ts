// The ACP v2 mapper: turns ACP v2 protocol updates and descriptors into Kettu's neutral
// session patches and effects. Together with v2/connection.ts, this isolates ACP v2 wire shapes
// from Kettu's shared thread model and UI.

import * as acp from '@agentclientprotocol/sdk/experimental/v2/unstable'
import {
  formatRawToolFailureOutput,
  parseHookFailureTitle,
  rawOutputHookCommand,
} from '@shared/hook-failure'
import type { Platform } from '@shared/platform'
import { readWindowsEnv, shellKindForPath } from '@shared/windows-shell'
import type {
  ConfigOption,
  ContentRef,
  EntryChanges,
  Patch,
  PendingPermission,
  PermissionKind,
  PlanItem,
  SlashCommand,
  ThreadEntry,
  TokenTotals,
  ToolContent,
  ToolEntry,
  ToolKind,
  UserContent,
} from '@shared/thread'
import type { AuthMethodInfo, PermissionRequest } from '../../connection'
import { currentLocale, t } from '../../i18n'
import { normalizeLocalPath } from '../../paths'
import {
  appendContent,
  attachmentCount,
  base64Size,
  fileBaseName,
  imageCount,
  parseReplayedText,
  replayedAttachment,
  upgradeContext,
} from '../../replayed-content'
import {
  addEntry,
  commandDescription,
  compactionEntryId,
  findMessageEntryId,
  findPlanEntryId,
  findToolEntryId,
  firstUserMessage,
  isPreambleSummaryTitle,
  lastEntry,
  mergeConfig,
  messageEntryId,
  planEntryId,
  rateLimitEffects,
  rawInputText,
  repeatsFirstMessage,
  sessionMessageEntryId,
  titleWithoutAhead,
  toLf,
  toolEffects,
  toolEntryId,
  withoutAhead,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
  type SubagentState,
} from '../../session-updates'
import {
  CARRIED_DATA_LIMIT,
  cachedInInput,
  isAcpCommandBuiltin,
  isAcpCommandSkill,
  markStackable,
  normalizeUsageCost,
} from '../mapper'
import { parseAcpRetryUpdate } from '../agy-stream-retry'
import { withoutRepeatedReply } from '../repeated-replies'
import type { V2TerminalTracker } from './terminals'

class Output implements MapperOutput {
  patches: Patch[] = []
  effects: MapperEffect[] = []
}

function uriName(uri: string): string | null {
  const last = URL.parse(uri)?.pathname.split('/').pop()
  if (!last) return null
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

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

export function mapV2ContentRef(block: acp.ContentBlock): ContentRef {
  if (acp.ContentBlock.isImage(block)) {
    return { kind: 'image', mimeType: block.mimeType, data: block.data }
  }
  if (acp.ContentBlock.isResourceLink(block)) {
    return { kind: 'link', uri: block.uri, name: block.title || block.name }
  }
  if (acp.ContentBlock.isAudio(block)) {
    return carriedRef('audio', block.mimeType, block.data, null)
  }
  if (acp.ContentBlock.isResource(block)) {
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
  if (acp.ContentBlock.isText(block)) {
    return { kind: 'unsupported', label: t('content.text') }
  }
  return { kind: 'unsupported', label: t('content.unknown') }
}

export function mapV2UserContent(block: acp.ContentBlock): UserContent {
  if (acp.ContentBlock.isText(block)) return { type: 'text', text: block.text }
  if (acp.ContentBlock.isSkill(block)) {
    return { type: 'text', text: `/${block.name}` }
  }
  return { type: 'ref', ref: mapV2ContentRef(block) }
}

function appendUserContent(content: UserContent[], block: acp.ContentBlock): UserContent[] {
  const next = mapV2UserContent(block)
  const last = content[content.length - 1]
  if (next.type === 'text' && last?.type === 'text') {
    return [...content.slice(0, -1), { type: 'text', text: last.text + next.text }]
  }
  return [...content, next]
}

function mapV2ReplayedBlock(
  block: acp.ContentBlock,
  entryId: string,
  existing: readonly UserContent[],
  out: MapperOutput,
): UserContent[] | null {
  const index = attachmentCount(existing)
  if (acp.ContentBlock.isImage(block)) {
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
  if (acp.ContentBlock.isResourceLink(block)) {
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
  if (acp.ContentBlock.isResource(block)) {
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
  return blocks.map((block) => (acp.ContentBlock.isText(block) ? block.text : '')).join('')
}

function diffChangeSummary(change: acp.DiffChange, platform: Platform): string {
  const fileType = change.fileType ? ` (${change.fileType})` : ''
  if (acp.DiffChange.isAdd(change)) {
    return `Added \`${normalizeLocalPath(change.path, platform)}\`${fileType}`
  }
  if (acp.DiffChange.isDelete(change)) {
    return `Deleted \`${normalizeLocalPath(change.path, platform)}\`${fileType}`
  }
  if (acp.DiffChange.isModify(change)) {
    return `Modified \`${normalizeLocalPath(change.path, platform)}\`${fileType}`
  }
  if (acp.DiffChange.isMove(change)) {
    return `Moved \`${normalizeLocalPath(change.oldPath, platform)}\` -> \`${normalizeLocalPath(change.path, platform)}\`${fileType}`
  }
  if (acp.DiffChange.isCopy(change)) {
    return `Copied \`${normalizeLocalPath(change.oldPath, platform)}\` -> \`${normalizeLocalPath(change.path, platform)}\`${fileType}`
  }
  const rawPath = (change as Record<string, unknown>).path
  const path = typeof rawPath === 'string' ? ` \`${normalizeLocalPath(rawPath, platform)}\`` : ''
  return `${String(change.operation)}${path}${fileType}`
}

function diffLocations(
  diff: acp.Diff,
  platform: Platform = process.platform as Platform,
): ToolEntry['locations'] {
  const locations: ToolEntry['locations'] = []
  const seen = new Set<string>()
  const push = (raw: unknown): void => {
    if (typeof raw !== 'string' || raw === '') return
    const normalized = normalizeLocalPath(raw, platform)
    if (seen.has(normalized)) return
    seen.add(normalized)
    locations.push({ path: normalized })
  }
  for (const change of diff.changes) {
    if (acp.DiffChange.isMove(change)) {
      push(change.oldPath)
    }
    push((change as Record<string, unknown>).path)
  }
  return locations
}

/**
 * Renders an ACP v2 structured `Diff` (`changes` + optional `patch`) into a markdown ToolContent
 * item compatible with Kettu's current thread model.
 */
export function mapV2Diff(
  diff: acp.Diff,
  platform: Platform = process.platform as Platform,
): ToolContent {
  const sections: string[] = []
  if (diff.changes.length > 0) {
    sections.push(diff.changes.map((c) => `- ${diffChangeSummary(c, platform)}`).join('\n'))
  }
  if (diff.patch && typeof diff.patch.text === 'string' && diff.patch.text.trim() !== '') {
    const lang = diff.patch.format === 'git_patch' ? 'diff' : ''
    sections.push(`\`\`\`${lang}\n${toLf(diff.patch.text).replace(/\n$/, '')}\n\`\`\``)
  }
  return { type: 'markdown', markdown: sections.join('\n\n') }
}

export interface V2MapOptions {
  sessionId?: string
  terminals?: V2TerminalTracker
  skills?: ReadonlySet<string>
  /** The agent's commands that stack at the start of a message. */
  stackable?: readonly string[]
  /** Message IDs submitted by this client in the live turn, whose echoed updates are skipped. */
  echoedUserMessages?: ReadonlySet<string>
}

export function mapV2ToolContent(
  item: acp.ToolCallContent,
  toolCallId: string,
  ctx: MapperContext,
  options?: V2MapOptions,
): ToolContent {
  if (acp.ToolCallContent.isContent(item)) {
    return acp.ContentBlock.isText(item.content)
      ? { type: 'markdown', markdown: toLf(item.content.text) }
      : { type: 'ref', ref: mapV2ContentRef(item.content) }
  }
  if (acp.ToolCallContent.isDiff(item)) {
    return mapV2Diff(item, ctx.platform ?? (process.platform as Platform))
  }
  if (acp.ToolCallContent.isTerminal(item)) {
    if (options?.terminals && options.sessionId) {
      const state = options.terminals.linkToolCall(
        options.sessionId,
        item.terminalId,
        toolCallId,
        ctx.now,
      )
      const rendered = options.terminals.formatMarkdown(state)
      if (rendered !== '') return { type: 'markdown', markdown: rendered }
      if (state.command) {
        return { type: 'markdown', markdown: `\`$ ${state.command}\`` }
      }
    }
    return {
      type: 'ref',
      ref: { kind: 'unsupported', label: t('content.terminal', { id: item.terminalId }) },
    }
  }
  if (acp.ToolCallContent.isSession(item)) {
    const targetId = ctx.sessionIdFor(item.sessionId) ?? item.sessionId
    return { type: 'markdown', markdown: `Session \`${targetId}\`` }
  }
  return { type: 'ref', ref: { kind: 'unsupported', label: t('content.unknownTool') } }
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

function mapToolKind(kind: string | null | undefined): ToolKind {
  return kind && TOOL_KINDS.has(kind) ? (kind as ToolKind) : 'other'
}

function mapToolStatus(status: string | null | undefined): ToolEntry['status'] {
  switch (status) {
    case 'pending':
    case 'in_progress':
    case 'completed':
    case 'failed':
    case 'cancelled':
      return status
    case 'paused':
      return 'in_progress'
    default:
      return 'pending'
  }
}

function mapToolLocations(
  locations: readonly acp.ToolCallLocation[],
  platform: Platform = process.platform as Platform,
): ToolEntry['locations'] {
  return locations.map((location) => {
    const path = normalizeLocalPath(location.path, platform)
    return location.line == null ? { path } : { path, line: location.line }
  })
}

function mapMessageChunk(
  ctx: MapperContext,
  out: Output,
  kind: 'agent' | 'thought',
  chunk: acp.ContentChunk,
): void {
  const existingId = findMessageEntryId(ctx, kind, chunk.messageId)
  const existing = existingId ? ctx.thread.byId[existingId] : undefined
  let text = acp.ContentBlock.isText(chunk.content) ? chunk.content.text : null
  if (text !== null && kind === 'agent' && !ctx.replaying) {
    const shown = existing?.kind === 'agent' ? existing : null
    text = withoutRepeatedReply(text, shown, chunk.messageId, ctx.scope)
    if (text === null) return
  }

  if (existing && existing.kind === kind) {
    if (text !== null) {
      if (text !== '') {
        out.patches.push({ op: 'entry.appendText', id: existing.id, text })
      }
    } else if (existing.kind === 'agent') {
      out.patches.push({
        op: 'entry.update',
        id: existing.id,
        changes: { attachments: [...existing.attachments, mapV2ContentRef(chunk.content)] },
      })
    } else {
      out.effects.push({
        kind: 'ignored',
        variant: 'agent_thought_chunk',
        detail: `${String(chunk.content.type)} content in a thought`,
      })
    }
    return
  }

  if (kind === 'thought' && text === null) {
    out.effects.push({
      kind: 'ignored',
      variant: 'agent_thought_chunk',
      detail: `${String(chunk.content.type)} content in a thought`,
    })
    return
  }

  const id = messageEntryId(ctx, kind, chunk.messageId) ?? ctx.nextId()
  const streaming = !ctx.replaying
  if (kind === 'agent') {
    addEntry(ctx, out, {
      kind: 'agent',
      id,
      markdown: text ?? '',
      attachments: text === null ? [mapV2ContentRef(chunk.content)] : [],
      streaming,
      ...(streaming ? { at: ctx.now } : {}),
    })
  } else {
    addEntry(ctx, out, { kind: 'thought', id, markdown: text!, streaming })
    if (streaming) ctx.scope.thoughts.set(id, ctx.now)
  }
}

function mapWholeMessage(
  ctx: MapperContext,
  out: Output,
  kind: 'agent' | 'thought',
  update: acp.AgentMessage | acp.AgentThought,
): void {
  const id = messageEntryId(ctx, kind, update.messageId) ?? ctx.nextId()
  const existing = ctx.thread.byId[id]

  // Omitted `content` leaves existing content unchanged (metadata-only patch).
  if (update.content === undefined) {
    if (existing) return
    const streaming = !ctx.replaying
    if (kind === 'agent') {
      addEntry(ctx, out, {
        kind: 'agent',
        id,
        markdown: '',
        attachments: [],
        streaming,
        ...(streaming ? { at: ctx.now } : {}),
      })
    } else {
      addEntry(ctx, out, { kind: 'thought', id, markdown: '', streaming })
      if (streaming) ctx.scope.thoughts.set(id, ctx.now)
    }
    return
  }

  const blocks = update.content ?? []
  const textParts: string[] = []
  const attachments: ContentRef[] = []
  for (const block of blocks) {
    if (acp.ContentBlock.isText(block)) textParts.push(block.text)
    else if (kind === 'agent') attachments.push(mapV2ContentRef(block))
  }
  const markdown = textParts.join('')

  if (existing && existing.kind === kind) {
    const changes: EntryChanges = kind === 'agent' ? { markdown, attachments } : { markdown }
    out.patches.push({ op: 'entry.update', id: existing.id, changes })
    return
  }

  const streaming = !ctx.replaying
  if (kind === 'agent') {
    addEntry(ctx, out, {
      kind: 'agent',
      id,
      markdown,
      attachments,
      streaming,
      ...(streaming ? { at: ctx.now } : {}),
    })
  } else {
    addEntry(ctx, out, { kind: 'thought', id, markdown, streaming })
    if (streaming) ctx.scope.thoughts.set(id, ctx.now)
  }
}

function mapUserChunk(
  ctx: MapperContext,
  out: Output,
  chunk: acp.ContentChunk,
  options?: V2MapOptions,
): void {
  // In a live turn the host already added the user entry when it sent the prompt.
  if (!ctx.replaying && options?.echoedUserMessages?.has(chunk.messageId)) return
  if (!ctx.replaying) return

  const existingId = findMessageEntryId(ctx, 'user', chunk.messageId)
  const last = lastEntry(ctx.thread)
  const target = existingId
    ? ctx.thread.byId[existingId]
    : last?.kind === 'user' && !chunk.messageId
      ? last
      : undefined
  if (target?.kind === 'user') {
    const upgraded = acp.ContentBlock.isText(chunk.content)
      ? upgradeContext(target.content, chunk.content.text)
      : null
    if (upgraded) {
      out.patches.push({ op: 'entry.update', id: target.id, changes: { content: upgraded } })
      return
    }
    const parts = acp.ContentBlock.isText(chunk.content)
      ? parseReplayedText(chunk.content.text, target.id, target.content, out)
      : mapV2ReplayedBlock(chunk.content, target.id, target.content, out)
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
  if (acp.ContentBlock.isText(content)) {
    const text = withoutAhead(content.text)
    if (text === '' && content.text !== '') return
    content = { ...content, text }
  }
  ctx.scope.planId = null
  const id = messageEntryId(ctx, 'user', chunk.messageId) ?? ctx.nextId()
  const parts = acp.ContentBlock.isText(content)
    ? parseReplayedText(content.text, id, [], out)
    : mapV2ReplayedBlock(content, id, [], out)
  addEntry(ctx, out, {
    kind: 'user',
    id,
    content: parts ?? [mapV2UserContent(content)],
  })
}

function mapUserMessage(
  ctx: MapperContext,
  out: Output,
  update: acp.UserMessage,
  options?: V2MapOptions,
): void {
  if (!ctx.replaying && options?.echoedUserMessages?.has(update.messageId)) return
  if (!ctx.replaying) return

  const id = messageEntryId(ctx, 'user', update.messageId) ?? ctx.nextId()
  const existing = ctx.thread.byId[id]
  if (update.content === undefined) {
    if (existing) return
    ctx.scope.planId = null
    addEntry(ctx, out, { kind: 'user', id, content: [] })
    return
  }

  const blocks = update.content ?? []
  let content: UserContent[] = []
  for (const rawBlock of blocks) {
    let block = rawBlock
    if (acp.ContentBlock.isText(block)) {
      const stripped = withoutAhead(block.text)
      if (stripped === '' && block.text !== '') continue
      block = { ...block, text: stripped }
    }
    const upgraded = acp.ContentBlock.isText(block) ? upgradeContext(content, block.text) : null
    if (upgraded) {
      content = upgraded
      continue
    }
    const parts = acp.ContentBlock.isText(block)
      ? parseReplayedText(block.text, id, content, out)
      : mapV2ReplayedBlock(block, id, content, out)
    content = parts ? appendContent(content, parts) : appendUserContent(content, block)
  }

  if (existing?.kind === 'user') {
    out.patches.push({ op: 'entry.update', id: existing.id, changes: { content } })
    return
  }
  ctx.scope.planId = null
  addEntry(ctx, out, { kind: 'user', id, content })
}

function mapToolCallUpdate(
  ctx: MapperContext,
  out: Output,
  update: acp.ToolCallUpdate,
  options?: V2MapOptions,
  question?: string,
): string {
  const id = toolEntryId(ctx, update.toolCallId)
  const existing = ctx.thread.byId[id]
  const changes: Partial<Omit<ToolEntry, 'kind' | 'id'>> = {}

  if (update.title !== undefined) {
    changes.title = update.title === null ? t('content.toolCall') : update.title
  }
  if (update.kind !== undefined) {
    changes.toolKind = mapToolKind(update.kind)
  }
  if (update.status !== undefined) {
    changes.status = mapToolStatus(update.status)
  }

  const platform = ctx.platform ?? (process.platform as Platform)
  const derivedLocations: ToolEntry['locations'] = []
  if (update.content !== undefined) {
    if (update.content === null) {
      changes.content = []
    } else {
      changes.content = update.content.map((item) => {
        if (acp.ToolCallContent.isDiff(item)) {
          derivedLocations.push(...diffLocations(item, platform))
        }
        return mapV2ToolContent(item, update.toolCallId, ctx, options)
      })
    }
  }
  if (update.locations !== undefined) {
    changes.locations =
      update.locations === null ? [] : mapToolLocations(update.locations, platform)
  } else if (
    derivedLocations.length > 0 &&
    (!existing || (existing.kind === 'tool' && existing.locations.length === 0))
  ) {
    changes.locations = derivedLocations
  }

  if (update.rawInput !== undefined) {
    if (update.rawInput === null) {
      changes.rawInput = undefined
      changes.description = undefined
    } else {
      const raw = rawInputText(update.rawInput)
      if (raw !== undefined) changes.rawInput = raw
      const description = commandDescription(update.rawInput)
      if (description !== undefined) changes.description = description
    }
  }
  if (question !== undefined) changes.question = question

  const rawOutput = (update as { rawOutput?: unknown }).rawOutput
  const effectiveTitle = changes.title ?? (existing?.kind === 'tool' ? existing.title : undefined)
  const effectiveStatus =
    changes.status ?? (existing?.kind === 'tool' ? existing.status : undefined)
  const rawOutputCommand = rawOutputHookCommand(rawOutput)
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
  if (effectiveStatus === 'failed' && effectiveContent.length === 0 && rawOutput != null) {
    const hasRawCommand = Boolean(
      changes.rawInput ?? (existing?.kind === 'tool' ? existing.rawInput : undefined),
    )
    const failureText = formatRawToolFailureOutput(rawOutput, {
      includeCommand: !hasRawCommand,
    })
    if (failureText !== null) {
      changes.content = [{ type: 'markdown', markdown: toLf(failureText) }]
    }
  }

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
    locations: changes.locations ?? derivedLocations,
    permission: null,
    permissionResult: null,
    ...(changes.rawInput !== undefined ? { rawInput: changes.rawInput } : {}),
    ...(changes.description !== undefined ? { description: changes.description } : {}),
    ...(question !== undefined ? { question } : {}),
  }
  addEntry(ctx, out, entry)
  toolEffects(out, update.toolCallId, id, null, entry)
  return id
}

function mapToolCallContentChunk(
  ctx: MapperContext,
  out: Output,
  chunk: acp.ToolCallContentChunk,
  options?: V2MapOptions,
): void {
  const platform = ctx.platform ?? (process.platform as Platform)
  const id = toolEntryId(ctx, chunk.toolCallId)
  const existing = ctx.thread.byId[id]
  const item = mapV2ToolContent(chunk.content, chunk.toolCallId, ctx, options)

  if (existing?.kind === 'tool') {
    const content = [...existing.content]
    const last = content[content.length - 1]
    if (item.type === 'markdown' && last?.type === 'markdown') {
      content[content.length - 1] = {
        ...last,
        markdown: last.markdown + item.markdown,
      }
    } else {
      content.push(item)
    }
    const changes: EntryChanges = { content }
    if (acp.ToolCallContent.isDiff(chunk.content) && existing.locations.length === 0) {
      const locs = diffLocations(chunk.content, platform)
      if (locs.length > 0) (changes as Partial<ToolEntry>).locations = locs
    }
    out.patches.push({ op: 'entry.update', id, changes })
    return
  }

  const locations = acp.ToolCallContent.isDiff(chunk.content)
    ? diffLocations(chunk.content, platform)
    : []
  const entry: ToolEntry = {
    kind: 'tool',
    id,
    title: t('content.toolCall'),
    toolKind: 'other',
    status: 'in_progress',
    content: [item],
    locations,
    permission: null,
    permissionResult: null,
  }
  addEntry(ctx, out, entry)
  toolEffects(out, chunk.toolCallId, id, null, entry)
}

function mapPlanPriority(priority: string): PlanItem['priority'] {
  if (priority === 'high' || priority === 'medium' || priority === 'low') return priority
  return 'medium'
}

function mapPlanStatus(status: string): PlanItem['status'] {
  if (status === 'pending' || status === 'in_progress' || status === 'completed') return status
  if (status === 'cancelled') return 'completed'
  return 'pending'
}

function mapPlanUpdate(ctx: MapperContext, out: Output, update: acp.PlanUpdate): void {
  const plan = update.plan
  const id = planEntryId(ctx, plan.planId)
  let items: PlanItem[]
  if (acp.PlanUpdateContent.isItems(plan)) {
    items = plan.entries.map((entry) => ({
      content: entry.content,
      priority: mapPlanPriority(entry.priority),
      status: mapPlanStatus(entry.status),
    }))
  } else if (acp.PlanUpdateContent.isMarkdown(plan)) {
    const content = plan.content.trim()
    items = content ? [{ content, priority: 'medium', status: 'in_progress' }] : []
  } else {
    out.effects.push({
      kind: 'ignored',
      variant: 'plan_update',
      detail: `unsupported plan type ${String(plan.type)}`,
    })
    return
  }

  const existing = ctx.thread.byId[id]
  if (existing?.kind === 'plan') {
    out.patches.push({ op: 'entry.update', id, changes: { items } })
    return
  }
  ctx.scope.planId = id
  addEntry(ctx, out, { kind: 'plan', id, items })
}

function mapPlanRemoved(ctx: MapperContext, out: Output, update: acp.PlanRemoved): void {
  const id = findPlanEntryId(ctx, update.planId)
  const existing = id ? ctx.thread.byId[id] : undefined
  if (id && existing?.kind === 'plan') {
    out.patches.push({ op: 'entry.update', id, changes: { items: [] } })
  }
  if (id && ctx.scope.planId === id) ctx.scope.planId = null
}

const CONFIG_CATEGORIES: ReadonlySet<string> = new Set([
  'mode',
  'model',
  'model_config',
  'thought_level',
])

function mapV2ConfigOption(option: acp.SessionConfigOption): ConfigOption | null {
  // ACP 上下文窗口选项归入 `model_config`，与模型和思考强度保持同一层级管理。
  const category: ConfigOption['category'] =
    option.category && CONFIG_CATEGORIES.has(option.category)
      ? (option.category as ConfigOption['category'])
      : option.category === 'context_window' ||
          (option.configId === 'context_window' && acp.SessionConfigOption.isSelect(option))
        ? 'model_config'
        : 'other'
  const base = {
    id: option.configId,
    name: option.name,
    ...(option.description ? { description: option.description } : {}),
    category,
  }
  if (acp.SessionConfigOption.isBoolean(option)) {
    return { ...base, type: 'boolean', value: option.currentValue }
  }
  if (acp.SessionConfigOption.isSelect(option)) {
    const choices: NonNullable<ConfigOption['choices']> = []
    for (const item of option.options) {
      if ('groupId' in item) {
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

export function mapV2Config(
  options: readonly acp.SessionConfigOption[] | null | undefined,
): ConfigOption[] {
  return (options ?? [])
    .map(mapV2ConfigOption)
    .filter((option): option is ConfigOption => option !== null)
}

export function mapV2Commands(
  commands: readonly acp.AvailableCommand[] | null | undefined,
  skills?: ReadonlySet<string>,
  stackable?: readonly string[],
): SlashCommand[] {
  const listed = new Map<string, SlashCommand>()
  for (const command of commands ?? []) {
    if (acp.AvailableCommand.isCommand(command)) {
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
      const hint =
        command.input && acp.AvailableCommandInput.isText(command.input)
          ? command.input.hint
          : undefined
      listed.set(command.name, {
        name: command.name,
        description: command.description,
        ...(hint ? { inputHint: hint } : {}),
        ...(isSkill ? { kind: 'skill' as const } : {}),
        ...(agentBuiltin ? { agentBuiltin: true } : {}),
      })
    } else if (acp.AvailableCommand.isSkill(command)) {
      const existing = listed.get(command.name)
      if (existing) {
        if (existing.kind !== 'skill') {
          const next: SlashCommand = { ...existing, kind: 'skill' }
          delete next.agentBuiltin
          listed.set(command.name, next)
        }
        continue
      }
      listed.set(command.name, {
        name: command.name,
        description: command.description,
        kind: 'skill',
      })
    }
  }
  return markStackable([...listed.values()], stackable)
}

export function mapV2AuthMethod(method: acp.AuthMethod): AuthMethodInfo {
  if (acp.AuthMethod.isTerminal(method)) {
    const env: Record<string, string> = {}
    for (const entry of method.env ?? []) {
      env[entry.name] = entry.value
    }
    return {
      id: method.methodId,
      name: method.name,
      ...(method.description ? { description: method.description } : {}),
      type: 'terminal',
      args: [...(method.args ?? [])],
      env,
    }
  }
  if (acp.AuthMethod.isAgent(method)) {
    return {
      id: method.methodId,
      name: method.name,
      ...(method.description ? { description: method.description } : {}),
      type: 'agent',
      args: [],
      env: {},
    }
  }
  const raw = method as Record<string, unknown>
  const meta =
    typeof raw._meta === 'object' && raw._meta !== null
      ? (raw._meta as Record<string, unknown>)
      : null
  const envVars: { name: string; optional: boolean }[] = []
  const rawVars = raw.vars ?? meta?.vars
  if (Array.isArray(rawVars)) {
    const seen = new Set<string>()
    for (const item of rawVars) {
      if (typeof item !== 'object' || item === null) continue
      const { name, optional } = item as { name?: unknown; optional?: unknown }
      if (typeof name !== 'string' || name === '' || seen.has(name)) continue
      seen.add(name)
      envVars.push({ name, optional: optional === true })
    }
  }
  const isEnv = method.type === '_env_var' || envVars.length > 0
  return {
    id: method.methodId,
    name: method.name,
    ...(typeof raw.description === 'string' && raw.description !== ''
      ? { description: raw.description }
      : {}),
    type: isEnv ? 'env' : 'agent',
    args: [],
    env: {},
    ...(isEnv ? { envVars } : {}),
  }
}

export function mapV2TokenTotals(usage: acp.Usage | null | undefined): TokenTotals | null {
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

export function mapV2SubagentState(
  state: acp.StateUpdate | null | undefined,
): SubagentState | undefined {
  if (state === undefined) return undefined
  if (state === null) return { kind: 'cleared' }
  if (acp.StateUpdate.isRunning(state)) return { kind: 'running' }
  if (acp.StateUpdate.isRequiresAction(state)) return { kind: 'requires_action' }
  if (acp.StateUpdate.isIdle(state)) {
    const stopReason = typeof state.stopReason === 'string' ? state.stopReason : null
    const idleError = acp.IdleStateUpdate.isError(state) ? state.error : null
    const error =
      stopReason === 'error'
        ? {
            message: idleError?.message ?? t('session.subagent.failed'),
            ...(idleError?.data !== undefined ? { detail: JSON.stringify(idleError.data) } : {}),
          }
        : null
    return {
      kind: 'idle',
      stopReason,
      error,
      tokens: mapV2TokenTotals(state.usage),
    }
  }
  return { kind: 'unknown' }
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
  let status: CompactionStatus | null = null
  if (update.status === null) {
    status = 'in_progress'
  } else if (typeof update.status === 'string' && COMPACTION_STATUSES.has(update.status)) {
    status = update.status as CompactionStatus
  }
  const summary =
    update.summary !== undefined
      ? update.summary === null
        ? ''
        : blocksText(update.summary)
      : null
  const errorText = status === 'failed' && update.error ? update.error : null

  if (existing?.kind === 'compaction') {
    const changes: { status?: CompactionStatus; summary?: string } = {}
    if (status) changes.status = status
    if (summary !== null) changes.summary = summary
    else if (errorText && existing.summary === '') changes.summary = errorText
    if (Object.keys(changes).length > 0) out.patches.push({ op: 'entry.update', id, changes })
    return
  }
  addEntry(ctx, out, {
    kind: 'compaction',
    id,
    status: status ?? 'in_progress',
    summary: summary ?? errorText ?? '',
  })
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
  const sender =
    update.senderSessionId === null
      ? null
      : update.senderSessionId
        ? ctx.sessionIdFor(update.senderSessionId)
        : undefined
  if (existing?.kind === 'session_message') {
    const changes: { content?: UserContent[]; senderId?: string | null } = {}
    if (chunk) changes.content = appendUserContent(existing.content, chunk)
    else if (update.content !== undefined) {
      changes.content = (update.content ?? []).map(mapV2UserContent)
    }
    if (sender !== undefined) changes.senderId = sender
    if (Object.keys(changes).length > 0) out.patches.push({ op: 'entry.update', id, changes })
    return
  }
  addEntry(ctx, out, {
    kind: 'session_message',
    id,
    senderId: sender ?? null,
    content: chunk ? [mapV2UserContent(chunk)] : (update.content ?? []).map(mapV2UserContent),
  })
}

function parseTime(value: string | null | undefined, fallback: number): number {
  if (!value) return fallback
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : fallback
}

function isRequest(ctx: MapperContext, used: number, rateLimit: boolean): boolean {
  if (ctx.replaying || ctx.cancelling || rateLimit || used <= 0) return false
  return used !== ctx.thread.session.usage?.used
}

function syncTerminalToTools(
  ctx: MapperContext,
  out: Output,
  terminals: V2TerminalTracker,
  terminalId: string,
  appended: string | null,
  sessionId: string,
): void {
  const state = terminals.get(sessionId, terminalId)
  if (!state || state.toolCallIds.size === 0) return
  for (const toolCallId of state.toolCallIds) {
    const entryId = findToolEntryId(ctx, toolCallId)
    const existing = entryId ? ctx.thread.byId[entryId] : undefined
    if (!entryId || existing?.kind !== 'tool') continue
    if (appended !== null && appended !== '') {
      out.patches.push({ op: 'entry.appendOutput', id: entryId, text: appended })
    } else {
      const rendered = terminals.formatMarkdown(state)
      const content: ToolContent[] =
        rendered !== '' ? [{ type: 'markdown', markdown: rendered }] : []
      out.patches.push({ op: 'entry.update', id: entryId, changes: { content } })
    }
  }
}

/** Maps one ACP v2 `session/update`. Unknown variants are ignored safely and reported. */
export function mapV2SessionUpdate(
  update: acp.SessionUpdate,
  ctx: MapperContext,
  options?: V2MapOptions,
): MapperOutput {
  const out = new Output()

  if (acp.SessionUpdate.isUserMessageChunk(update)) {
    mapUserChunk(ctx, out, update, options)
    return out
  }
  if (acp.SessionUpdate.isUserMessage(update)) {
    mapUserMessage(ctx, out, update, options)
    return out
  }
  if (acp.SessionUpdate.isAgentMessageChunk(update)) {
    mapMessageChunk(ctx, out, 'agent', update)
    return out
  }
  if (acp.SessionUpdate.isAgentMessage(update)) {
    mapWholeMessage(ctx, out, 'agent', update)
    return out
  }
  if (acp.SessionUpdate.isAgentThoughtChunk(update)) {
    mapMessageChunk(ctx, out, 'thought', update)
    return out
  }
  if (acp.SessionUpdate.isAgentThought(update)) {
    mapWholeMessage(ctx, out, 'thought', update)
    return out
  }
  if (acp.SessionUpdate.isToolCallUpdate(update)) {
    mapToolCallUpdate(ctx, out, update, options)
    return out
  }
  if (acp.SessionUpdate.isToolCallContentChunk(update)) {
    mapToolCallContentChunk(ctx, out, update, options)
    return out
  }
  if (acp.SessionUpdate.isTerminalUpdate(update)) {
    if (options?.terminals && options.sessionId) {
      const { outputReplaced } = options.terminals.applyUpdate(options.sessionId, update, ctx.now)
      if (outputReplaced) {
        syncTerminalToTools(ctx, out, options.terminals, update.terminalId, null, options.sessionId)
      }
    }
    return out
  }
  if (acp.SessionUpdate.isTerminalOutputChunk(update)) {
    if (options?.terminals && options.sessionId) {
      const { appended } = options.terminals.applyChunk(options.sessionId, update, ctx.now)
      if (appended !== '') {
        syncTerminalToTools(
          ctx,
          out,
          options.terminals,
          update.terminalId,
          appended,
          options.sessionId,
        )
      }
    }
    return out
  }
  if (acp.SessionUpdate.isPlanUpdate(update)) {
    mapPlanUpdate(ctx, out, update)
    return out
  }
  if (acp.SessionUpdate.isPlanRemoved(update)) {
    mapPlanRemoved(ctx, out, update)
    return out
  }
  if (acp.SessionUpdate.isAvailableCommandsUpdate(update)) {
    out.patches.push({
      op: 'session.update',
      changes: {
        commands: mapV2Commands(update.availableCommands, options?.skills, options?.stackable),
      },
    })
    return out
  }
  if (acp.SessionUpdate.isConfigOptionUpdate(update)) {
    out.patches.push({
      op: 'session.update',
      changes: {
        config: mergeConfig(ctx.thread.session.config, mapV2Config(update.configOptions)),
      },
    })
    return out
  }
  if (acp.SessionUpdate.isSessionInfoUpdate(update)) {
    const changes: { title?: string | null; updatedAt: number } = {
      updatedAt: parseTime(update.updatedAt, ctx.now),
    }
    const title = typeof update.title === 'string' ? titleWithoutAhead(update.title) : update.title
    const firstMessage = firstUserMessage(ctx.thread)
    if (
      title !== undefined &&
      title !== '' &&
      (title === null ||
        (!repeatsFirstMessage(title, firstMessage) && !isPreambleSummaryTitle(title, firstMessage)))
    ) {
      changes.title = title
      out.effects.push({ kind: 'title', title })
    }
    out.patches.push({ op: 'session.update', changes })
    return out
  }
  if (acp.SessionUpdate.isUsageUpdate(update)) {
    const previous = ctx.thread.session.usage
    const rateLimit = update._meta?.['_claude/rateLimit']
    // In ACP v2, `used` and `size` may be omitted (preserve previous) or null (reset to 0).
    const used = update.used === undefined ? (previous?.used ?? 0) : (update.used ?? 0)
    const size = update.size === undefined ? (previous?.size ?? 0) : (update.size ?? 0)
    const request = isRequest(ctx, used, rateLimit !== undefined)
    const keepPending = Boolean(previous?.pending && used === 0 && !request)
    const cache = keepPending
      ? undefined
      : request
        ? { lastRequestAt: ctx.now, ttl: previous?.cache?.ttl ?? null }
        : previous?.cache
    // ACP v2 中 `cost` 具备三态语义：省略沿用旧值、null 显式清空、无效空货币码忽略并保留旧值。
    const cost = normalizeUsageCost(update.cost, previous?.cost, ctx.thread.session.agentId)
    out.patches.push({
      op: 'session.update',
      changes: {
        usage: {
          used: keepPending ? 0 : used,
          size,
          cost,
          tokens: previous?.tokens ?? null,
          ...(cache ? { cache } : {}),
          ...(keepPending ? { pending: true } : {}),
        },
      },
    })
    if (request) out.effects.push({ kind: 'request' })
    out.effects.push(...rateLimitEffects(rateLimit, ctx.now))
    return out
  }
  if (acp.SessionUpdate.isNotice(update)) {
    addEntry(ctx, out, {
      kind: 'notice',
      id: ctx.nextId(),
      severity: NOTICE_SEVERITIES.has(update.severity) ? (update.severity as 'info') : 'info',
      title: update.title,
      ...(update.description ? { description: update.description } : {}),
    })
    return out
  }
  if (acp.SessionUpdate.isCompactionUpdate(update)) {
    mapCompaction(ctx, out, update)
    return out
  }
  if (acp.SessionUpdate.isCompactionSummaryChunk(update)) {
    const id = compactionEntryId(ctx, update.compactionId)
    const text = acp.ContentBlock.isText(update.content) ? update.content.text : ''
    if (ctx.thread.byId[id]?.kind === 'compaction') {
      if (text !== '') out.patches.push({ op: 'entry.appendText', id, text })
    } else {
      addEntry(ctx, out, { kind: 'compaction', id, status: 'in_progress', summary: text })
    }
    return out
  }
  if (acp.SessionUpdate.isSubagentUpdate(update)) {
    const effect: Extract<MapperEffect, { kind: 'subagent' }> = {
      kind: 'subagent',
      sessionId: update.sessionId,
    }
    if (update.title !== undefined) effect.title = update.title
    if (update.description !== undefined) effect.description = update.description
    if (update.capabilities !== undefined) effect.canCancel = update.capabilities?.cancel != null
    const state = mapV2SubagentState(update.state)
    if (state) effect.state = state
    out.effects.push(effect)
    return out
  }
  if (acp.SessionUpdate.isSessionMessage(update)) {
    mapSessionMessage(ctx, out, update, null)
    return out
  }
  if (acp.SessionUpdate.isSessionMessageChunk(update)) {
    mapSessionMessage(ctx, out, { messageId: update.messageId }, update.content)
    return out
  }
  if (acp.SessionUpdate.isPromptSuggestionsUpdate(update)) {
    const first = update.suggestions?.[0]
    const suggested = first ? blocksText(first.prompt).trim() : ''
    if (suggested !== '') {
      out.effects.push({ kind: 'suggestion', text: suggested })
    }
    return out
  }
  if (acp.SessionUpdate.isStateUpdate(update) || acp.SessionUpdate.isReplayComplete(update)) {
    // Handled by `AcpV2Connection`'s session lifecycle state machine.
    return out
  }

  const retry = parseAcpRetryUpdate(update, ctx.now)
  if (retry) {
    out.effects.push(retry)
    return out
  }

  out.effects.push({
    kind: 'ignored',
    variant: String(update.sessionUpdate),
    detail: 'not shown by Kettu',
  })
  return out
}

const PERMISSION_KINDS: ReadonlySet<string> = new Set([
  'allow_once',
  'allow_always',
  'reject_once',
  'reject_always',
])

export function mapV2PermissionOptions(
  options: readonly acp.PermissionOption[],
): PendingPermission['options'] {
  return options.map((option) => ({
    id: option.optionId,
    name: option.name,
    kind: (PERMISSION_KINDS.has(option.kind) ? option.kind : 'reject_once') as PermissionKind,
  }))
}

/**
 * Maps an ACP v2 `session/request_permission` payload (which separates prompt copy from an
 * optional `tool_call` or `command` subject) into the tool entry Kettu anchors the card on.
 */
export function mapV2PermissionRequest(
  params: acp.RequestPermissionRequest,
  ctx: MapperContext,
  options?: V2MapOptions,
): {
  toolCallId: string
  entryId: string
  output: MapperOutput
  options: PendingPermission['options']
  reason?: string
} {
  const out = new Output()
  const mappedOptions = mapV2PermissionOptions(params.options)
  const subject = params.subject
  const reason = params.description ?? undefined

  if (subject && acp.RequestPermissionSubject.isToolCall(subject)) {
    const entryId = mapToolCallUpdate(ctx, out, subject.toolCall, options)
    return {
      toolCallId: subject.toolCall.toolCallId,
      entryId,
      output: out,
      options: mappedOptions,
      ...(reason ? { reason } : {}),
    }
  }

  if (subject && acp.RequestPermissionSubject.isCommand(subject)) {
    const toolCallId = subject.toolCallId ?? `perm-cmd-${ctx.nextId()}`
    const synthetic: acp.ToolCallUpdate = {
      toolCallId,
      title: params.title,
      kind: 'execute',
      status: 'pending',
      rawInput: { command: subject.command, cwd: subject.cwd },
      ...(subject.terminalId
        ? { content: [{ type: 'terminal', terminalId: subject.terminalId }] }
        : {}),
    }
    const entryId = mapToolCallUpdate(ctx, out, synthetic, options)
    return {
      toolCallId,
      entryId,
      output: out,
      options: mappedOptions,
      ...(reason ? { reason } : {}),
    }
  }

  // Absent or unknown subject: anchor the card on a synthetic tool entry showing prompt copy.
  const toolCallId = `perm-${ctx.nextId()}`
  const entryId = toolEntryId(ctx, toolCallId)
  addEntry(ctx, out, {
    kind: 'tool',
    id: entryId,
    title: params.title,
    toolKind: 'other',
    status: 'pending',
    content: params.description ? [{ type: 'markdown', markdown: params.description }] : [],
    locations: [],
    permission: null,
    permissionResult: null,
  })
  return {
    toolCallId,
    entryId,
    output: out,
    options: mappedOptions,
    ...(reason ? { reason } : {}),
  }
}

/** Builds Kettu's neutral permission request from a mapped ACP v2 payload, tagging PowerShell on Windows. */
export function toV2PermissionRequest(
  mapped: ReturnType<typeof mapV2PermissionRequest>,
  extra?: {
    mcpTool?: PermissionRequest['mcpTool']
    platform?: Platform
    env?: Readonly<Record<string, string | undefined>>
  },
): PermissionRequest {
  const platform = extra?.platform ?? (process.platform as Platform)
  const shell =
    platform === 'win32' &&
    shellKindForPath(readWindowsEnv(extra?.env ?? {}, 'SHELL'), 'win32') !== 'posix'
      ? ('powershell' as const)
      : undefined
  return {
    toolCallId: mapped.toolCallId,
    toolEntryId: mapped.entryId,
    output: mapped.output,
    options: mapped.options,
    ...(shell ? { shell } : {}),
    ...(extra?.mcpTool !== undefined ? { mcpTool: extra.mcpTool } : {}),
    ...(mapped.reason ? { reason: mapped.reason } : {}),
  }
}
