// Turns DeepSeek Harness session events into the patches and effects every protocol's mapper
// produces. dsh commits a step's whole message at once, so replies, thoughts and tool calls arrive
// complete rather than as deltas.

import path from 'node:path'
import { crlfToLf, encodeOldEol } from '@shared/diff-hunks'
import type {
  BackgroundTaskView,
  PlanItem,
  TokenTotals,
  ToolContent,
  ToolEntry,
  ToolKind,
} from '@shared/thread'
import { addSpeedSample, latestTime, timeRequest } from '@shared/output-speed'
import { patchFiles } from '../cline/mapper'
import { fenced } from '../codex/mapper'
import { t } from '../i18n'
import { extractPatchInputPaths } from '../patch-paths'
import { isClaudeRowlessCall, isClaudeRowWhenFailed } from '../plan-tool'
import {
  addEntry,
  commandDescription,
  compactionEntryId,
  findActiveToolEntryId,
  findToolEntryId,
  messageEntryId,
  sanitizeModelRetryError,
  toLf,
  toolEffects,
  toolEntryId,
  type MapperContext,
  type MapperOutput,
} from '../session-updates'
import type { ContentBlock, EventData, FileChangeMeta, SessionEvent, TodoItem } from './protocol'

/** Output a tool printed, its start cut once it grows past this. */
const OUTPUT_LIMIT = 64 * 1024

const SHELL_TOOLS = new Set(['bash', 'pwsh'])
/** Tools whose call the thread shows another way, as the plan: dsh's own and Kettu's. */
function hidden(name: string): boolean {
  return name === 'todo_write' || isClaudeRowlessCall(name)
}

/** Calls that start a subagent, which shows as a session of its own instead of a row. */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(['subagent', 'subagent_fork'])

function output(): MapperOutput {
  return { patches: [], effects: [] }
}

function cut(text: string): string {
  return text.length > OUTPUT_LIMIT ? `…\n${text.slice(text.length - OUTPUT_LIMIT)}` : text
}

