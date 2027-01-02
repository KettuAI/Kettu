// What a protocol's mapper produces against Kettu's session model: patches, and effects the host
// acts on. Every protocol's mapper produces these, and the helpers here hold for each of them.

import type { PlanLimit } from '@shared/agent-host'
import type { SessionGoal } from '@shared/session-goal'
import type { Platform } from '@shared/platform'
import { startsWithPromptHeader, stripPromptHeaders } from '@shared/prompt-headers'
import type { SwarmMemberInfo } from '@shared/swarm'
import {
  stripLegacyBotContextFromContent,
  type BackgroundTaskView,
  type ConfigOption,
  type Patch,
  type StopReason,
  type ThreadEntry,
  type ThreadState,
  type TokenTotals,
  type ToolContent,
  type ToolEntry,
  type ToolKind,
} from '@shared/thread'
import type { PromptResult } from './connection'

const TASK_NOTIFICATION = /^\s*<(?:background-)?task-notification[\s>]/

/**
 * What a message an agent's harness sends it about background work does to the thread; null for
 * any other message. A monitor reports events while it goes on, and those end nothing.
 */
export function taskNotification(
  text: string,
): Extract<MapperEffect, { kind: 'roundResumed' }> | null {
  if (!TASK_NOTIFICATION.test(text)) return null
  return {
    kind: 'roundResumed',
    background: !text.includes('<event>') || text.includes('<status>'),
  }
}

/** Per-turn bookkeeping the mapper needs to find "current" entries. */

/** A worktree an agent made on its own, as it reported it. */
export interface AgentWorktree {
  path: string
  branch: string | null
}
export interface TurnScope {
  planId: string | null
  /** Thought entries still streaming, with the time their first chunk arrived. */
  thoughts: Map<string, number>
  /** First-chunk timestamps for thoughts started in this turn, kept so interleaved tail chunks update durationMs. */
  thoughtStarts: Map<string, number>
  /** External message keys (`${kind}:${messageId}`) bound to entry IDs in this turn. */
  messages: Map<string, string>
  /** External tool call IDs bound to entry IDs in this turn. */
  tools: Map<string, string>
  /** External compaction IDs bound to entry IDs in this turn. */
  compactions: Map<string, string>
  /** External session message IDs bound to entry IDs in this turn. */
  sessionMessages: Map<string, string>
  /** External plan IDs bound to entry IDs in this turn. */
  plans: Map<string, string>
  /** Entry IDs claimed in this turn, including entries not yet applied to `thread.byId`. */
  claimed: Set<string>
}

export function newTurnScope(): TurnScope {
  return {
    planId: null,
    thoughts: new Map(),
    thoughtStarts: new Map(),
    messages: new Map(),
    tools: new Map(),
    compactions: new Map(),
    sessionMessages: new Map(),
    plans: new Map(),
    claimed: new Set(),
  }
}

/** A shallow copy of `scope` for plugin preflights whose output may never apply to the live turn. */
export function cloneTurnScope(scope: TurnScope): TurnScope {
  return {
    planId: scope.planId,
    thoughts: new Map(scope.thoughts),
    thoughtStarts: new Map(scope.thoughtStarts),
    messages: new Map(scope.messages),
    tools: new Map(scope.tools),
    compactions: new Map(scope.compactions),
    sessionMessages: new Map(scope.sessionMessages),
    plans: new Map(scope.plans),
    claimed: new Set(scope.claimed),
  }
}

/** A mapper context with a detached copy of `ctx.scope` so discarded previews cannot mutate live state. */
export function previewContext(ctx: MapperContext): MapperContext {
  return { ...ctx, scope: cloneTurnScope(ctx.scope) }
}

export interface MapperContext {
  readonly thread: ThreadState
  /** True while `session/load` replays history into the thread. */
  readonly replaying: boolean
  /** The user stopped the turn and the agent has not answered its prompt yet. */
  readonly cancelling: boolean
  readonly scope: TurnScope
  readonly now: number
  /** The next `e:<n>` id of this session. */
  nextId(): string
  /** The Kettu id of a session of the same agent, by the agent's own id for it. */
  sessionIdFor(sessionId: string): string | null
  /** Whether the session already holds `id` in memory or in an earlier trimmed window. */
  readonly hasEntry?: (id: string) => boolean
  /** Host OS platform used when normalizing reported local file paths; defaults to `process.platform`. */
  readonly platform?: Platform
}

export type SubagentState =
  | { kind: 'running' }
  | { kind: 'requires_action' }
  | {
      kind: 'idle'
      stopReason: string | null
      error: { message: string; detail?: string } | null
      tokens: TokenTotals | null
      /** Model used for the completed subagent turn when the harness reports it. */
      model?: string | null
    }
  | { kind: 'unknown' }
  | { kind: 'cleared' }

/** What a request read from its prompt cache and wrote to it, in tokens. */
export interface RequestCache {
  read: number
  written: number
}