function parseArgs(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function absolute(cwd: string, file: string): string {
  return path.isAbsolute(file) ? file : path.resolve(cwd, file)
}

/** A file as a title names it: within the session's folder, by its path from there. */
function shown(cwd: string, file: string): string {
  const inside = path.relative(cwd, absolute(cwd, file))
  return inside === '' || inside.startsWith('..') || path.isAbsolute(inside) ? file : inside
}

function fileLocationsOf(args: Record<string, unknown>, cwd: string): ToolEntry['locations'] {
  const out: ToolEntry['locations'] = []
  const seen = new Set<string>()
  for (const key of ['file_path', 'path', 'filePath'] as const) {
    const candidate = str(args[key])
    if (!candidate) continue
    const resolved = absolute(cwd, candidate)
    if (!seen.has(resolved)) {
      seen.add(resolved)
      out.push({ path: resolved })
    }
  }
  return out
}

/** The text of a message's blocks of `type`, joined. */
function blockText(blocks: readonly ContentBlock[], type: 'text' | 'reasoning'): string {
  return blocks
    .flatMap((block) => (block.type === type ? [block.text] : []))
    .join('')
    .trim()
}

/** A dsh tool's MCP name `mcp__<server>__<tool>` as its parts, or null for a built-in tool. */
export function mcpTool(name: string): { server: string; tool: string } | null {
  const match = /^mcp__([A-Za-z0-9_-]{1,32})__(.+)$/.exec(name)
  return match ? { server: match[1]!, tool: match[2]! } : null
}

type ToolFacts = Pick<ToolEntry, 'title' | 'toolKind' | 'locations' | 'content'> &
  Pick<Partial<ToolEntry>, 'rawInput' | 'description' | 'question'>

/** What the thread shows of a call before its result: its title, kind, files and input. */
export function toolFacts(name: string, args: Record<string, unknown>, cwd: string): ToolFacts {
  const file = str(args.file_path) ?? str(args.path) ?? str(args.filePath)
  const fileLocations = fileLocationsOf(args, cwd)
  const at = (kind: ToolKind, title: string): ToolFacts => ({
    title,
    toolKind: kind,
    locations: fileLocations,
    content: [],
  })
  if (SHELL_TOOLS.has(name)) {
    const command = toLf(str(args.command) ?? '')
    const description = commandDescription(args)
    return {
      title: command || t('codex.tool.runCommand'),
      toolKind: 'execute',
      locations: [],
      content: [],
      ...(command ? { rawInput: command } : {}),
      ...(description ? { description } : {}),
    }
  }
  switch (name) {
    case 'read':
      return at('read', file ? t('codex.tool.readFile', { path: file }) : t('dsh.tool.read'))
    case 'read_image':
      return at('read', file ? t('codex.tool.viewImage', { path: file }) : t('dsh.tool.read'))
    case 'write': {
      const facts = at('edit', file ? t('dsh.tool.write', { path: file }) : t('dsh.tool.edit'))
      const content = str(args.content) ?? ''
      if (file)
        facts.content = [
          {
            type: 'diff',
            path: absolute(cwd, file),
            oldText: null,
            newText: crlfToLf(content),
            beforeUnknown: true,
          },
        ]
      return facts
    }
    case 'edit': {
      const facts = at('edit', file ? t('dsh.tool.editFile', { path: file }) : t('dsh.tool.edit'))
      const oldText = typeof args.old_string === 'string' ? args.old_string : null
      const newText = typeof args.new_string === 'string' ? args.new_string : null
      if (file && oldText !== null && newText !== null) {
        facts.content = [{ type: 'diff', path: absolute(cwd, file), oldText, newText }]
      }
      return facts
    }
    case 'apply_patch': {
      const input =
        str(args.input) ??
        str(args.patchText) ??
        str(args.patch_text) ??
        str(args.patch) ??
        str(args.diff) ??
        ''
      const files = input ? patchFiles(input, cwd) : []
      const paths = extractPatchInputPaths(args, cwd)
      const title =
        paths.length === 1
          ? t('dsh.tool.editFile', { path: shown(cwd, paths[0]!) })
          : t('codex.tool.editFiles')
      return {
        title,
        toolKind: 'edit',
        locations: paths.map((entry) => ({ path: entry })),
        content: files.map((entry) => ({ type: 'diff', ...entry })),
      }
    }
    case 'glob': {
      const pattern = str(args.pattern) ?? ''
      const where = str(args.path)
      return {
        title: where
          ? t('codex.tool.searchIn', { query: pattern, path: where })
          : t('codex.tool.search', { query: pattern }),
        toolKind: 'search',
        locations: [],
        content: [],
      }
    }
    case 'grep': {
      const pattern = str(args.pattern) ?? ''
      const where = str(args.path) ?? str(args.include)
      return {
        title: where
          ? t('codex.tool.searchIn', { query: pattern, path: where })
          : t('codex.tool.search', { query: pattern }),
        toolKind: 'search',
        locations: [],
        content: [],
      }
    }
    case 'web_search': {
      const queries = Array.isArray(args.queries)
        ? args.queries.filter((query): query is string => typeof query === 'string')
        : []
      return {
        title: queries.length
          ? t('codex.tool.webSearch', { query: queries.join(' · ') })
          : t('codex.tool.webSearchAll'),
        toolKind: 'search',
        locations: [],
        content: [],
      }
    }
    case 'web_fetch': {
      const url = str(args.url)
      return {
        title: url ? t('codex.tool.openPage', { url }) : t('dsh.tool.fetch'),
        toolKind: 'fetch',
        locations: [],
        content: [],
      }
    }
    case 'subagent':
    case 'subagent_fork':
      return {
        title: str(args.description) ?? t('codex.tool.agent.spawnAgent'),
        toolKind: 'other',
        locations: [],
        content: [],
      }
    case 'ask_user_question': {
      const first = Array.isArray(args.questions) ? (args.questions[0] as unknown) : null
      const question =
        typeof first === 'object' && first !== null
          ? str((first as Record<string, unknown>).question)
          : null
      return {
        title: question ?? t('dsh.tool.ask'),
        toolKind: 'other',
        locations: [],
        content: [],
        ...(question ? { question } : {}),
      }
    }
    case 'exit_plan_mode':
      return { title: t('dsh.tool.plan'), toolKind: 'switch_mode', locations: [], content: [] }
  }
  const mcp = mcpTool(name)
  if (mcp) {
    return {
      title: t('codex.tool.mcp', mcp),
      toolKind: 'other',
      locations: [],
      content: [],
      rawInput: JSON.stringify(args, null, 2),
    }
  }
  return {
    title: name,
    toolKind: 'other',
    locations: [],
    content: [],
    ...(Object.keys(args).length ? { rawInput: JSON.stringify(args, null, 2) } : {}),
  }
}

function isFileChange(meta: unknown): meta is FileChangeMeta {
  if (typeof meta !== 'object' || meta === null) return false
  const value = meta as Record<string, unknown>
  return (
    Array.isArray(value.diffs) &&
    (typeof value.path === 'string' || typeof value.stopped === 'boolean')
  )
}

/** A result's text as the tool's output: a shell's printed text fenced, others as written. */
function resultContent(name: string, text: string): ToolContent[] {
  if (text === '') return []
  if (SHELL_TOOLS.has(name)) return [{ type: 'markdown', markdown: fenced(cut(toLf(text))) }]
  return [{ type: 'markdown', markdown: cut(toLf(text)) }]
}

/** A step's tokens in Kettu's totals: dsh's counts do not overlap, as Kettu's do not. */
export function tokenTotals(usage: EventData['assistant/message']['usage']): TokenTotals | null {
  if (!usage) return null
  const cacheRead = usage.cacheReadTokens ?? null
  const cacheWrite = usage.cacheWriteTokens ?? null
  return {
    total: usage.inputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0) + usage.outputTokens,
    input: usage.inputTokens,
    output: usage.outputTokens,
    thought: usage.reasoningTokens ?? null,
    cacheRead,
    cacheWrite,
  }
}

function planItems(todos: readonly TodoItem[]): PlanItem[] {
  return todos.map((todo) => ({
    content: todo.content,
    priority: 'medium',
    status: todo.status === 'completed' || todo.status === 'in_progress' ? todo.status : 'pending',
  }))
}

interface Call {
  name: string
  args: Record<string, unknown>
}

export interface Job {
  id: string
  title: string
  shell: boolean
  command?: string
  status: BackgroundTaskView['status']
  startedAt: number
  endedAt: number | null
  summary: string | null
  /** Run in the background, or moved there, rather than within its call. */
  background: boolean
  userStopped?: boolean
}

/** One dsh session's mapper: what Kettu shows of its events. */
export class SessionMapper {
  private readonly calls = new Map<string, Call>()
  private readonly jobs = new Map<string, Job>()
  private contextWindow: number | null = null
  private planId: string | null = null
  /** When the session last sent the model something, for the next message's speed. */
  private sentAt: number | null = null

  constructor(private readonly cwd: string) {}

  /** The call `callId` names, for an approval or question about it. */
  call(callId: string): Call | null {
    return this.calls.get(callId) ?? null
  }

  /** The latest call to `name` that has no result yet, which a question without an id answers. */
  openCall(name: string, ctx: MapperContext): string | null {
    let found: string | null = null
    for (const [callId, call] of this.calls) {
      if (call.name !== name) continue
      const entryId = findToolEntryId(ctx, callId)
      const entry = entryId ? ctx.thread.byId[entryId] : undefined
      if (entry?.kind === 'tool' && entry.status !== 'completed' && entry.status !== 'failed') {
        found = callId
      }
    }
    return found
  }

  /** Adds a short command reply directly to the thread when no model turn ran. */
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

  /** Maps one event; null for one this mapper does not take. */
  event(event: SessionEvent, ctx: MapperContext): MapperOutput | null {
    const out = output()
    if (!ctx.replaying) this.timeMessage(ctx, out, event)
    switch (event.type) {
      case 'assistant/message':
        this.message(ctx, out, event.data as EventData['assistant/message'])
        break
      case 'tool/call':
        this.toolCall(ctx, out, event.data as EventData['tool/call'])
        break
      case 'tool/result':
        this.toolResult(ctx, out, event.data as EventData['tool/result'])
        break
      case 'request/context': {
        const data = event.data as EventData['request/context']
        if (typeof data.contextWindow === 'number') this.contextWindow = data.contextWindow
        break
      }
      case 'todo/write':
        this.plan(ctx, out, (event.data as EventData['todo/write']).todos)
        break
      case 'turn/start':
        this.planId = null
        break
      case 'compaction/start':
        this.compaction(ctx, out, event.data as EventData['compaction/start'], 'in_progress')
        break
      case 'compaction/end': {
        const data = event.data as EventData['compaction/end']
        this.compaction(ctx, out, data, data.error ? 'failed' : 'completed')
        break
      }
      case 'llm/retry': {
        const data = event.data as EventData['llm/retry']
        addEntry(ctx, out, {
          kind: 'notice',
          id: ctx.nextId(),
          severity: 'warning',
          title: t('dsh.notice.retry', {
            retry: data.retry,
            max: data.maxRetries ?? '?',
          }),
          description: data.failure.message,
        })
        const cleaned = data.failure.message ? sanitizeModelRetryError(data.failure.message) : ''
        out.effects.push({
          kind: 'modelRetry',
          attempt: data.retry,
          ...(typeof data.maxRetries === 'number' && data.maxRetries > 0
            ? { maxAttempts: data.maxRetries }
            : {}),
          ...(cleaned ? { error: cleaned } : {}),
          observedAt: ctx.now,
        })
        break
      }
      case 'job/registered':
      case 'job/settled':
        this.job(out, event.type, event.data, ctx.now)
        break
      default:
        return null
    }
    return out
  }