export type MapperEffect =
  | {
      kind: 'subagent'
      /** The agent's own id for the subagent's session. */
      sessionId: string
      // Omitted fields are unchanged; null clears, as the subagents RFD specifies.
      title?: string | null
      description?: string | null
      canCancel?: boolean
      /** The model it runs on and the effort it runs at, when the agent tells. */
      model?: string
      effort?: string
      state?: SubagentState
      /** A worktree the agent made for the subagent itself, which Kettu only shows. */
      worktree?: AgentWorktree
      /** Swarm 成员元数据（省略表示不变，null 表示清除）。 */
      swarmMember?: SwarmMemberInfo | null
    }
  | { kind: 'limit'; limit: PlanLimit }
  // The plan accepts requests again, which ends a block a window showed.
  | { kind: 'limits-allowed' }
  // Extra usage starts or stops letting requests through while the plan's used-up windows refuse them.
  | { kind: 'extra-usage'; inUse: boolean }
  // `byUser`: the user named the session in the agent itself, so the title is not the agent's own.
  | { kind: 'title'; title: string | null; byUser?: true }
  // The adapter's native session title generator failed or cannot run for this session, so the
  // host may fall back to its own lightweight title writer.
  | { kind: 'titleFallback' }
  | { kind: 'ignored'; variant: string; detail: string }
  | {
      kind: 'tool'
      phase: 'started' | 'ended'
      toolCallId: string
      entryId: string
      toolKind: ToolKind
      output: string
    }
  // Work the agent runs on after its tool call ended, such as a command in the background.
  | { kind: 'background' }
  // Whether that work still runs, for an agent that says when it ends. `listed`: the agent sent its
  // full list of background tasks, background subagents among them, so that list alone decides.
  | { kind: 'backgroundRunning'; running: boolean; listed: boolean }
  // How many jobs the agent scheduled to wake the session later, such as cron and /loop wakeups.
  // `recurring`: those of them that repeat, for an agent that tells them apart.
  | { kind: 'scheduled'; jobs: number; recurring?: number }
  // The agent finished its reply and is idle waiting for background work (sub-agents, background
  // commands, or scheduled timers) while keeping its prompt open.
  | { kind: 'waitingBackground'; waiting: boolean }
  // The agent or its upstream model stream reported a retryable timeout/error while running.
  | {
      kind: 'modelRetry'
      /** 1-based retry attempt number when known. */
      attempt?: number
      /** Maximum retry attempts when reported by the upstream protocol. */
      maxAttempts?: number
      /** Concise, sanitized description of the most recent failure or timeout. */
      error?: string
      /** Epoch ms when the next retry is scheduled, when reported by upstream backoff. */
      nextRetryAt?: number
      /** Epoch ms when the retry was logged/observed, used to drop stale async reads. */
      observedAt?: number
    }
  // Entries the agent gave up, such as the half reply of a model stream it lost and asked again:
  // they leave the thread, and what came after them stays.
  | { kind: 'retract'; entryIds: string[] }
  // The estimated tokens of the thought the agent is in, null once it ended or when the estimate
  // belongs to none. `heard`: the agent itself just sent one, so its turn is alive.
  | { kind: 'thinking'; tokens: number | null; heard: boolean }
  // The active turn entered or left an interruptible wait (such as clock.sleep or Sleep).
  | { kind: 'interruptibleWait'; id: string; active: boolean }
  // The agent's guess at the user's next message, after a turn ended.
  | { kind: 'suggestion'; text: string }
  // The commands and monitors the agent has running or has ended since, replacing the last list.
  | { kind: 'tasks'; tasks: BackgroundTaskView[] }
  // A turn the agent started between the host's own, as when such a command ended. A prompt that
  // crossed it joins it, and the prompt's answer ends both.
  | { kind: 'agentTurn'; phase: 'started' }
  | { kind: 'agentTurn'; phase: 'joined' }
  | { kind: 'agentTurn'; phase: 'ended'; result: PromptResult }
  | { kind: 'agentTurn'; phase: 'failed'; error: unknown }
  // The agent goes on by itself after it gave its reply, which may be within one run of its:
  // because background work ended, for something else that spoke to it, or without saying why
  // (when omitted, RoundBreaks infers whether background work ended during the turn).
  | { kind: 'roundResumed'; background?: boolean }
  // The session's own thread sent a request to its model, which renews its prompt cache, with what
  // it read from and wrote to that cache when the agent says.
  | { kind: 'request'; cache?: RequestCache }
  // A subagent got a response, whose effort and speed only the agent's own record of it tells.
  | { kind: 'subagentRequest' }
  // A write to an artifact whose arguments stream: `json` is all of them that arrived so far.
  // `failed` when the call was refused or failed.
  | {
      kind: 'artifactWrite'
      call: string
      tool: string
      json: string
      phase: 'delta' | 'done' | 'failed'
    }
  // Signals that disk-backed context breakdown (such as agy SQLite) flushed for the latest step.
  | { kind: 'contextRefresh' }
  // An image replayed by `session/load`, whose bytes the session keeps in its thread store.
  | {
      kind: 'replayImage'
      entryId: string
      attachmentId: string
      mimeType: string
      data: string // base64
    }
  // Native harness goal state observed via tool calls, ACP events, or durable wire logs.
  | {
      kind: 'goal'
      goal: SessionGoal | null
      source?: 'tool' | 'event' | 'wire'
    }

export interface MapperOutput {
  patches: Patch[]
  effects: MapperEffect[]
}

/** The id of the mode select Kettu makes from an agent's legacy `modes`. */
export const SYNTHETIC_MODE_ID = '__mode'

/** New options replace the old ones, keeping a legacy mode until the agent replaces it. */
export function mergeConfig(
  previous: readonly ConfigOption[],
  next: ConfigOption[],
): ConfigOption[] {
  const synthetic = previous.find((option) => option.id === SYNTHETIC_MODE_ID)
  return synthetic && !next.some((option) => option.category === 'mode')
    ? [synthetic, ...next]
    : next
}