  /**
   * Times each request for its speed. dsh sends a message only once it is whole, so the request is
   * timed from when it went out: the turn's start, a tool's result, a retry or the message before.
   */
  private timeMessage(ctx: MapperContext, out: MapperOutput, event: SessionEvent): void {
    switch (event.type) {
      case 'turn/start':
      case 'tool/result':
      case 'request/context':
      case 'llm/retry':
        this.sentAt = ctx.now
        return
      case 'assistant/message': {
        const data = event.data as EventData['assistant/message']
        const sentAt = latestTime(this.sentAt, ctx.thread.session.turnStartedAt)
        this.sentAt = ctx.now
        if (!data.usage || data.interrupted || ctx.cancelling) return
        const sample = timeRequest(data.usage.outputTokens, sentAt, null, ctx.now)
        const session = ctx.thread.session
        const speed = sample && addSpeedSample(session.speed, sample, session.turnStartedAt)
        const totals = tokenTotals(data.usage)
        const lastRequest = totals
          ? {
              at: sentAt ?? ctx.now,
              input: totals.input,
              cacheRead: totals.cacheRead,
              cacheWrite: totals.cacheWrite,
              output: totals.output,
              ms: sentAt !== null && ctx.now >= sentAt ? ctx.now - sentAt : null,
            }
          : undefined
        if (speed || lastRequest) {
          out.patches.push({
            op: 'session.update',
            changes: { ...(speed ? { speed } : {}), ...(lastRequest ? { lastRequest } : {}) },
          })
        }
        return
      }
    }
  }

  private message(
    ctx: MapperContext,
    out: MapperOutput,
    data: EventData['assistant/message'],
  ): void {
    const { message } = data
    const thought = blockText(message.content, 'reasoning')
    if (thought) {
      // Both come in one event, so each gets an id of its own up front.
      const id = messageEntryId(ctx, 'thought', message.id, { preferSuffix: true }) ?? ctx.nextId()
      if (!ctx.thread.byId[id]) {
        addEntry(ctx, out, { kind: 'thought', id, markdown: thought, streaming: false })
      }
    }
    const text = blockText(message.content, 'text')
    if (text) {
      const id = messageEntryId(ctx, 'agent', message.id) ?? ctx.nextId()
      if (!ctx.thread.byId[id]) {
        addEntry(ctx, out, {
          kind: 'agent',
          id,
          markdown: text,
          attachments: [],
          streaming: false,
          ...(ctx.replaying ? {} : { at: ctx.now }),
        })
      }
    }
    const tokens = tokenTotals(data.usage)
    if (tokens) this.usage(ctx, out, tokens)
  }

  private usage(ctx: MapperContext, out: MapperOutput, step: TokenTotals): void {
    const previous = ctx.thread.session.usage
    if (step.total === 0) return
    out.patches.push({
      op: 'session.update',
      changes: {
        usage: {
          used: step.total,
          size: this.contextWindow ?? previous?.size ?? 0,
          cost: previous?.cost ?? null,
          tokens: previous?.tokens ?? null,
          ...(ctx.replaying || ctx.cancelling
            ? previous?.cache
              ? { cache: previous.cache }
              : {}
            : { cache: { lastRequestAt: ctx.now, ttl: previous?.cache?.ttl ?? null } }),
        },
      },
    })
    if (!ctx.replaying && !ctx.cancelling) out.effects.push({ kind: 'request' })
  }

  private toolCall(ctx: MapperContext, out: MapperOutput, data: EventData['tool/call']): void {
    const args = parseArgs(data.arguments)
    this.calls.set(data.callId, { name: data.name, args })
    if (hidden(data.name) || SUBAGENT_TOOLS.has(data.name)) return
    const id = toolEntryId(ctx, data.callId)
    if (ctx.thread.byId[id]) return
    const entry: ToolEntry = {
      kind: 'tool',
      id,
      status: 'in_progress',
      permission: null,
      permissionResult: null,
      ...toolFacts(data.name, args, this.cwd),
    }
    addEntry(ctx, out, entry)
    toolEffects(out, data.callId, id, null, entry)
  }

  private toolResult(ctx: MapperContext, out: MapperOutput, data: EventData['tool/result']): void {
    const callId = data.message.toolCallId ?? (data.message.source as { callId?: string })?.callId
    if (!callId) return
    const call = this.calls.get(callId)
    if (!call) return
    const existingId = findActiveToolEntryId(ctx, callId)
    const existing = existingId ? ctx.thread.byId[existingId] : undefined
    const text = data.message.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n')
    const failed = data.message.isError === true
    if (hidden(call.name)) {
      // A memory write that failed wrote nothing, so its call shows as a failed row.
      if (failed && isClaudeRowWhenFailed(call.name) && !existing) {
        const id = toolEntryId(ctx, callId)
        this.failedCall(ctx, out, callId, id, call, data, text)
      }
      return
    }
    if (SUBAGENT_TOOLS.has(call.name)) {
      // No subagent started, so the call shows as a row with its reason.
      if (failed && !existing) {
        const id = toolEntryId(ctx, callId)
        this.failedCall(ctx, out, callId, id, call, data, text)
      }
      return
    }
    if (!existingId || existing?.kind !== 'tool') return
    const id = existingId
    if (SHELL_TOOLS.has(call.name)) this.moved(out, text)
    const content: ToolContent[] = []
    const change = isFileChange(data.meta) ? data.meta : null
    const diffs = change?.diffs ?? []
    if (failed) {
      content.push(...resultContent(call.name, data.error?.reason ?? text))
    } else if (change?.operation === 'update' && diffs.length === 0) {
      // An update without diffs left the file as it was.
    } else if (diffs.length > 0) {
      for (const diff of diffs) {
        const oldEol = typeof diff.oldText === 'string' ? encodeOldEol(diff.oldText) : undefined
        content.push({
          type: 'diff',
          path: absolute(this.cwd, diff.path),
          oldText: typeof diff.oldText === 'string' ? crlfToLf(diff.oldText) : diff.oldText,
          newText: crlfToLf(diff.newText),
          ...(oldEol ? { oldEol } : {}),
        })
      }
      if (change?.stopped === true) content.push(...resultContent(call.name, text))
    } else if (call.name === 'write' && change?.operation === 'create') {
      for (const item of existing.content) {
        if (item.type === 'diff') {
          const next = { ...item }
          delete next.beforeUnknown
          content.push(next)
        } else {
          content.push(item)
        }
      }
    } else if (call.name === 'write' || call.name === 'edit') {
      content.push(...existing.content)
    } else if (call.name === 'apply_patch') {
      if (existing.content.length > 0) content.push(...existing.content)
      if (existing.content.length === 0 || change?.stopped === true) {
        content.push(...resultContent(call.name, text))
      }
    } else {
      content.push(...resultContent(call.name, text))
    }
    const after: ToolEntry = { ...existing, status: failed ? 'failed' : 'completed', content }
    out.patches.push({
      op: 'entry.update',
      id,
      changes: { status: after.status, content },
    })
    toolEffects(out, callId, id, existing.status, after)
  }

  private failedCall(
    ctx: MapperContext,
    out: MapperOutput,
    callId: string,
    id: string,
    call: Call,
    data: EventData['tool/result'],
    text: string,
  ): void {
    const entry: ToolEntry = {
      kind: 'tool',
      id,
      status: 'failed',
      permission: null,
      permissionResult: null,
      ...toolFacts(call.name, call.args, this.cwd),
      content: resultContent(call.name, data.error?.reason ?? text),
    }
    addEntry(ctx, out, entry)
    toolEffects(out, callId, entry.id, null, entry)
  }