/** The text of the thread's first user message, or null when it is not in memory. */
export function firstUserMessage(thread: ThreadState): string | null {
  for (const id of thread.order) {
    const entry = thread.byId[id]
    if (entry?.kind !== 'user') continue
    const content = stripLegacyBotContextFromContent(entry.content) ?? entry.content
    const text = content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
    return text === '' ? null : text
  }
  return null
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** Whether the user gave this title with a `/rename <title>` message of the thread. */
export function renamedByMessage(title: string, thread: ThreadState): boolean {
  const command = `/rename ${collapse(title)}`
  return thread.order.some((id) => {
    const entry = thread.byId[id]
    return (
      entry?.kind === 'user' &&
      collapse(
        entry.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
      ) === command
    )
  })
}

/**
 * Whether a title is only the first user message again: the whole of it, whatever its spacing, or
 * the message cut and ending in an ellipsis. Adapters send the first message as the title just
 * before their own comes.
 */
export function repeatsFirstMessage(title: string, message: string | null): boolean {
  if (message === null) return false
  const said = collapse(message)
  if (said === '') return false
  const cut = collapse(title)
  if (said === cut) return true
  return cut.endsWith('…') && cut.length > 1 && said.startsWith(cut.slice(0, -1))
}

/**
 * One Kettu internal preamble block sent ahead of a prompt (guide, memory index, role, workspace,
 * Bot main context, a plan or MCP note, a reminder of the tools, or mid-message Bot mention guidance) and any blank lines the host added after it.
 */
const AHEAD_BLOCK =
  /^\s*<(?:kettu-guide>[\s\S]*?<\/kettu-guide>|diagram-note>[\s\S]*?<\/diagram-note>|kettu-memory>[\s\S]*?<\/kettu-memory>|kettu-bot-memory(?:\s+[^<>]*)?>[\s\S]*?<\/kettu-bot-memory>|kettu-role(?:\s+[^<>]*)?>[\s\S]*?<\/kettu-role>|kettu-workspace>[\s\S]*?<\/kettu-workspace>|kettu-bot-context>[\s\S]*?<\/kettu-bot-context>|kettu-bot-mention>[\s\S]*?<\/kettu-bot-mention>|kettu-plan>[\s\S]*?<\/kettu-plan>|kettu-mcp>[\s\S]*?<\/kettu-mcp>|kettu-tools>[\s\S]*?<\/kettu-tools>|kettu-reply-cards>[\s\S]*?<\/kettu-reply-cards>)(?:[ \t]*\r?\n)*/

/** A replayed user message's text without any internal Kettu preamble blocks sent ahead of it. */
export function withoutAhead(text: string): string {
  if (!text.includes('<kettu-') && !text.includes('<diagram-note>')) return text
  let rest = text
  for (;;) {
    const next = rest.replace(AHEAD_BLOCK, '')
    if (next === rest) break
    rest = next
  }
  if (rest !== text && rest.trim() === '') return ''
  return rest
}

/** Whether a message holds only what Kettu told the agent, so it is none of the user's. */
export function isAheadOnly(text: string): boolean {
  return text !== '' && withoutAhead(text) === ''
}

const AHEAD_TAG =
  /^\s*(?:<diagram-note>|<kettu-(?:guide|memory|workspace|bot-context|bot-mention|plan|tools|reply-cards)>|<kettu-(?:bot-memory|role)(?:[\s>]|$))/

/**
 * A title an agent made from the first prompt, without what Kettu sent ahead of it. Empty when
 * nothing of the user's words is left: the title was only that, or cut inside it.
 */
export function titleWithoutAhead(title: string): string {
  let text = title
  while (AHEAD_TAG.test(text) || startsWithPromptHeader(text)) {
    const rest = stripPromptHeaders(withoutAhead(text))
    if (rest === text) return ''
    text = rest
  }
  return text === title ? title : text.trim()
}

// 上游模型将 Kettu 注入的 `<kettu-guide>` / `<kettu-memory>` / `<kettu-workspace>` 等前置块总结成标题时的关键词集合。
const PREAMBLE_CORE_WORDS = new Set([
  'memory',
  'memories',
  'guide',
  'guides',
  'context',
  'workspace',
  'preamble',
  'instruction',
  'instructions',
  'role',
  'bot',
  '记忆',
  '指南',
  '指引',
  '上下文',
  '工作区',
  '角色',
])

const PREAMBLE_ALLOWED_WORDS = new Set([
  'kettu',
  ...PREAMBLE_CORE_WORDS,
  'and',
  'or',
  'for',
  'the',
  'of',
  'in',
  'on',
  'to',
  'with',
  'a',
  'an',
  'session',
  'sessions',
  'tool',
  'tools',
  'system',
  'prompt',
  'prompts',
  'rule',
  'rules',
  'note',
  'notes',
  'overview',
  'summary',
  'reference',
  'info',
  'information',
  'setup',
  'config',
  'configuration',
  'usage',
  'assistant',
  'agent',
  'agents',
  'project',
  'global',
  'index',
  'mcp',
  'desktop',
  'app',
  '说明',
  '工具',
  '规则',
  '提示',
  '提示词',
  '系统',
  '会话',
  '配置',
  '项目',
  '全局',
  '信息',
  '概览',
  '摘要',
  '使用',
  '助手',
  '智能体',
  '与',
  '和',
  '及',
  '的',
])

const PREAMBLE_CJK_TOKENS = [
  '提示词',
  '工作区',
  '上下文',
  '智能体',
  '记忆',
  '指南',
  '指引',
  '角色',
  '说明',
  '工具',
  '规则',
  '提示',
  '系统',
  '会话',
  '配置',
  '项目',
  '全局',
  '信息',
  '概览',
  '摘要',
  '使用',
  '助手',
  '与',
  '和',
  '及',
  '的',
] as const

/** 将中英文混排标题拆分为可供前置块摘要检测的词元；遇到无法归类的中文片段返回 null。 */
function tokenizePreambleTitle(raw: string): string[] | null {
  const normalized = raw
    .replace(/['’]s\b/gi, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .toLowerCase()
  if (!normalized) return null
  const tokens: string[] = []
  for (const part of normalized.split(/\s+/)) {
    if (/^[a-z0-9]+$/i.test(part)) {
      tokens.push(part)
      continue
    }
    // 拆分混合片段中的 ASCII 与中文子段
    const segments = part.match(/[a-z0-9]+|[\u4e00-\u9fff]+|[^\s]/gi)
    if (!segments) return null
    for (const segment of segments) {
      if (/^[a-z0-9]+$/i.test(segment)) {
        tokens.push(segment)
        continue
      }
      if (!/^[\u4e00-\u9fff]+$/.test(segment)) return null
      let rest = segment
      while (rest.length > 0) {
        const hit = PREAMBLE_CJK_TOKENS.find((word) => rest.startsWith(word))
        if (!hit) return null
        tokens.push(hit)
        rest = rest.slice(hit.length)
      }
    }
  }
  return tokens
}

/**
 * 判断上游给出的会话标题是否只是对 Kettu 注入前置块（`<kettu-guide>` / `<kettu-memory>` 等）
 * 的总结（例如 Cursor 自动生成的 `"Kettu Memory Guide"`）。
 * 若用户的首条消息本身提到了 `kettu`，则放行不误杀。
 */
export function isPreambleSummaryTitle(title: string, firstMessage: string | null): boolean {
  if (!/kettu/i.test(title)) return false
  if (firstMessage !== null && /kettu/i.test(firstMessage)) return false
  const tokens = tokenizePreambleTitle(title)
  if (!tokens || tokens.length < 2) return false
  let hasKettu = false
  let hasCore = false
  for (const token of tokens) {
    if (!PREAMBLE_ALLOWED_WORDS.has(token)) return false
    if (token === 'kettu') hasKettu = true
    if (PREAMBLE_CORE_WORDS.has(token)) hasCore = true
  }
  return hasKettu && hasCore
}

/**
 * A session's totals with one more turn in them. The adapters report each turn's own counts, though
 * ACP's schema calls them totals. A count no turn has reported yet stays null.
 */
export function addTokenTotals(sum: TokenTotals | null, turn: TokenTotals): TokenTotals {
  if (!sum) return turn
  const add = (a: number | null, b: number | null): number | null =>
    a === null ? b : b === null ? a : a + b
  return {
    total: sum.total + turn.total,
    input: sum.input + turn.input,
    output: sum.output + turn.output,
    thought: add(sum.thought, turn.thought),
    cacheRead: add(sum.cacheRead, turn.cacheRead),
    cacheWrite: add(sum.cacheWrite, turn.cacheWrite),
  }
}

const STOP_REASONS: ReadonlySet<string> = new Set([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
])

export function isStopReason(value: unknown): value is StopReason {
  return typeof value === 'string' && STOP_REASONS.has(value)
}

// Building blocks of every mapper.

export function toLf(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

const RAW_INPUT_LIMIT = 64 * 1024

/** The command or input of a tool call as text: a command when there is one, else JSON. */
export function rawInputText(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') return toLf(raw)
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const command = (raw as Record<string, unknown>).command
    if (typeof command === 'string') return toLf(command)
    if (Array.isArray(command) && command.every((part) => typeof part === 'string')) {
      return command.join(' ')
    }
  }
  let json: string | undefined
  try {
    json = JSON.stringify(raw, null, 2)
  } catch {
    return undefined
  }
  if (json === undefined) return undefined
  return json.length > RAW_INPUT_LIMIT ? `${json.slice(0, RAW_INPUT_LIMIT)}\n…` : json
}

const DESCRIPTION_LIMIT = 200

/** What a command says it does, as one line: the `description` beside its input's `command`. */
export function commandDescription(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const input = raw as Record<string, unknown>
  if (input.command === undefined) return undefined
  // Claude Code also accepts `command_description` since CLI 2.1.295, and forwards the key used.
  const description = input.description ?? input.command_description
  if (typeof description !== 'string') return undefined
  const line = [...description.replace(/\s+/g, ' ').trim()]
  if (line.length === 0) return undefined
  return line.length > DESCRIPTION_LIMIT
    ? `${line.slice(0, DESCRIPTION_LIMIT).join('').trimEnd()}…`
    : line.join('')
}

export function toolOutput(content: readonly ToolContent[]): string {
  return content
    .map((item) => (item.type === 'markdown' ? item.markdown : ''))
    .filter((text) => text !== '')
    .join('\n')
}

export function lastEntry(thread: ThreadState): ThreadEntry | undefined {
  const id = thread.order[thread.order.length - 1]
  return id === undefined ? undefined : thread.byId[id]
}

/** Closes thoughts that are still streaming once something else follows them. */
export function closeThoughts(ctx: MapperContext, out: MapperOutput, except?: string): void {
  for (const [id, startedAt] of ctx.scope.thoughts) {
    if (id === except) continue
    ctx.scope.thoughts.delete(id)
    const entry = ctx.thread.byId[id]
    if (entry?.kind === 'thought' && entry.streaming) {
      out.patches.push({
        op: 'entry.update',
        id,
        changes: { streaming: false, durationMs: Math.max(0, ctx.now - startedAt) },
      })
    }
  }
}

export function addEntry(ctx: MapperContext, out: MapperOutput, entry: ThreadEntry): void {
  closeThoughts(ctx, out, entry.id)
  out.patches.push({ op: 'entry.add', entry })
}

/** Whether `id` is occupied in memory, in an earlier trimmed window, or earlier in this turn. */
export function isEntryOccupied(ctx: MapperContext, id: string): boolean {
  return (
    id in ctx.thread.byId || (ctx.hasEntry?.(id) ?? false) || (ctx.scope?.claimed?.has(id) ?? false)
  )
}

function allocateUnique(ctx: MapperContext, base: string): string {
  if (!isEntryOccupied(ctx, base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base}#${n}`
    if (!isEntryOccupied(ctx, candidate)) return candidate
  }
}

function isSuffixed(id: string, base: string): boolean {
  const prefix = `${base}#`
  return id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length))
}

function isOpenTool(entry: ThreadEntry | undefined): entry is ToolEntry {
  return entry?.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')
}

export function messageEntryId(
  ctx: MapperContext,
  kind: 'agent' | 'thought' | 'user',
  messageId: string | null | undefined,
  options?: { preferSuffix?: boolean },
): string | null {
  if (typeof messageId !== 'string' || messageId === '') return null
  const key = `${kind}:${messageId}`
  const bound = ctx.scope?.messages?.get(key)
  if (bound !== undefined) return bound

  const base = `m:${messageId}`
  const typed = `${base}#${kind}`

  // Continue an actively streaming entry even when a caller creates a fresh turn scope.
  if (!ctx.replaying && (kind === 'agent' || kind === 'thought')) {
    if (!options?.preferSuffix) {
      const baseEntry = ctx.thread.byId[base]
      if (baseEntry && baseEntry.kind === kind && baseEntry.streaming) {
        ctx.scope?.messages?.set(key, base)
        ctx.scope?.claimed?.add(base)
        return base
      }
    }
    const typedEntry = ctx.thread.byId[typed]
    if (typedEntry && typedEntry.kind === kind && typedEntry.streaming) {
      ctx.scope?.messages?.set(key, typed)
      ctx.scope?.claimed?.add(typed)
      return typed
    }
    for (let i = ctx.thread.order.length - 1; i >= 0; i--) {
      const candidate = ctx.thread.order[i]!
      if (!isSuffixed(candidate, typed)) continue
      const entry = ctx.thread.byId[candidate]
      if (entry && entry.kind === kind && entry.streaming) {
        ctx.scope?.messages?.set(key, candidate)
        ctx.scope?.claimed?.add(candidate)
        return candidate
      }
    }
  }

  const id =
    !options?.preferSuffix && !isEntryOccupied(ctx, base) ? base : allocateUnique(ctx, typed)
  ctx.scope?.messages?.set(key, id)
  ctx.scope?.claimed?.add(id)
  return id
}

/** Finds an entry ID bound to `messageId` in this turn without allocating a new binding. */
export function findMessageEntryId(
  ctx: MapperContext,
  kind: 'agent' | 'thought' | 'user',
  messageId: string | null | undefined,
): string | null {
  if (typeof messageId !== 'string' || messageId === '') return null
  const bound = ctx.scope?.messages?.get(`${kind}:${messageId}`)
  if (bound !== undefined && ctx.thread.byId[bound]?.kind === kind) return bound
  if (!ctx.replaying && (kind === 'agent' || kind === 'thought')) {
    const base = `m:${messageId}`
    const baseEntry = ctx.thread.byId[base]
    if (baseEntry && baseEntry.kind === kind && baseEntry.streaming) return base
    const typed = `${base}#${kind}`
    const typedEntry = ctx.thread.byId[typed]
    if (typedEntry && typedEntry.kind === kind && typedEntry.streaming) return typed
    for (let i = ctx.thread.order.length - 1; i >= 0; i--) {
      const candidate = ctx.thread.order[i]!
      if (!isSuffixed(candidate, typed)) continue
      const entry = ctx.thread.byId[candidate]
      if (entry && entry.kind === kind && entry.streaming) return candidate
    }
  }
  return null
}

/** Finds the bound or newest open (pending/in_progress) tool entry matching `toolCallId`. */
export function findActiveToolEntryId(ctx: MapperContext, toolCallId: string): string | null {
  if (typeof toolCallId !== 'string' || toolCallId === '') return null
  const bound = ctx.scope?.tools?.get(toolCallId)
  if (bound !== undefined) return ctx.thread.byId[bound]?.kind === 'tool' ? bound : null
  const base = `t:${toolCallId}`
  if (isOpenTool(ctx.thread.byId[base])) return base
  for (let i = ctx.thread.order.length - 1; i >= 0; i--) {
    const id = ctx.thread.order[i]!
    if (isSuffixed(id, base) && isOpenTool(ctx.thread.byId[id])) return id
  }
  return null
}

/** Whether the row a tool call's update changes already has content. */
export function hasToolContent(ctx: MapperContext, toolCallId: string): boolean {
  const id = findActiveToolEntryId(ctx, toolCallId)
  const entry = id === null ? undefined : ctx.thread.byId[id]
  return entry?.kind === 'tool' && entry.content.length > 0
}

/** Finds the bound or newest tool entry matching `toolCallId`, including terminal entries. */
export function findToolEntryId(ctx: MapperContext, toolCallId: string): string | null {
  if (typeof toolCallId !== 'string' || toolCallId === '') return null
  const bound = ctx.scope?.tools?.get(toolCallId)
  if (bound !== undefined) return ctx.thread.byId[bound]?.kind === 'tool' ? bound : null
  const base = `t:${toolCallId}`
  for (let i = ctx.thread.order.length - 1; i >= 0; i--) {
    const id = ctx.thread.order[i]!
    if ((id === base || isSuffixed(id, base)) && ctx.thread.byId[id]?.kind === 'tool') return id
  }
  return null
}

/** Resolves a tool call's entry ID, disambiguating collisions with settled or trimmed entries. */
export function toolEntryId(ctx: MapperContext, toolCallId: string): string {
  if (typeof toolCallId !== 'string' || toolCallId === '') return ctx.nextId()
  const bound = ctx.scope?.tools?.get(toolCallId)
  if (bound !== undefined) return bound
  const open = findActiveToolEntryId(ctx, toolCallId)
  if (open !== null) {
    ctx.scope?.tools?.set(toolCallId, open)
    ctx.scope?.claimed?.add(open)
    return open
  }
  const id = allocateUnique(ctx, `t:${toolCallId}`)
  ctx.scope?.tools?.set(toolCallId, id)
  ctx.scope?.claimed?.add(id)
  return id
}

/** Resolves a compaction's entry ID, continuing an in-progress one or disambiguating collisions. */
export function compactionEntryId(ctx: MapperContext, compactionId: string): string {
  if (typeof compactionId !== 'string' || compactionId === '') return ctx.nextId()
  const bound = ctx.scope?.compactions?.get(compactionId)
  if (bound !== undefined) return bound
  const base = `c:${compactionId}`
  const baseEntry = ctx.thread.byId[base]
  if (baseEntry?.kind === 'compaction' && baseEntry.status === 'in_progress') {
    ctx.scope?.compactions?.set(compactionId, base)
    ctx.scope?.claimed?.add(base)
    return base
  }
  for (let i = ctx.thread.order.length - 1; i >= 0; i--) {
    const id = ctx.thread.order[i]!
    if (!isSuffixed(id, base)) continue
    const entry = ctx.thread.byId[id]
    if (entry?.kind === 'compaction' && entry.status === 'in_progress') {
      ctx.scope?.compactions?.set(compactionId, id)
      ctx.scope?.claimed?.add(id)
      return id
    }
  }
  const id = allocateUnique(ctx, base)
  ctx.scope?.compactions?.set(compactionId, id)
  ctx.scope?.claimed?.add(id)
  return id
}

/** Resolves the entry ID for an inter-session message, disambiguating collisions across turns. */
export function sessionMessageEntryId(ctx: MapperContext, messageId: string): string {
  if (typeof messageId !== 'string' || messageId === '') return ctx.nextId()
  const bound = ctx.scope?.sessionMessages?.get(messageId)
  if (bound !== undefined) return bound
  const id = allocateUnique(ctx, `sm:${messageId}`)
  ctx.scope?.sessionMessages?.set(messageId, id)
  ctx.scope?.claimed?.add(id)
  return id
}

/** Resolves the entry ID for an external plan, disambiguating collisions across turns. */
export function planEntryId(ctx: MapperContext, planId: string): string {
  if (typeof planId !== 'string' || planId === '') return ctx.nextId()
  const bound = ctx.scope?.plans?.get(planId)
  if (bound !== undefined) return bound
  const id = allocateUnique(ctx, `p:${planId}`)
  ctx.scope?.plans?.set(planId, id)
  ctx.scope?.claimed?.add(id)
  return id
}

/** Finds the bound or newest plan entry matching `planId`, without creating a new binding. */
export function findPlanEntryId(ctx: MapperContext, planId: string): string | null {
  if (typeof planId !== 'string' || planId === '') return null
  const bound = ctx.scope?.plans?.get(planId)
  if (bound !== undefined) return ctx.thread.byId[bound]?.kind === 'plan' ? bound : null
  const base = `p:${planId}`
  for (let i = ctx.thread.order.length - 1; i >= 0; i--) {
    const id = ctx.thread.order[i]!
    if ((id === base || isSuffixed(id, base)) && ctx.thread.byId[id]?.kind === 'plan') return id
  }
  return null
}

export function toolEffects(
  out: MapperOutput,
  toolCallId: string,
  entryId: string,
  before: ToolEntry['status'] | null,
  after: ToolEntry,
): void {
  const active = (status: ToolEntry['status'] | null): boolean =>
    status !== null && status !== 'pending'
  const done = (status: ToolEntry['status'] | null): boolean =>
    status === 'completed' || status === 'failed' || status === 'cancelled'
  if (!active(before) && active(after.status)) {
    out.effects.push({
      kind: 'tool',
      phase: 'started',
      toolCallId,
      entryId,
      toolKind: after.toolKind,
      output: '',
    })
  }
  if (!done(before) && done(after.status)) {
    out.effects.push({
      kind: 'tool',
      phase: 'ended',
      toolCallId,
      entryId,
      toolKind: after.toolKind,
      output: toolOutput(after.content),
    })
  }
}

/** Labels of the plan-limit windows Claude Code names. */
export const WINDOW_LABELS: Readonly<Record<string, string>> = {
  five_hour: '5-hour',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
  seven_day_fable: 'Weekly · Fable',
  overage: 'Extra usage',
}

// Claude Code's rate limit events call the Fable weekly window `seven_day_overage_included`; its
// own messages name it the Fable limit, and its usage report `seven_day_fable`.
const WINDOW_ALIASES: Readonly<Record<string, string>> = {
  seven_day_overage_included: 'seven_day_fable',
}

/** The window Kettu keeps a window Claude Code names under. */
export function planWindow(window: string): string {
  return WINDOW_ALIASES[window] ?? window
}

function windowLabel(window: string): string {
  if (WINDOW_LABELS[window]) return WINDOW_LABELS[window]
  const words = window
    .replace(/^seven_day_?/, 'weekly ')
    .replace(/_/g, ' ')
    .trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function windowLimit(window: string, info: Record<string, unknown>, now: number): PlanLimit {
  const utilization =
    typeof info.utilization === 'number' && Number.isFinite(info.utilization)
      ? info.utilization
      : null
  const resets =
    typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) ? info.resetsAt : null
  const status = info.status
  // A rejection names one window even when another limit, or a plain 429, refused the request.
  const reached = status === 'rejected' && (utilization === null || utilization >= 1)
  return {
    window,
    label: windowLabel(window),
    usedPercent:
      utilization === null ? null : Math.min(100, Math.max(0, Math.round(utilization * 1000) / 10)),
    // Seconds, as Claude Code sends; a value already in milliseconds is kept.
    resetsAt: resets === null ? null : resets < 1e12 ? resets * 1000 : resets,
    state: status === 'allowed_warning' ? 'warning' : reached ? 'reached' : 'ok',
    observedAt: now,
  }
}

/**
 * Whether a rate limit event says extra usage is in use: `isUsingOverage` is true while the plan
 * refuses requests and extra usage lets them through, and `overageInUse` is the service's own
 * word for it. Null when the event says neither way.
 */
function extraUsageOf(info: Record<string, unknown>): boolean | null {
  if (info.isUsingOverage === true || info.overageInUse === true) return true
  const said = typeof info.isUsingOverage === 'boolean' || typeof info.overageInUse === 'boolean'
  return said ? false : null
}

/**
 * One Claude Code rate limit event, or `_claude/rateLimit` from `usage_update._meta`. Its
 * `status` is the whole plan's and `rateLimitType` only the window that stands for it;
 * `unifiedWindows` has each window's own reading, which wins. `utilization` is a fraction
 * (0.42 is 42%) and `resetsAt` in Unix seconds. `allowed` is false while the plan refuses
 * requests. `extraUsage` is whether extra usage is in use, left out when the event does not say.
 */
export function mapRateLimits(
  value: unknown,
  now: number,
): { allowed: boolean; limits: PlanLimit[]; extraUsage?: boolean } | null {
  if (typeof value !== 'object' || value === null) return null
  const info = value as Record<string, unknown>
  if (typeof info.status !== 'string') return null
  const limits: PlanLimit[] = []
  const windows = info.unifiedWindows
  if (typeof windows === 'object' && windows !== null) {
    for (const [name, reading] of Object.entries(windows as Record<string, unknown>)) {
      const window = planWindow(name)
      if (window === '' || typeof reading !== 'object' || reading === null) continue
      if (limits.some((l) => l.window === window)) continue
      limits.push(windowLimit(window, reading as Record<string, unknown>, now))
    }
  }
  const window = typeof info.rateLimitType === 'string' ? planWindow(info.rateLimitType) : ''
  if (window !== '' && !limits.some((l) => l.window === window)) {
    limits.push(windowLimit(window, info, now))
  }
  const extraUsage = extraUsageOf(info)
  return {
    allowed: info.status !== 'rejected',
    limits,
    ...(extraUsage === null ? {} : { extraUsage }),
  }
}

/** What a rate limit event tells the agent's limits. */
export function rateLimitEffects(value: unknown, now: number): MapperEffect[] {
  const event = mapRateLimits(value, now)
  if (!event) return []
  const effects: MapperEffect[] = []
  // Ending goes first, so a window the event itself reports is kept.
  if (event.extraUsage === false) effects.push({ kind: 'extra-usage', inUse: false })
  effects.push(...event.limits.map((limit): MapperEffect => ({ kind: 'limit', limit })))
  if (event.allowed) effects.push({ kind: 'limits-allowed' })
  // Starting goes last, so it covers the windows the event just reported.
  if (event.extraUsage === true) effects.push({ kind: 'extra-usage', inUse: true })
  return effects
}

const stillOn = (limit: PlanLimit, now: number): boolean =>
  limit.resetsAt === null || limit.resetsAt > now

/**
 * The windows once extra usage is in use: every used-up plan window that has not reset is covered
 * by it, since the plan refuses requests as a whole and extra usage lets them through. A window
 * at 100% counts as used up even when its reading carries no rejection.
 */
export function coverWithExtraUsage(limits: readonly PlanLimit[], now: number): PlanLimit[] {
  const usedUp = (limit: PlanLimit): boolean =>
    limit.state === 'reached' || (limit.usedPercent !== null && limit.usedPercent >= 100)
  return limits.map((limit) =>
    limit.window === 'overage' || !usedUp(limit) || limit.extraUsage || !stillOn(limit, now)
      ? limit
      : { ...limit, state: 'reached', extraUsage: true },
  )
}

/**
 * An extra usage window the plan's reading keeps: it stands while extra usage is in use or its own
 * budget is used up, and not past its reset, so it never outlives either.
 */
function overageStands(limit: PlanLimit, inUse: boolean, now: number): boolean {
  return stillOn(limit, now) && (inUse || limit.state === 'reached')
}

function uncovered(limit: PlanLimit): PlanLimit {
  if (!limit.extraUsage) return limit
  const rest = { ...limit }
  delete rest.extraUsage
  return rest
}

/** The windows once an event says extra usage is not in use: none is covered, and its gauge goes. */
export function endExtraUsage(limits: readonly PlanLimit[], now: number): PlanLimit[] {
  return limits
    .filter((limit) => limit.window !== 'overage' || overageStands(limit, false, now))
    .map(uncovered)
}

/**
 * A window once the plan accepts requests again: a block it showed is over, unless its use
 * says it is full, as a per-model weekly window can be while another model answers.
 */
export function allowedLimit(limit: PlanLimit): PlanLimit {
  if (limit.state !== 'reached' || (limit.usedPercent !== null && limit.usedPercent >= 100)) {
    return limit
  }
  return { ...uncovered(limit), state: 'ok' }
}

const SAME_WINDOW_TOLERANCE_MS = 60_000

const readLimitsResponseAt = new WeakMap<readonly PlanLimit[], number>()

/**
 * Tags a `readLimits()` result array with the epoch ms of the API response that populated it
 * (host-internal only; never serialized onto wire `PlanLimit` objects).
 */
export function withLimitsResponseAt(limits: PlanLimit[], at: number | null): PlanLimit[] {
  if (typeof at === 'number' && Number.isFinite(at)) readLimitsResponseAt.set(limits, at)
  return limits
}

/** Reads the internal API response timestamp attached by `withLimitsResponseAt`, if any. */
export function limitsResponseAt(limits: readonly PlanLimit[]): number | null {
  return readLimitsResponseAt.get(limits) ?? null
}

/** Options controlling how polled limit reads merge over previously known windows. */
export interface MergeReadLimitOptions {
  /**
   * Within the same active reset window, prevent a stale lower polled reading from regressing a
   * higher live reading (e.g. Claude Code's cached in-memory `get_usage` after a newer
   * `rate_limit_event`).
   */
  monotonic?: boolean
  /**
   * Epoch ms of the API response that produced this polled reading, when known. Readings strictly
   * older than `before.observedAt` cannot regress a higher reading in the same active window;
   * readings at or after `before.observedAt` are adopted even when lower (e.g. after an upgrade).
   */
  responseAt?: number | null
}

function differentWindow(before: PlanLimit, read: PlanLimit): boolean {
  return (
    before.resetsAt !== null &&
    read.resetsAt !== null &&
    Math.abs(before.resetsAt - read.resetsAt) >= SAME_WINDOW_TOLERANCE_MS
  )
}

function sameActiveWindow(before: PlanLimit, read: PlanLimit, now: number): boolean {
  return (
    before.resetsAt !== null &&
    read.resetsAt !== null &&
    before.resetsAt > now &&
    read.resetsAt > now &&
    Math.abs(before.resetsAt - read.resetsAt) < SAME_WINDOW_TOLERANCE_MS
  )
}

function readOver(before: PlanLimit | undefined, read: PlanLimit, now: number): PlanLimit {
  if (read.state !== 'ok' || !before || before.state === 'ok') return read
  if ((before.resetsAt ?? 0) <= now || differentWindow(before, read)) return read
  if (before.state === 'reached' && read.usedPercent !== null) return read
  return { ...read, state: before.state }
}

/**
 * A window read from the agent's report over the one known before. A warning the agent pushed
 * holds until its window resets, and so does a block, unless the read shows the window not full.
 * Extra usage covering the window holds with its block: a read that shows it not used up ends it.
 */
export function mergeReadLimit(
  before: PlanLimit | undefined,
  read: PlanLimit,
  now: number,
  options?: MergeReadLimitOptions,
): PlanLimit {
  if (
    options?.monotonic &&
    before &&
    before.usedPercent !== null &&
    sameActiveWindow(before, read, now) &&
    (read.usedPercent === null || read.usedPercent < before.usedPercent)
  ) {
    const hasResponseAt =
      typeof options.responseAt === 'number' && Number.isFinite(options.responseAt)
    const staleReading = hasResponseAt
      ? options.responseAt! < before.observedAt
      : !(before.state === 'reached' && read.usedPercent !== null)
    if (staleReading) return before
  }
  const merged = readOver(before, read, now)
  if (
    !before?.extraUsage ||
    merged.state !== 'reached' ||
    !stillOn(before, now) ||
    differentWindow(before, read)
  ) {
    return merged
  }
  return { ...merged, extraUsage: true }
}

/**
 * The windows after a read of the plan limits. A read lists every window the plan has, so one it
 * no longer lists is gone, as a plan without a 5-hour window answers it null. The extra usage
 * window comes only in rate limit events and stays only while extra usage is in use or its budget
 * is used up, and until it resets. A read with no windows changes nothing, since Claude Code's
 * read answers none when it fails.
 */
export function mergeReadLimits(
  known: readonly PlanLimit[],
  read: readonly PlanLimit[],
  now: number,
  options?: MergeReadLimitOptions,
): PlanLimit[] {
  if (read.length === 0) return [...known]
  const resolvedOptions =
    options?.monotonic && options.responseAt === undefined
      ? { ...options, responseAt: limitsResponseAt(read) }
      : options
  const listed = new Set(read.map((limit) => limit.window))
  const merged = read.map((limit) =>
    mergeReadLimit(
      known.find((before) => before.window === limit.window),
      limit,
      now,
      resolvedOptions,
    ),
  )
  const inUse = merged.some((limit) => limit.extraUsage)
  const kept = known.filter(
    (limit) =>
      limit.window === 'overage' && !listed.has('overage') && overageStands(limit, inUse, now),
  )
  return [...merged, ...kept]
}

const MAX_MODEL_RETRY_ERROR_CHARS = 160
// eslint-disable-next-line no-control-regex
const RETRY_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g
const RETRY_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const RETRY_TOKEN_PREFIX_RE =
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[baprs]|AIza|AKIA)[-_A-Za-z0-9]{8,}\b/g
const RETRY_SECRET_KV_RE =
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|token)\s*[:=]\s*\S+/gi
const RETRY_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const RETRY_URL_CREDENTIALS_RE = /\b(https?:\/\/)[^/\s@]+@/gi
const RETRY_HTTP_WRAPPER_RE = /\b(?:Get|Post|Put|Patch|Delete|Head)\s+"https?:\/\/[^"]+":\s*/g
const RETRY_TCP_ADDR_PAIR_RE =
  /\b(?:read|write|dial)\s+tcp\s+[\da-fA-F.:[\]]+(?:->[\da-fA-F.:[\]]+)?:\s*/gi