  private plan(ctx: MapperContext, out: MapperOutput, todos: readonly TodoItem[]): void {
    const items = planItems(todos)
    if (this.planId && ctx.thread.byId[this.planId]) {
      out.patches.push({ op: 'entry.update', id: this.planId, changes: { items } })
      return
    }
    this.planId = ctx.nextId()
    addEntry(ctx, out, { kind: 'plan', id: this.planId, items })
  }

  private compaction(
    ctx: MapperContext,
    out: MapperOutput,
    data: { compactionId: string },
    status: 'in_progress' | 'completed' | 'failed',
  ): void {
    const id = compactionEntryId(ctx, data.compactionId)
    const existing = ctx.thread.byId[id]
    if (existing?.kind === 'compaction') {
      if (existing.status !== status)
        out.patches.push({ op: 'entry.update', id, changes: { status } })
      return
    }
    addEntry(ctx, out, { kind: 'compaction', id, status, summary: '' })
  }

  private job(out: MapperOutput, type: string, data: unknown, now: number): void {
    if (typeof data !== 'object' || data === null) return
    const value = data as Record<string, unknown>
    const id = str(value.jobId)
    if (!id) return
    const label = str(value.label) ?? id
    const call = value.toolCall as { callId?: unknown } | undefined
    const callId = typeof call?.callId === 'string' ? call.callId : null
    const startedAt = typeof value.startedAt === 'number' ? value.startedAt : now
    const previous = this.jobs.get(id)
    const shell = typeof value.kind === 'string' && SHELL_TOOLS.has(value.kind)
    const command = shell && callId !== null ? str(this.calls.get(callId)?.args.command) : null
    const job: Job = previous ?? {
      id,
      title: label,
      shell,
      ...(command ? { command } : {}),
      status: 'running',
      startedAt,
      endedAt: null,
      summary: null,
      background: callId !== null && this.calls.get(callId)?.args.run_in_background === true,
    }
    if (type === 'job/settled') {
      if (job.userStopped) return
      const status = str(value.status)
      job.status = status === 'completed' ? 'completed' : status === 'killed' ? 'stopped' : 'failed'
      job.endedAt = typeof value.finishedAt === 'number' ? value.finishedAt : now
      job.summary = str(value.detail)
    }
    this.jobs.set(id, job)
    if (job.background) out.effects.push({ kind: 'tasks', tasks: this.tasks() })
  }

  /** A command that ran past its wait goes on as a job, as its result says. */
  private moved(out: MapperOutput, text: string): void {
    const match = /moved to background job (\S+?)\]/.exec(text)
    const job = match ? this.jobs.get(match[1]!) : undefined
    if (!job || job.background) return
    job.background = true
    out.effects.push({ kind: 'tasks', tasks: this.tasks() })
  }

  /** The jobs that run beside the turn, which the session board lists. */
  private tasks(): BackgroundTaskView[] {
    return [...this.jobs.values()]
      .filter((job) => job.background)
      .map((job) => ({
        id: job.id,
        kind: job.shell ? 'shell' : 'other',
        title: job.title,
        ...(job.command ? { command: job.command } : {}),
        status: job.status,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
        summary: job.summary,
        stopCapability: job.command ? 'process_tree' : 'none',
        outputReadable: false,
      }))
  }

  jobById(id: string): Job | null {
    return this.jobs.get(id)?.background ? this.jobs.get(id)! : null
  }

  hasRunningCommand(job: Job): boolean {
    if (!job.command) return false
    for (const other of this.jobs.values()) {
      if (other !== job && other.status === 'running' && other.command === job.command) return true
    }
    return false
  }

  settleJobs(summary: string, id?: string, userStop = false): MapperOutput | null {
    let changed = false
    for (const job of this.jobs.values()) {
      if (!job.background || (!userStop && job.status !== 'running')) continue
      if (id !== undefined && job.id !== id) continue
      Object.assign(job, {
        status: 'stopped',
        endedAt: job.endedAt ?? Date.now(),
        summary,
        ...(userStop ? { userStopped: true } : {}),
      })
      changed = true
    }
    return changed ? { patches: [], effects: [{ kind: 'tasks', tasks: this.tasks() }] } : null
  }
}