const RETRY_WIN_PATH_RE = /[A-Za-z]:\\[^\s"'<>|]+/g
const RETRY_UNC_PATH_RE = /\\\\[^\s"'\\]+\\[^\s"']+/g
const RETRY_UNIX_ABS_PATH_RE = /(^|[\s"'(=])\/(?:[^\s"'/]+\/)+[^\s"']*/g

/**
 * Produces a concise, single-line, redacted description of an upstream retry/timeout error safe
 * for live session state, summaries, and remote views.
 */
export function sanitizeModelRetryError(raw: string): string {
  let text = raw
    .replace(RETRY_CONTROL_CHARS_RE, ' ')
    .replace(RETRY_BEARER_RE, '')
    .replace(RETRY_TOKEN_PREFIX_RE, '')
    .replace(RETRY_SECRET_KV_RE, '')
    .replace(RETRY_URL_CREDENTIALS_RE, '$1')
    .replace(RETRY_EMAIL_RE, '')
    .replace(RETRY_HTTP_WRAPPER_RE, '')
    .replace(RETRY_TCP_ADDR_PAIR_RE, '')
    .replace(RETRY_UNC_PATH_RE, '')
    .replace(RETRY_WIN_PATH_RE, '')
    .replace(RETRY_UNIX_ABS_PATH_RE, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  text = text.replace(/^[:;,\s]+|[:;,\s]+$/g, '').trim()
  if (text.length > MAX_MODEL_RETRY_ERROR_CHARS) {
    text = `${text.slice(0, MAX_MODEL_RETRY_ERROR_CHARS - 1).trimEnd()}…`
  }
  return text
}
