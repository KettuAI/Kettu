// Turns the Claude Agent SDK's messages into patches against Kettu's session model, the same
// patches and effects the ACP mapper produces. A message of a subagent goes to the subagent's
// session, which Kettu shows as a session of its own; everything else to the session it came on.

import path from 'node:path'
import { isAgentBuiltinSource } from '@shared/slash'
import {
  cutToolOutput,
  type BackgroundTaskView,
  type PlanItem,
  type PromptCache,
  type SlashCommand,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import {
  describeHook,
  formatHookFailureMarkdown,
  formatHookFailureTitle,
} from '@shared/hook-failure'
import { kettuGatewayCallOf } from '@shared/mcp-call'
import { addSpeedSample, latestTime, timeRequest } from '@shared/output-speed'
import { agentEntryBefore } from '../artifacts/entries'
import { t } from '../i18n'
import { ClaudeScheduledTracker } from './scheduled'
import { isSleepToolName } from '../interruptible-wait'
import { cacheTtlOfUsage } from '../prompt-cache'
import {
  appendContent,
  attachmentCount,
  base64Size,
  imageCount,
  parseReplayedText,
  replayedAttachment,
  upgradeContext,
} from '../replayed-content'
import {
  addEntry,
  closeThoughts,
  commandDescription,
  compactionEntryId,
  findActiveToolEntryId,
  findMessageEntryId,
  findToolEntryId,
  firstUserMessage,
  isPreambleSummaryTitle,
  lastEntry,
  messageEntryId,
  rateLimitEffects,
  rawInputText,
  renamedByMessage,
  repeatsFirstMessage,
  sessionMessageEntryId,
  titleWithoutAhead,
  toLf,
  toolEffects,
  sanitizeModelRetryError,
  taskNotification,
  toolEntryId,
  withoutAhead,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
  type SubagentState,
} from '../session-updates'
import type {
  ApiUsage,
  AssistantMessage,
  ContentBlock,
  ModelRefusalFallbackMessage,
  SdkMessage,
  SlashCommandInfo,
  StoredMessage,
  StreamEvent,
  SystemMessage,
  ThinkingTokensMessage,
  ToolResultBlock,
  ToolUseBlock,
  ToolUseSummaryMessage,
  UserMessage,
} from './sdk'
import { CLAUDE_HIDDEN as HIDDEN, isClaudeRowlessCall, isClaudeRowWhenFailed } from '../plan-tool'
import { SERVICE_NAME } from '../service-name'
import { workflowToolStructured } from '../workflow/tools'
import { backgroundKind, readsOutput } from './background-kind'
import type { ResolvedContextWindow } from './compact-window'
import { claudeModelName } from './model-rows'
import { mapQuickReply } from './quick-reply'
import { refusalDetails, refusalReasons, RepliesByUuid } from './refusal'
import {
  assistantContextUsedPatch,
  assistantLastRequestPatch,
  contextTokens,
  isStreamingPlaceholderUsage,
  streamingWindow,
  type StreamingUsageMeta,
} from './streaming-usage'
import { ThinkingTokens } from './thinking-tokens'
import { PLAN_TOOLS, resultContent, startsBackgroundWork, SUBAGENT_TOOLS, toolView } from './tools'

export { contextTokens } from './streaming-usage'

/** When a main-thread request went out and started its output, and its output tokens. */
interface RequestTiming {
  startedAt: number
  sentAt: number | null
  tokens: number
}

/** 单条会话投递，在送达时基于目标线程上下文生成补丁与副作用。 */
export interface Delivery {
  /** Agent 侧的会话 ID：主会话 ID 或原生子代理的 task ID。 */
  sessionId: string
  /** 若本条投递报告了后台运行状态切换，附带其摘要以便连接层做唤醒交接保护。 */
  backgroundRunning?: { running: boolean; listed: boolean }
  map(ctx: MapperContext): MapperOutput
}

const output = (): MapperOutput => ({ patches: [], effects: [] })

/** Claude Code's name for a tool of Kettu's own MCP server starts with this. */
const KETTU_PREFIX = `mcp__${SERVICE_NAME}__`
/** Kettu's tools whose streamed arguments show the artifact's viewers where they write. */
const ARTIFACT_WRITES = new Set(['update_artifact'])

/** Claude Code's model name for the messages it writes itself, such as an error. */
export const SYNTHETIC_MODEL = '<synthetic>'

/** Commands Kettu's own controls replace, or that only work in Claude Code's terminal. */
const UNSUPPORTED_COMMANDS: ReadonlySet<string> = new Set([
  'clear',
  'cost',
  'keybindings-help',
  'login',
  'logout',
  'output-style:new',
  'release-notes',
  'todos',
])

export function mapCommands(
  commands: readonly SlashCommandInfo[],
  terminal: ReadonlySet<string>,
  skills?: ReadonlySet<string>,
): SlashCommand[] {
  const out: SlashCommand[] = []
  const seen = new Set<string>()
  for (const command of commands) {
    const { name } = command
    if (!name || /\s/.test(name) || seen.has(name)) continue
    if (UNSUPPORTED_COMMANDS.has(name) || terminal.has(name)) continue
    seen.add(name)
    const hint = Array.isArray(command.argumentHint)
      ? command.argumentHint.join(' ')
      : command.argumentHint
    const isSkill =
      command.source === 'skill' || command.type === 'skill' || (skills?.has(name) ?? false)
    const agentBuiltin = !isSkill && isAgentBuiltinSource(command.source)
    out.push({
      name,
      description: command.description ?? '',
      ...(hint ? { inputHint: hint } : {}),
      ...(isSkill ? { kind: 'skill' as const } : {}),
      ...(agentBuiltin ? { agentBuiltin: true } : {}),
    })
  }
  return out
}

interface Tool {
  name: string
  input: unknown
  /** The session it shows in. */
  sessionId: string
}

interface Task {
  subject: string
  status: PlanItem['status']
}

const TASK_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed'])

/** Text Claude Code puts in a user message for itself, which no thread shows. */
const META_TEXT =
  /^\s*(<local-command-(stdout|stderr|caveat)>|<system-reminder>|<task-notification>|\[Request interrupted by user)/
const COMMAND_NAME = /<command-name>\s*\/?([^<]*?)\s*<\/command-name>/
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/
const COMPACT_SUMMARY = /^This session is being continued from a previous conversation/

function blocksOf(content: string | ContentBlock[] | undefined): ContentBlock[] {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  return Array.isArray(content) ? content : []
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function isToolUse(block: ContentBlock): block is ToolUseBlock {
  return (
    (block.type === 'tool_use' ||
      block.type === 'server_tool_use' ||
      block.type === 'mcp_tool_use') &&
    typeof (block as ToolUseBlock).id === 'string' &&
    (block as ToolUseBlock).id !== '' &&
    typeof (block as ToolUseBlock).name === 'string'
  )
}

function isToolResult(block: ContentBlock): block is ToolResultBlock {
  return (
    block.type === 'tool_result' &&
    typeof (block as ToolResultBlock).tool_use_id === 'string' &&
    (block as ToolResultBlock).tool_use_id !== ''
  )
}

/** A user message's text as the thread shows it: a command as typed, meta text as nothing. */
function userText(value: string): string | null {
  const cleaned = withoutAhead(value)
  if (cleaned === '' && value !== '') return null
  const command = COMMAND_NAME.exec(cleaned)
  if (command) {
    const args = COMMAND_ARGS.exec(cleaned)?.[1]?.trim()
    return `/${command[1]}${args ? ` ${args}` : ''}`
  }
  if (META_TEXT.test(cleaned)) return null
  return cleaned
}

export interface ReplayedSubagent {
  taskId: string
  toolUseId: string
}

const AGENT_ID = /agentId:\s*([\w-]+)/

/** The ended background tasks the list keeps, besides every running one. */
const ENDED_TASKS_KEPT = 20
const ACTIVE_HOOKS_LIMIT = 200
const FAILED_HOOKS_LIMIT = 100
/** The events whose exit code 2 the thread already shows, on the blocked call or as a warning. */
const EXIT_2_SHOWN: ReadonlySet<string> = new Set(['PreToolUse', 'UserPromptSubmit'])
const TASK_TITLE_LIMIT = 300
const TASK_SUMMARY_LIMIT = 1000
const TASK_COMMAND_LIMIT = 2000

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}\u2026` : text
}

interface ActiveHook {
  hookName: string | null
  hookEvent: string | null
  command: string | null
  source: string | null
  stdout: string
  stderr: string
  output: string
}

function hookString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

function appendHookStream(previous: string, incoming: unknown): string {
  if (typeof incoming !== 'string' || incoming === '') return previous
  const next = toLf(incoming)
  if (!previous) return cutToolOutput(next)
  if (next.startsWith(previous)) return cutToolOutput(next)
  return cutToolOutput(previous + next)
}

function sameTurnEntry(
  order: readonly string[],
  byId: Readonly<Record<string, unknown>>,
  entryId: string,
): boolean {
  const index = order.indexOf(entryId)
  if (index < 0) return false
  for (let i = index + 1; i < order.length; i++) {
    const entry = byId[order[i]!] as { kind?: string } | undefined
    if (entry?.kind === 'user') return false
  }
  return true
}

/** Active streaming state for one lane; handles providers that omit `message.id`. */
interface StreamLane {
  messageId: string | null
  entryIds: Partial<Record<'agent' | 'thought', string>>
  streamed: Set<'agent' | 'thought'>
}

/** The number of the latest request. It starts at the time, as sessions keep theirs on restart. */
let requests = Date.now()

/** One open session's mapping state, across its turns. */
export class ClaudeMapper {
  /** The API message each lane streams now; the main thread's lane is ''. */
  private readonly lanes = new Map<string, StreamLane>()
  /** `<message id>:<kind>` of each text or thought that came as stream deltas, until it ends. */
  private readonly streamed = new Set<string>()
  private readonly replies = new RepliesByUuid()
  private readonly tools = new Map<string, Tool>()
  private readonly pendingTools = new WeakMap<MapperContext['scope'], Map<string, ToolUseBlock>>()
  /** The task id of the subagent each Agent call started, by the call's id. */
  private readonly subagents = new Map<string, string>()
  /** The session each running subagent's state goes to, by its task id. */
  private readonly running = new Map<string, string>()
  private readonly tasks = new Map<string, Task>()
  private readonly taskInputs = new Map<string, Record<string, unknown>>()
  readonly scheduled = new ClaudeScheduledTracker()
  /** The commands and monitors the agent left running and those that ended since, oldest first. */
  private readonly background = new Map<string, BackgroundTaskView>()
  /**
   * Tasks whose `completed` status was inferred only because they disappeared from
   * `background_tasks_changed`; a later explicit terminal report may still correct them.
   */
  private readonly inferredEnded = new Set<string>()
  /** Commands still blocking their tool call, which join `background` once they move there. */
  private readonly foreground = new Map<string, BackgroundTaskView>()
  /** Background work still running, background subagents among it, by task id; ambient left out. */
  private readonly working = new Set<string>()
  /**
   * Work counted as background on its start alone, by tool call or task id, which nothing says the
   * end of: a command that began beside its turn, for a Claude Code that sends no list.
   */
  private readonly unreported = new Set<string>()
  /** Claude Code sent its full list of background tasks since its process started. */
  private listed = false
  /** What the session was last told about `working`; null before anything ran. */
  private told: { running: boolean; listed: boolean } | null = null
  private compacting: { rawId: string; entryId: string | null } | null = null
  /**
   * The compaction whose `compact_result` came before its `compact_boundary`, which the boundary
   * still ends: one compaction is one entry whichever of the two comes first.
   */
  private compacted: { rawId: string; entryId: string | null } | null = null
  /** In a replay: the subagents its history started, whose own histories follow. */
  readonly replayed: ReplayedSubagent[] = []
  /** In a subagent's replay: its parent, whose prompt its first message is. */
  private prompter: { parentId: string; messageId: string } | null = null
  /** The model of each subagent that wrote since the last `resized`, by its session. */
  private readonly subagentModels = new Map<string, string>()
  /**
   * When the main thread last sent the model something: a tool result, a retry or a message's end;
   * also when Claude Code's process started or a compaction ended, which no request waits on.
   */
  private lastSentAt: number | null = null
  /** The main thread's request streaming now, timed for its speed. */
  private timing: RequestTiming | null = null
  /** Artifact writes whose arguments stream now, by `<lane>:<block index>`. */
  private readonly writes = new Map<string, { call: string; tool: string; json: string }>()
  /** Artifact writes waiting for their results, by call, with what their arguments were. */
  private readonly pendingWrites = new Map<string, { tool: string; json: string }>()
  /** In-flight hooks tracked from `hook_started` / `hook_progress` until `hook_response`. */
  private readonly activeHooks = new Map<string, ActiveHook>()
  /** Deduplicated failed hook entries within the current turn, keyed by failure signature. */
  private readonly failedHooks = new Map<string, { entryId: string; count: number }>()
  /** A refusal no other model took over, until the message that says what to do about it. */
  private refusal: { entryId: string | null; reasons: string[] } | null = null
  private readonly thinking: ThinkingTokens

  constructor(
    /** The session's own id, Claude Code's. */
    readonly sessionId: string,
    private readonly cwd: string,
    /** The context window and auto-compact threshold of a model, as far as they are known. */
    private readonly windowOf: (model: string, main: boolean) => ResolvedContextWindow = () => ({
      size: null,
      autoCompactWindow: null,
    }),
    /** The folder Claude Code keeps its Plan mode plans in, outside the project; null if unknown. */
    private readonly plans: string | null = null,
  ) {
    this.thinking = new ThinkingTokens(sessionId, (id) => this.running.has(id))
  }

  /** The session a message belongs to: a subagent's, or this one. */
  private route(message: { agent_id?: string; parent_tool_use_id?: string | null }): string {
    if (message.agent_id) return message.agent_id
    const parent = message.parent_tool_use_id
    return (parent && this.subagents.get(parent)) || this.sessionId
  }

  /** What one live message adds to the sessions it belongs to; null for one Kettu does not know. */
  live(message: SdkMessage): Delivery[] | null {
    const ended = this.thinking.follow(message, this.route(message as StreamEvent))
    const deliveries = this.mapped(message)
    return ended.length > 0 ? [...ended, ...(deliveries ?? [])] : deliveries
  }

  private thinkingTokens(message: ThinkingTokensMessage): Delivery[] {
    return this.thinking.estimate(message, this.route(message))
  }

  private mapped(message: SdkMessage): Delivery[] | null {
    switch (message.type) {
      case 'stream_event':
        return this.streamEvent(message as StreamEvent)
      case 'assistant':
        return this.assistant(message as AssistantMessage, false)
      case 'user': {
        const user = message as UserMessage
        if (!user.parent_tool_use_id && !user.agent_id) this.lastSentAt = Date.now()
        if (user.refusal_retry === true) {
          return [
            this.notice(this.route(user), 'info', t('claude.refusal.retrying')),
            ...this.user(user, false),
          ]
        }
        return this.user(user, false)
      }
      case 'system':
        return this.system(message as SystemMessage)
      case 'rate_limit_event': {
        const info = (message as { rate_limit_info?: unknown }).rate_limit_info
        return [
          {
            sessionId: this.sessionId,
            map: (ctx) => {
              const out = output()
              out.effects.push(...rateLimitEffects(info, ctx.now))
              return out
            },
          },
        ]
      }
      case 'tool_use_summary':
        return this.toolUseSummary(message as ToolUseSummaryMessage)
      case 'tool_progress': {
        const id = (message as { tool_use_id?: unknown }).tool_use_id
        const tool = typeof id === 'string' ? this.tools.get(id) : undefined
        if (!tool || typeof id !== 'string') return []
        return [
          { sessionId: tool.sessionId, map: (ctx) => this.toolStatus(ctx, id, 'in_progress') },
        ]
      }
      default:
        return null
    }
  }

  /** Claude Code's summary of a batch of tool calls, which labels the work line they fold into. */
  private toolUseSummary(message: ToolUseSummaryMessage): Delivery[] {
    const label = typeof message.summary === 'string' ? message.summary.trim() : ''
    if (label === '' || !Array.isArray(message.preceding_tool_use_ids)) return []
    const bySession = new Map<string, string[]>()
    for (const toolUseId of message.preceding_tool_use_ids) {
      const tool = this.tools.get(toolUseId)
      if (!tool) continue
      bySession.set(tool.sessionId, [...(bySession.get(tool.sessionId) ?? []), toolUseId])
    }
    return [...bySession].map(([sessionId, toolUseIds]) => ({
      sessionId,
      map: (ctx) => {
        const out = output()
        for (const toolUseId of toolUseIds) {
          const id = findToolEntryId(ctx, toolUseId)
          if (id && ctx.thread.byId[id]?.kind === 'tool') {
            out.patches.push({ op: 'entry.update', id, changes: { label } })
          }
        }
        return out
      },
    }))
  }

  private streamEvent(message: StreamEvent): Delivery[] {
    const { event } = message
    const lane = message.agent_id ?? message.parent_tool_use_id ?? ''
    const sessionId = this.route(message)
    switch (event.type) {
      case 'message_start': {
        if (!event.message) {
          this.lanes.delete(lane)
          return []
        }
        const id = nonEmptyString(event.message.id)
        this.lanes.set(lane, { messageId: id, entryIds: {}, streamed: new Set() })
        if (lane !== '') return []
        // The first content block arrives with message_start, so it times the first output.
        this.timing = { startedAt: Date.now(), sentAt: this.lastSentAt, tokens: 0 }
        const usage = event.message.usage ?? {} // One that names no counts is a request too.
        const model =
          event.message.model && event.message.model !== SYNTHETIC_MODEL
            ? event.message.model
            : null
        const window = model ? this.windowOf(model, true) : null
        const sentAt = this.lastSentAt
        return [{ sessionId, map: (ctx) => this.request(ctx, usage, sentAt, window) }]
      }
      case 'content_block_start': {
        const block = event.content_block
        const state = this.lanes.get(lane)
        if (!block || !state || !isToolUse(block)) return []
        const tool = block.name.startsWith(KETTU_PREFIX)
          ? block.name.slice(KETTU_PREFIX.length)
          : ''
        if (ARTIFACT_WRITES.has(tool) && event.index !== undefined) {
          this.writes.set(`${lane}:${event.index}`, { call: block.id, tool, json: '' })
        }
        return [{ sessionId, map: (ctx) => this.toolUse(ctx, block, sessionId, false) }]
      }
      case 'content_block_delta': {
        const state = this.lanes.get(lane)
        const delta = event.delta
        if (!state || !delta) return []
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text !== '') {
          const value = delta.text
          if (state.messageId !== null) {
            const messageId = state.messageId
            this.streamed.add(`${messageId}:agent`)
            return [{ sessionId, map: (ctx) => this.chunk(ctx, 'agent', messageId, value) }]
          }
          state.streamed.add('agent')
          return [{ sessionId, map: (ctx) => this.anonymousChunk(ctx, 'agent', state, value) }]
        }
        if (
          delta.type === 'thinking_delta' &&
          typeof delta.thinking === 'string' &&
          delta.thinking !== ''
        ) {
          const value = delta.thinking
          if (state.messageId !== null) {
            const messageId = state.messageId
            this.streamed.add(`${messageId}:thought`)
            return [{ sessionId, map: (ctx) => this.chunk(ctx, 'thought', messageId, value) }]
          }
          state.streamed.add('thought')
          return [{ sessionId, map: (ctx) => this.anonymousChunk(ctx, 'thought', state, value) }]
        }
        const write = this.writes.get(`${lane}:${event.index}`)
        if (delta.type === 'input_json_delta' && delta.partial_json && write) {
          write.json += delta.partial_json
          return [this.artifactWrite(sessionId, write, 'delta')]
        }
        return []
      }
      case 'content_block_stop': {
        const state = this.lanes.get(lane)
        if (!state) return []
        const key = `${lane}:${event.index}`
        const write = this.writes.get(key)
        const ended = { sessionId, map: (ctx: MapperContext) => this.written(ctx, state) }
        if (!write) return [ended]
        this.writes.delete(key)
        this.pendingWrites.set(write.call, { tool: write.tool, json: write.json })
        return [ended, this.artifactWrite(sessionId, write, 'done')]
      }
      case 'message_delta': {
        const { usage } = event
        if (lane !== '' || !this.timing || !usage) return []
        const tokens = usage.output_tokens
        if (typeof tokens === 'number') this.timing.tokens = tokens
        return [{ sessionId, map: (ctx) => this.requestCounts(ctx, usage) }]
      }
      case 'message_stop': {
        const timing = this.timing
        if (lane !== '' || !timing) return []
        const endedAt = Date.now()
        this.timing = null
        this.lastSentAt = endedAt
        return [{ sessionId, map: (ctx) => this.speed(ctx, timing, endedAt) }]
      }
      default:
        return []
    }
  }

  private artifactWrite(
    sessionId: string,
    write: { call: string; tool: string; json: string },
    phase: 'delta' | 'done' | 'failed',
  ): Delivery {
    const { call, tool, json } = write
    return {
      sessionId,
      map: (ctx) => {
        const out = output()
        if (!ctx.replaying) out.effects.push({ kind: 'artifactWrite', call, tool, json, phase })
        return out
      },
    }
  }

  /**
   * Ends the message's reply or thought once a block of it ends: blocks stream one at a time, so
   * its text is whole even when the turn goes on with nothing that shows in the thread.
   */
  private written(ctx: MapperContext, state: StreamLane): MapperOutput {
    const out = output()
    closeThoughts(ctx, out)
    const id =
      state.messageId !== null
        ? findMessageEntryId(ctx, 'agent', state.messageId)
        : (state.entryIds.agent ?? null)
    const entry = id ? ctx.thread.byId[id] : undefined
    if (id && entry?.kind === 'agent' && entry.streaming) {
      out.patches.push({ op: 'entry.update', id, changes: { streaming: false } })
    }
    return out
  }

  /**
   * The main thread's request to its model: its context so far, and a renewed cache, with what it
   * read from that cache and wrote to it, by which a resume is checked.
   */
  private request(
    ctx: MapperContext,
    usage:
      | {
          input_tokens?: number | null
          cache_read_input_tokens?: number | null
          cache_creation_input_tokens?: number | null
        }
      | undefined,
    sentAt: number | null = null,
    window: ResolvedContextWindow | null = null,
  ): MapperOutput {
    const out = output()
    if (ctx.replaying) return out
    const previous = ctx.thread.session.usage
    const { size, autoCompactWindow, cap } = streamingWindow(window, previous)
    const placeholder =
      usage !== undefined &&
      isStreamingPlaceholderUsage(usage, { size: cap, previousUsed: previous?.used ?? 0 })
    // A provider that counts no request tokens sends zeros; that is no count, not an empty context.
    const counted = usage ? contextTokens(usage) : null
    // Preserve pending post-compaction usage until real non-zero request tokens arrive.
    if (previous?.pending && (counted === null || counted === 0)) return out
    const used = placeholder || (counted === 0 && (previous?.used ?? 0) > 0) ? null : counted
    const counts = !ctx.cancelling
    if (used === null && !counts) return out
    out.patches.push({
      op: 'session.update',
      changes: {
        usage: {
          used: used ?? previous?.used ?? 0,
          size,
          ...(previous?.pending && placeholder ? { pending: true } : {}),
          ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
          cost: previous?.cost ?? null,
          tokens: previous?.tokens ?? null,
          ...(counts
            ? { cache: { lastRequestAt: ctx.now, ttl: previous?.cache?.ttl ?? null } }
            : previous?.cache
              ? { cache: previous.cache }
              : {}),
        },
        ...(counts && usage
          ? {
              lastRequest: {
                id: ++requests,
                at: latestTime(sentAt, ctx.thread.session.turnStartedAt) ?? ctx.now,
                input: placeholder ? null : (usage.input_tokens ?? null),
                cacheRead: placeholder ? null : (usage.cache_read_input_tokens ?? null),
                cacheWrite: placeholder ? null : (usage.cache_creation_input_tokens ?? null),
                output: null,
                ms: null,
              },
            }
          : {}),
      },
    })
    if (!counts) return out
    const read = usage?.cache_read_input_tokens
    const written = usage?.cache_creation_input_tokens
    out.effects.push(
      typeof read === 'number' || typeof written === 'number'
        ? { kind: 'request', cache: { read: read ?? 0, written: written ?? 0 } }
        : { kind: 'request' },
    )
    return out
  }

  private appendChunk(
    ctx: MapperContext,
    kind: 'agent' | 'thought',
    id: string,
    value: string,
  ): MapperOutput {
    const out = output()
    const existing = ctx.thread.byId[id]
    if (existing?.kind === kind) {
      out.patches.push({ op: 'entry.appendText', id, text: toLf(value) })
      // A later text block of a message carries on its reply; a thinking block right after another
      // carries on the thought and accumulates its duration.
      if (
        !existing.streaming &&
        !ctx.replaying &&
        (existing.kind === 'agent' || lastEntry(ctx.thread)?.id === id)
      ) {
        out.patches.push({ op: 'entry.update', id, changes: { streaming: true } })
        if (existing.kind === 'thought') {
          ctx.scope.thoughts.set(id, ctx.now - (existing.durationMs ?? 0))
        }
      }
      return out
    }
    const streaming = !ctx.replaying
    if (kind === 'agent') {
      addEntry(ctx, out, {
        kind: 'agent',
        id,
        markdown: toLf(value),
        attachments: [],
        streaming,
        ...(streaming ? { at: ctx.now } : {}),
      })
    } else {
      addEntry(ctx, out, { kind: 'thought', id, markdown: toLf(value), streaming })
      if (streaming) ctx.scope.thoughts.set(id, ctx.now)
    }
    return out
  }

  private chunk(
    ctx: MapperContext,
    kind: 'agent' | 'thought',
    messageId: string | null | undefined,
    value: string,
  ): MapperOutput {
    const id = messageEntryId(ctx, kind, messageId) ?? ctx.nextId()
    return this.appendChunk(ctx, kind, id, value)
  }

  private anonymousChunk(
    ctx: MapperContext,
    kind: 'agent' | 'thought',
    state: StreamLane,
    value: string,
  ): MapperOutput {
    const id = state.entryIds[kind] ?? (state.entryIds[kind] = ctx.nextId())
    return this.appendChunk(ctx, kind, id, value)
  }

  private assistant(message: AssistantMessage, replaying: boolean): Delivery[] {
    const sessionId = this.route(message)
    // Claude Code's own messages: a command's output shows as the reply, an error as the turn's.
    if (
      message.message.model === SYNTHETIC_MODEL &&
      (replaying || message.error || sessionId !== this.sessionId)
    ) {
      return replaying || sessionId !== this.sessionId ? [] : this.refused(message)
    }
    const lane = message.agent_id ?? message.parent_tool_use_id ?? ''
    const rawMessageId = nonEmptyString(message.message.id)
    const laneState = !replaying && rawMessageId === null ? this.lanes.get(lane) : undefined
    const anonymousState = laneState?.messageId === null ? laneState : undefined
    const messageId = rawMessageId ?? nonEmptyString(message.uuid)
    if (!replaying && sessionId === this.sessionId) this.replies.note(message.uuid, messageId)
    const deliveries: Delivery[] = []
    let consumedText = false
    let consumedThought = false
    for (const block of blocksOf(message.message.content)) {
      if (block.type === 'text') {
        const value = (block as { text?: unknown }).text
        if (typeof value !== 'string' || value === '') continue
        if (
          !replaying &&
          (consumedText ||
            (rawMessageId !== null
              ? this.streamed.delete(`${rawMessageId}:agent`)
              : (anonymousState?.streamed.delete('agent') ?? false)))
        ) {
          consumedText = true
          continue
        }
        deliveries.push({ sessionId, map: (ctx) => this.chunk(ctx, 'agent', messageId, value) })
      } else if (block.type === 'thinking') {
        const value = (block as { thinking?: unknown }).thinking
        if (typeof value !== 'string' || value === '') continue
        if (
          !replaying &&
          (consumedThought ||
            (rawMessageId !== null
              ? this.streamed.delete(`${rawMessageId}:thought`)
              : (anonymousState?.streamed.delete('thought') ?? false)))
        ) {
          consumedThought = true
          continue
        }
        deliveries.push({ sessionId, map: (ctx) => this.chunk(ctx, 'thought', messageId, value) })
      } else if (isToolUse(block)) {
        deliveries.push({ sessionId, map: (ctx) => this.toolUse(ctx, block, sessionId, true) })
      } else if ('tool_use_id' in block) {
        deliveries.push({ sessionId, map: (ctx) => this.toolResult(ctx, block, undefined) })
      }
    }
    const ownModel = message.message.model
    if (sessionId !== this.sessionId && ownModel && ownModel !== SYNTHETIC_MODEL) {
      deliveries.push({ sessionId, map: (ctx) => subagentModel(ctx, ownModel) })
    }
    const usage = message.message.usage
    if (!replaying && usage) {
      const isMain = sessionId === this.sessionId
      const model =
        message.message.model && message.message.model !== SYNTHETIC_MODEL
          ? message.message.model
          : null
      if (!isMain && model) this.subagentModels.set(sessionId, model)
      const window = model ? this.windowOf(model, isMain) : null
      const meta = {
        stopReason: message.message.stop_reason,
        streaming: isMain ? this.timing !== null : this.lanes.has(lane),
      }
      if (isMain) {
        deliveries.push({
          sessionId,
          map: (ctx) => this.contextUsed(ctx, usage, window, undefined, meta),
        })
        deliveries.push({
          sessionId,
          map: (ctx) => this.lastRequestInput(ctx, usage, window, meta),
        })
      } else {
        deliveries.push({
          sessionId,
          map: (ctx) => {
            const ttl = cacheTtlOfUsage(usage) ?? ctx.thread.session.usage?.cache?.ttl ?? null
            const out = this.contextUsed(ctx, usage, window, { lastRequestAt: ctx.now, ttl }, meta)
            return { ...out, effects: [...out.effects, { kind: 'subagentRequest' }] }
          },
        })
      }
    }
    return deliveries
  }

  /**
   * The windows of the subagents that wrote since the last call, now that Claude Code reported its
   * models' own windows with a result.
   */
  resized(): Delivery[] {
    const deliveries: Delivery[] = []
    for (const [sessionId, model] of this.subagentModels) {
      const resolved = this.windowOf(model, false)
      deliveries.push({
        sessionId,
        map: (ctx) => {
          const out = output()
          const usage = ctx.thread.session.usage
          if (!usage) return out
          const { size, autoCompactWindow } = streamingWindow(resolved, usage)
          if (usage.size !== size || usage.autoCompactWindow !== autoCompactWindow) {
            const nextUsage = { ...usage, size }
            if (autoCompactWindow !== undefined) nextUsage.autoCompactWindow = autoCompactWindow
            else delete nextUsage.autoCompactWindow
            out.patches.push({
              op: 'session.update',
              changes: { usage: nextUsage },
            })
          }
          return out
        },
      })
    }
    this.subagentModels.clear()
    return deliveries
  }

  /**
   * One request's speed, from when it went out (the turn's start or the main thread's latest input)
   * to its message_stop, whether its output streamed or came whole through a buffering proxy.
   */
  private speed(ctx: MapperContext, timing: RequestTiming, endedAt: number): MapperOutput {
    const out = output()
    const session = ctx.thread.session
    const sentAt = latestTime(timing.sentAt, session.turnStartedAt)
    // message_start comes before any thinking, so nothing was written ahead of it.
    const sample = timeRequest(timing.tokens, sentAt, timing.startedAt, endedAt, 0)
    const speed = sample && addSpeedSample(session.speed, sample, session.turnStartedAt)
    const last = session.lastRequest
    const lastRequest =
      last && last.output === null
        ? { ...last, output: timing.tokens, ms: endedAt - last.at }
        : undefined
    // Anchor prompt-cache expiry at message_stop rather than message_start so long thinking
    // responses do not prematurely shave time off the TTL countdown.
    const previousUsage = session.usage
    const updatedUsage =
      previousUsage?.cache && endedAt > previousUsage.cache.lastRequestAt
        ? {
            ...previousUsage,
            cache: { lastRequestAt: endedAt, ttl: previousUsage.cache.ttl },
          }
        : undefined
    if (speed || lastRequest || updatedUsage) {
      out.patches.push({
        op: 'session.update',
        changes: {
          ...(speed ? { speed } : {}),
          ...(lastRequest ? { lastRequest } : {}),
          ...(updatedUsage ? { usage: updatedUsage } : {}),
        },
      })
    }
    return out
  }

  /**
   * The latest request's input as its end counts it: a compatible gateway may start with an
   * estimate. Counts it leaves out stay, and zero is a count. Only the request's own numbers
   * change; the turn's totals come with its result.
   */
  private requestCounts(ctx: MapperContext, usage: ApiUsage): MapperOutput {
    const out = output()
    const last = ctx.thread.session.lastRequest
    // One with its output has ended: this request was not noted as the latest.
    if (ctx.replaying || !last || last.output !== null) return out
    const input = usage.input_tokens ?? last.input
    const cacheRead = usage.cache_read_input_tokens ?? last.cacheRead
    const cacheWrite = usage.cache_creation_input_tokens ?? last.cacheWrite
    if (last.input === input && last.cacheRead === cacheRead && last.cacheWrite === cacheWrite) {
      return out
    }
    out.patches.push({
      op: 'session.update',
      changes: { lastRequest: { ...last, input, cacheRead, cacheWrite } },
    })
    return out
  }

  /**
   * The latest request's input as its response counts it: a provider that sends zeros when the
   * request starts reports the real counts only here.
   */
  private lastRequestInput(
    ctx: MapperContext,
    usage: NonNullable<AssistantMessage['message']['usage']>,
    window: ResolvedContextWindow | null = null,
    meta?: StreamingUsageMeta,
  ): MapperOutput {
    const out = output()
    const patch = assistantLastRequestPatch(
      ctx.thread.session.lastRequest,
      ctx.thread.session.usage,
      usage,
      window,
      meta,
    )
    if (patch) out.patches.push(patch)
    return out
  }

  private contextUsed(
    ctx: MapperContext,
    usage: NonNullable<AssistantMessage['message']['usage']>,
    window: ResolvedContextWindow | null = null,
    cache: PromptCache | undefined = ctx.thread.session.usage?.cache,
    meta?: StreamingUsageMeta,
  ): MapperOutput {
    const out = output()
    const patch = assistantContextUsedPatch(ctx.thread.session.usage, usage, window, cache, meta)
    if (patch) out.patches.push(patch)
    return out
  }

  /** Whether a write's input names a file in Claude Code's folder of plans. */
  private isPlan(input: unknown): boolean {
    const file = (input as { file_path?: unknown } | null)?.file_path
    if (this.plans === null || typeof file !== 'string' || !path.isAbsolute(file)) return false
    const key = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value)
    const folder = key(path.resolve(this.plans))
    return key(path.resolve(file)).startsWith(
      folder.endsWith(path.sep) ? folder : folder + path.sep,
    )
  }

  /** A tool call as its input stands; `complete` once its input is whole. */
  private toolUse(
    ctx: MapperContext,
    block: ToolUseBlock,
    sessionId: string,
    complete: boolean,
    asked = false,
    preview = false,
  ): MapperOutput {
    const out = output()
    const { name } = block
    if (!preview) this.tools.set(block.id, { name, input: block.input, sessionId })
    const pending = !preview && !ctx.replaying && (this.pendingTools.get(ctx.scope) ?? new Map())
    if (pending) this.pendingTools.set(ctx.scope, pending.set(block.id, block))
    // The host wrote the plan or the report from the call itself; a call that waits for an answer keeps its row.
    if (isClaudeRowlessCall(name) && !asked) return out
    if (name === 'TodoWrite') {
      if (complete && !preview) this.todoPlan(ctx, out, block.input)
      return out
    }
    if (PLAN_TOOLS.has(name)) {
      if (complete && !preview) this.taskInputs.set(block.id, inputOf(block.input))
      return out
    }
    // A subagent shows as a session of its own, unless the call needs an answer first.
    if (SUBAGENT_TOOLS.has(name) && !asked) return out
    // A plan Claude Code writes into its own folder is no change of the project, so it shows no
    // row; in Plan mode a write's row waits for the path that tells.
    if (FILE_WRITES.has(name) && !asked && !findActiveToolEntryId(ctx, block.id)) {
      if (!complete && planning(ctx)) return out
      if (complete && this.isPlan(block.input)) return out
    }
    const id = toolEntryId(ctx, block.id)
    if (!ctx.replaying && isSleepToolName(name)) {
      out.effects.push({ kind: 'interruptibleWait', id, active: true })
    }
    const view = toolView(name, complete ? block.input : {}, this.cwd)
    const existing = ctx.thread.byId[id]
    const raw = complete ? rawInputText(block.input) : undefined
    const description = complete ? commandDescription(block.input) : undefined
    if (existing?.kind === 'tool') {
      if (!complete) return out
      if (!preview && (existing.status === 'pending' || existing.status === 'in_progress')) {
        this.noteBackgroundStart(ctx, out, block)
      }
      const changes = {
        title: view.title,
        toolKind: view.toolKind,
        locations: view.locations,
        ...(existing.status === 'pending' || view.content.length > 0
          ? { content: view.content }
          : {}),
        ...(raw !== undefined ? { rawInput: raw } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(view.question !== undefined ? { question: view.question } : {}),
      }
      out.patches.push({ op: 'entry.update', id, changes })
      return out
    }
    if (complete && !preview) this.noteBackgroundStart(ctx, out, block)
    const entry: ToolEntry = {
      kind: 'tool',
      id,
      title: view.title,
      toolKind: view.toolKind,
      status: 'pending',
      content: view.content,
      locations: view.locations,
      permission: null,
      permissionResult: null,
      ...(raw !== undefined ? { rawInput: raw } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(view.question !== undefined ? { question: view.question } : {}),
    }
    addEntry(ctx, out, entry)
    return out
  }

  /** Records fallback background work once complete input arrives, before Claude Code lists tasks. */
  private noteBackgroundStart(ctx: MapperContext, out: MapperOutput, block: ToolUseBlock): void {
    // Once Claude Code lists its background work, the list says when this command runs.
    if (
      ctx.replaying ||
      this.listed ||
      this.unreported.has(block.id) ||
      !startsBackgroundWork(block.name, block.input)
    ) {
      return
    }
    this.unreported.add(block.id)
    out.effects.push({ kind: 'background' })
  }

  /** The tool entry a permission request belongs to, added first if the thread has none. */
  permissionTool(
    ctx: MapperContext,
    block: ToolUseBlock,
    sessionId: string,
    options?: { preview?: boolean },
  ): MapperOutput {
    return this.toolUse(ctx, block, sessionId, true, true, options?.preview === true)
  }

  /** Moves a tool call to `status`, as a permission or Claude Code's progress tells. */
  toolStatus(ctx: MapperContext, toolUseId: string, status: ToolEntry['status']): MapperOutput {
    const out = output()
    const id = findActiveToolEntryId(ctx, toolUseId)
    const entry = id ? ctx.thread.byId[id] : undefined
    if (!id || entry?.kind !== 'tool' || entry.status !== 'pending') return out
    out.patches.push({ op: 'entry.update', id, changes: { status } })
    toolEffects(out, toolUseId, id, entry.status, { ...entry, status })
    return out
  }

  private user(message: UserMessage, replaying: boolean): Delivery[] {
    if (!replaying) {
      const lane = message.agent_id ?? message.parent_tool_use_id ?? ''
      if (this.lanes.get(lane)?.messageId === null) this.lanes.delete(lane)
    }
    const deliveries: Delivery[] = []
    const blocks = blocksOf(message.message.content)
    for (const block of blocks) {
      if (!('tool_use_id' in block)) continue
      const tool = this.tools.get(block.tool_use_id)
      const sessionId = tool?.sessionId ?? this.route(message)
      const structured = message.tool_use_result
      deliveries.push({ sessionId, map: (ctx) => this.toolResult(ctx, block, structured) })
      if (!isToolResult(block)) continue
      const write = this.pendingWrites.get(block.tool_use_id)
      if (write) {
        this.pendingWrites.delete(block.tool_use_id)
        // A refused or failed write takes back what it showed of itself.
        if (block.is_error === true) {
          deliveries.push(
            this.artifactWrite(sessionId, { call: block.tool_use_id, ...write }, 'failed'),
          )
        }
      }
    }
    if (!message.parent_tool_use_id && !message.agent_id) {
      const resumed = blocks.flatMap((block) =>
        block.type === 'text' ? (taskNotification((block as { text: string }).text) ?? []) : [],
      )
      if (resumed.length > 0) {
        deliveries.push({
          sessionId: this.sessionId,
          map: () => ({ patches: [], effects: resumed }),
        })
      }
    }
    // Live, the host added the user's own message when it sent it; others are Claude Code's.
    if (!replaying || message.parent_tool_use_id) return deliveries
    const content = blocks.filter((block) => !isToolResult(block))
    const uuid = nonEmptyString(message.uuid)
    if (content.length === 0 || !uuid) return deliveries
    deliveries.push({
      sessionId: this.sessionId,
      map: (ctx) => this.replayedUser(ctx, uuid, content),
    })
    return deliveries
  }

  private toolResult(
    ctx: MapperContext,
    block: ToolResultBlock,
    structured: unknown,
  ): MapperOutput {
    const out = output()
    this.pendingTools.get(ctx.scope)?.delete(block.tool_use_id)
    if (!isToolResult(block)) return out
    if (block.is_error === true && this.unreported.delete(block.tool_use_id)) {
      // A refused command started nothing; the list or an end would say so if Claude Code sent one.
      if (this.unreported.size === 0 && this.working.size === 0 && this.told === null) {
        out.effects.push({ kind: 'backgroundRunning', running: false, listed: this.listed })
      }
    }
    const tool = this.tools.get(block.tool_use_id)
    const name = tool?.name ?? ''
    if (PLAN_TOOLS.has(name)) {
      if (name !== 'TodoWrite') this.taskResult(ctx, out, block, structured, name)
      return out
    }
    if (SUBAGENT_TOOLS.has(name) && !this.subagents.has(block.tool_use_id)) {
      this.subagentResult(ctx, out, block, structured, tool!)
      return out
    }
    const existingId = findActiveToolEntryId(ctx, block.tool_use_id)
    this.scheduled.applyBlock(ctx, out, block, tool, structured, existingId, this.background)
    if (!ctx.replaying && isSleepToolName(name)) {
      const waitId =
        existingId ?? findToolEntryId(ctx, block.tool_use_id) ?? `t:${block.tool_use_id}`
      out.effects.push({ kind: 'interruptibleWait', id: waitId, active: false })
    }
    const entry = existingId ? ctx.thread.byId[existingId] : undefined
    if (!entry && tool && block.is_error === true && isClaudeRowWhenFailed(name)) {
      // A memory write that failed wrote nothing, so its call shows as a failed row.
      const id = toolEntryId(ctx, block.tool_use_id)
      const view = toolView(name, tool.input, this.cwd)
      addEntry(ctx, out, {
        kind: 'tool',
        id,
        title: view.title,
        toolKind: view.toolKind,
        status: 'failed',
        content: resultContent(name, block, structured, view.content) ?? view.content,
        locations: view.locations,
        permission: null,
        permissionResult: null,
      })
      return out
    }
    if (!existingId || entry?.kind !== 'tool') return out
    const id = existingId
    const status: ToolEntry['status'] = block.is_error === true ? 'failed' : 'completed'
    const content = resultContent(name, block, structured, entry.content)
    const own = name.startsWith(KETTU_PREFIX)
      ? workflowToolStructured(
          kettuGatewayCallOf(name, tool?.input)?.tool ?? name.slice(KETTU_PREFIX.length),
          structured,
        )
      : undefined
    const changes = {
      status,
      ...(content ? { content } : {}),
      ...(own ? { structured: own } : {}),
      ...(name === 'ExitPlanMode' && status === 'completed' ? { title: 'Exited Plan Mode' } : {}),
    }
    out.patches.push({ op: 'entry.update', id, changes })
    toolEffects(out, block.tool_use_id, id, entry.status, { ...entry, ...changes })
    return out
  }

  /**
   * A subagent's result where no task started it here, as in a replay: the subagent's session
   * when the result names it, else the call itself.
   */
  private subagentResult(
    ctx: MapperContext,
    out: MapperOutput,
    block: ToolResultBlock,
    structured: unknown,
    tool: Tool,
  ): void {
    const input = inputOf(tool.input)
    const result = inputOf(structured)
    const named = result.agentId
    const taskId =
      typeof named === 'string' ? named : (AGENT_ID.exec(resultText(block))?.[1] ?? null)
    const failed = block.is_error === true
    if (taskId) {
      this.subagents.set(block.tool_use_id, taskId)
      if (ctx.replaying) this.replayed.push({ taskId, toolUseId: block.tool_use_id })
      out.effects.push({
        kind: 'subagent',
        sessionId: taskId,
        title: typeof input.description === 'string' ? input.description : null,
        description: typeof input.subagent_type === 'string' ? input.subagent_type : null,
        canCancel: false,
        state: {
          kind: 'idle',
          stopReason: failed ? 'error' : 'end_turn',
          error: failed ? { message: resultText(block) || t('session.subagent.failed') } : null,
          tokens: null,
        },
        // Claude Code hands back a subagent's own worktree only when the subagent changed files.
        ...(typeof result.worktreePath === 'string' && result.worktreePath !== ''
          ? {
              worktree: {
                path: result.worktreePath,
                branch: typeof result.worktreeBranch === 'string' ? result.worktreeBranch : null,
              },
            }
          : {}),
      })
      return
    }
    const view = toolView(tool.name, tool.input, this.cwd)
    const content = resultContent(tool.name, block, structured, view.content) ?? view.content
    addEntry(ctx, out, {
      kind: 'tool',
      id: toolEntryId(ctx, block.tool_use_id),
      title: view.title,
      toolKind: view.toolKind,
      status: failed ? 'failed' : 'completed',
      content,
      locations: view.locations,
      permission: null,
      permissionResult: null,
    })
  }

  private todoPlan(ctx: MapperContext, out: MapperOutput, input: unknown): void {
    const todos = inputOf(input).todos
    if (!Array.isArray(todos)) return
    const items: PlanItem[] = []
    for (const todo of todos as unknown[]) {
      const fields = inputOf(todo)
      if (typeof fields.content !== 'string') continue
      const status = TASK_STATUSES.has(String(fields.status))
        ? (fields.status as PlanItem['status'])
        : 'pending'
      items.push({ content: fields.content, priority: 'medium', status })
    }
    setPlan(ctx, out, items)
  }

  private taskResult(
    ctx: MapperContext,
    out: MapperOutput,
    block: ToolResultBlock,
    structured: unknown,
    name: string,
  ): void {
    if (block.is_error === true) return
    const input = this.taskInputs.get(block.tool_use_id) ?? {}
    const shaped = inputOf(structured)
    const text = resultText(block)
    if (name === 'TaskCreate') {
      const task = inputOf(shaped.task)
      const id = (typeof task.id === 'string' ? task.id : null) ?? /#(\d+)/.exec(text)?.[1] ?? null
      const subject =
        typeof task.subject === 'string'
          ? task.subject
          : typeof input.subject === 'string'
            ? input.subject
            : null
      if (id === null || subject === null) return
      this.tasks.set(id, { subject, status: 'pending' })
    } else if (name === 'TaskUpdate') {
      const id = typeof input.taskId === 'string' ? input.taskId : null
      const task = id === null ? undefined : this.tasks.get(id)
      if (id === null || !task) return
      if (input.status === 'deleted') this.tasks.delete(id)
      else {
        if (typeof input.status === 'string' && TASK_STATUSES.has(input.status)) {
          task.status = input.status as PlanItem['status']
        }
        if (typeof input.subject === 'string') task.subject = input.subject
      }
    } else if (name === 'TaskList' && Array.isArray(shaped.tasks)) {
      this.tasks.clear()
      for (const item of shaped.tasks as unknown[]) {
        const fields = inputOf(item)
        if (typeof fields.id !== 'string' || typeof fields.subject !== 'string') continue
        const status = TASK_STATUSES.has(String(fields.status))
          ? (fields.status as PlanItem['status'])
          : 'pending'
        this.tasks.set(fields.id, { subject: fields.subject, status })
      }
    } else {
      return
    }
    setPlan(
      ctx,
      out,
      [...this.tasks.values()].map((task) => ({
        content: task.subject,
        priority: 'medium',
        status: task.status,
      })),
    )
  }

  private replayedUser(ctx: MapperContext, uuid: string, blocks: ContentBlock[]): MapperOutput {
    const out = output()
    const texts = blocks.flatMap((block) =>
      block.type === 'text' ? [(block as { text: string }).text] : [],
    )
    const joined = texts.join('\n')
    if (COMPACT_SUMMARY.test(joined)) {
      addEntry(ctx, out, {
        kind: 'compaction',
        id: compactionEntryId(ctx, uuid),
        status: 'completed',
        summary: toLf(joined),
      })
      return out
    }
    const prompter = this.prompter
    if (prompter && texts.length > 0) {
      // A subagent's first message is the prompt its parent gave it.
      this.prompter = null
      addEntry(ctx, out, {
        kind: 'session_message',
        id: sessionMessageEntryId(ctx, prompter.messageId),
        senderId: ctx.sessionIdFor(prompter.parentId),
        content: [{ type: 'text', text: toLf(joined) }],
      })
      return out
    }
    const id = messageEntryId(ctx, 'user', uuid) ?? ctx.nextId()
    let content: UserContent[] = []
    for (const block of blocks) {
      if (block.type === 'text') {
        const value = userText((block as { text: string }).text)
        if (value === null) continue
        const upgraded = upgradeContext(content, value)
        if (upgraded) {
          content = upgraded
          continue
        }
        const parts = parseReplayedText(value, id, content, out)
        content = appendContent(content, parts ?? [{ type: 'text', text: value }])
      } else if (block.type === 'image') {
        const source = (block as { source?: { type?: string; media_type?: string; data?: string } })
          .source
        if (source?.type !== 'base64' || !source.media_type || !source.data) continue
        const attachment = replayedAttachment(id, attachmentCount(content) + 1, {
          type: 'image',
          name: t('content.image', { number: imageCount(content) + 1 }),
          uri: null,
          mimeType: source.media_type,
          size: base64Size(source.data),
          sent: 'image',
        })
        out.effects.push({
          kind: 'replayImage',
          entryId: id,
          attachmentId: attachment.id,
          mimeType: source.media_type,
          data: source.data,
        })
        content = appendContent(content, [{ type: 'ref', ref: { kind: 'attachment', attachment } }])
      }
    }
    if (content.length === 0) return out
    // Each user message starts a turn, which scopes "current" plans.
    ctx.scope.planId = null
    const existing = ctx.thread.byId[id]
    if (existing?.kind === 'user') {
      out.patches.push({
        op: 'entry.update',
        id,
        changes: {
          content: appendContent(existing.content, content),
          ...(existing.agentRef || !uuid ? {} : { agentRef: uuid }),
        },
      })
    } else {
      // 回放历史用户消息时保留其 Claude transcript uuid 作为 agentRef，供后续 fork / rewind 精确匹配。
      addEntry(ctx, out, { kind: 'user', id, content, ...(uuid ? { agentRef: uuid } : {}) })
    }
    return out
  }

  private system(message: SystemMessage): Delivery[] | null {
    const parent = this.sessionId
    switch (message.subtype) {
      case 'api_retry': {
        // The request goes out again, so it is timed from the retry.
        const now = Date.now()
        this.lastSentAt = now
        const attempt =
          typeof message.attempt === 'number' &&
          Number.isInteger(message.attempt) &&
          message.attempt > 0
            ? message.attempt
            : undefined
        const maxAttempts =
          typeof message.max_retries === 'number' &&
          Number.isInteger(message.max_retries) &&
          message.max_retries > 0
            ? message.max_retries
            : undefined
        const rawError =
          typeof message.error === 'string'
            ? message.error
            : typeof message.error_status === 'number'
              ? `HTTP ${message.error_status}`
              : undefined
        const error = rawError ? sanitizeModelRetryError(rawError) || undefined : undefined
        const retryDelayMs =
          typeof message.retry_delay_ms === 'number' &&
          Number.isFinite(message.retry_delay_ms) &&
          message.retry_delay_ms > 0
            ? Math.round(message.retry_delay_ms)
            : undefined
        return [
          {
            sessionId: parent,
            map: () => ({
              patches: [],
              effects: [
                {
                  kind: 'modelRetry',
                  ...(attempt !== undefined ? { attempt } : {}),
                  ...(maxAttempts !== undefined ? { maxAttempts } : {}),
                  ...(error !== undefined ? { error } : {}),
                  ...(retryDelayMs !== undefined ? { nextRetryAt: now + retryDelayMs } : {}),
                  observedAt: now,
                },
              ],
            }),
          },
        ]
      }
      case 'thinking_tokens':
        return this.thinkingTokens(message as ThinkingTokensMessage)
      case 'init':
        // A process that just started sends its first request now, not when the turn began.
        this.lastSentAt = Date.now()
        this.refusal = null
        return []
      case 'model_refusal_fallback':
        return this.refusalFallback(message as ModelRefusalFallbackMessage)
      case 'model_refusal_no_fallback': {
        const refusal = { entryId: null as string | null, reasons: refusalReasons(message) }
        this.refusal = refusal
        return [this.refusalNotice(refusal, nonEmptyString(message.content))]
      }
      case 'informational': {
        // The quieter levels are status lines Claude Code shows dimmed or not at all.
        const text = nonEmptyString(message.content)?.trim()
        return message.level === 'warning' && text ? [this.notice(parent, 'warning', text)] : null
      }
      case 'session_state_changed':
        return []
      case 'hook_started':
        return this.hookStarted(message)
      case 'hook_progress':
        return this.hookProgress(message)
      case 'hook_response':
        return this.hookResponse(message)
      case 'status': {
        const status = message.status
        const mode = message.permissionMode
        const deliveries: Delivery[] = []
        if (typeof mode === 'string') {
          deliveries.push({ sessionId: parent, map: (ctx) => modeChange(ctx, mode) })
        }
        if (status === 'compacting' && !this.compacting) {
          const ref = { rawId: String(message.uuid ?? Date.now()), entryId: null as string | null }
          this.compacting = ref
          this.compacted = null
          deliveries.push({
            sessionId: parent,
            map: (ctx) => {
              const out = output()
              const id = compactionEntryId(ctx, ref.rawId)
              ref.entryId = id
              if (!ctx.thread.byId[id]) {
                addEntry(ctx, out, { kind: 'compaction', id, status: 'in_progress', summary: '' })
              }
              return out
            },
          })
        } else if (status !== 'compacting' && this.compacting && message.compact_result) {
          const ref = this.compacting
          this.compacting = null
          // The request after a compaction goes out once it ends.
          this.lastSentAt = Date.now()
          const failed = message.compact_result === 'failed'
          this.compacted = failed ? null : ref
          const error = typeof message.compact_error === 'string' ? message.compact_error : ''
          deliveries.push({
            sessionId: parent,
            map: (ctx) => {
              const out = output()
              const id = ref.entryId ?? compactionEntryId(ctx, ref.rawId)
              ref.entryId = id
              if (ctx.thread.byId[id]?.kind !== 'compaction') return out
              out.patches.push({
                op: 'entry.update',
                id,
                changes: failed ? { status: 'failed', summary: error } : { status: 'completed' },
              })
              return out
            },
          })
        }
        return deliveries
      }
      case 'compact_boundary': {
        const ref = this.compacting ?? this.compacted
        const fallbackRawId = String(message.uuid ?? Date.now())
        this.lastSentAt = Date.now()
        this.compacting = null
        this.compacted = null
        return [
          {
            sessionId: parent,
            map: (ctx) => {
              const out = output()
              const id = ref?.entryId ?? compactionEntryId(ctx, ref?.rawId ?? fallbackRawId)
              if (ref) ref.entryId = id
              const entry = ctx.thread.byId[id]
              if (entry?.kind === 'compaction') {
                if (entry.status !== 'completed') {
                  out.patches.push({ op: 'entry.update', id, changes: { status: 'completed' } })
                }
              } else {
                addEntry(ctx, out, { kind: 'compaction', id, status: 'completed', summary: '' })
              }
              return out
            },
          },
        ]
      }
      case 'task_started':
        return this.taskStarted(message)
      case 'task_notification':
        return this.taskNotification(message)
      case 'task_updated':
        return this.taskUpdated(message)
      case 'background_tasks_changed':
        return this.backgroundChanged(message)
      case 'session_title_changed':
        return this.sessionTitleChanged(message)
      case 'quick_reply':
        return [{ sessionId: parent, map: (ctx) => mapQuickReply(ctx, message) }]
      case 'task_progress':
      case 'commands_changed':
        return []
      default:
        return null
    }
  }

  uncheckedRetry(tools: string): Delivery {
    return this.notice(this.sessionId, 'warning', t('claude.refusal.uncheckedRetry', { tools }))
  }

  /**
   * A notice from Claude Code, which its history does not repeat: `after` has a replay keep it,
   * and keeps it out of the folded steps.
   */
  private notice(
    sessionId: string,
    severity: 'info' | 'warning',
    title: string,
    description?: string,
    added?: (id: string) => void,
  ): Delivery {
    return {
      sessionId,
      map: (ctx) => {
        const out = output()
        const id = ctx.nextId()
        addEntry(ctx, out, {
          kind: 'notice',
          id,
          severity,
          title,
          ...(description ? { description } : {}),
          after: agentEntryBefore(ctx.thread),
        })
        added?.(id)
        return out
      },
    }
  }

  /** Safeguards refused the request and another model answers it, from here on or just once. */
  private refusalFallback(message: ModelRefusalFallbackMessage): Delivery[] | null {
    const from = nonEmptyString(message.original_model)
    const to = nonEmptyString(message.fallback_model)
    if (!from || !to || message.direction === 'revert') return null
    const names = { from: claudeModelName(from), to: claudeModelName(to) }
    const title =
      message.scope === 'local'
        ? t('claude.refusal.switchedOnce', names)
        : t('claude.refusal.switched', names)
    const details = refusalDetails(refusalReasons(message), nonEmptyString(message.content))
    const uuids = message.retracted_message_uuids
    return [
      { sessionId: this.sessionId, map: (ctx) => this.replies.retract(ctx, uuids) },
      this.notice(this.sessionId, 'info', title, details),
    ]
  }

  private refusalNotice(
    refusal: { entryId: string | null; reasons: string[] },
    text: string | null,
  ): Delivery {
    return this.notice(
      this.sessionId,
      'warning',
      t('claude.refusal.declined'),
      refusalDetails(refusal.reasons, text),
      (id) => (refusal.entryId = id),
    )
  }

  /** Claude Code's own message for a refusal that ended the turn: what happened and what to do. */
  private refused(message: AssistantMessage): Delivery[] {
    const refusal = this.refusal
    this.refusal = null
    if (message.message.stop_reason !== 'refusal') return []
    const text = blocksOf(message.message.content)
      .flatMap((block) =>
        block.type === 'text' ? [String((block as { text?: unknown }).text)] : [],
      )
      .join('\n')
      .replace(/^API Error: /, '')
    // A Claude Code that sends no `model_refusal_no_fallback` has only this message.
    if (!refusal) return [this.refusalNotice({ entryId: null, reasons: refusalReasons({}) }, text)]
    return [
      {
        sessionId: this.sessionId,
        map: (ctx) => {
          const out = output()
          const id = refusal.entryId
          if (id === null || ctx.thread.byId[id]?.kind !== 'notice') return out
          const description = refusalDetails(refusal.reasons, text)
          out.patches.push({ op: 'entry.update', id, changes: { description } })
          return out
        },
      },
    ]
  }

  private trackHook(hookId: string, hook: ActiveHook): void {
    this.activeHooks.delete(hookId)
    this.activeHooks.set(hookId, hook)
    while (this.activeHooks.size > ACTIVE_HOOKS_LIMIT) {
      const oldest = this.activeHooks.keys().next().value
      if (oldest === undefined) break
      this.activeHooks.delete(oldest)
    }
  }

  private hookStarted(message: SystemMessage): Delivery[] {
    const hookId = hookString(message.hook_id)
    if (!hookId) return []
    const existing = this.activeHooks.get(hookId)
    this.trackHook(hookId, {
      hookName: hookString(message.hook_name) ?? existing?.hookName ?? null,
      hookEvent: hookString(message.hook_event) ?? existing?.hookEvent ?? null,
      command: hookString(message.command) ?? existing?.command ?? null,
      source: hookString(message.source) ?? existing?.source ?? null,
      stdout: existing?.stdout ?? '',
      stderr: existing?.stderr ?? '',
      output: existing?.output ?? '',
    })
    return []
  }

  private hookProgress(message: SystemMessage): Delivery[] {
    const hookId = hookString(message.hook_id)
    if (!hookId) return []
    const existing = this.activeHooks.get(hookId)
    this.trackHook(hookId, {
      hookName: hookString(message.hook_name) ?? existing?.hookName ?? null,
      hookEvent: hookString(message.hook_event) ?? existing?.hookEvent ?? null,
      command: hookString(message.command) ?? existing?.command ?? null,
      source: hookString(message.source) ?? existing?.source ?? null,
      stdout: appendHookStream(existing?.stdout ?? '', message.stdout),
      stderr: appendHookStream(existing?.stderr ?? '', message.stderr),
      output: appendHookStream(existing?.output ?? '', message.output),
    })
    return []
  }

  private hookResponse(message: SystemMessage): Delivery[] {
    const hookId = hookString(message.hook_id)
    const tracked = hookId ? this.activeHooks.get(hookId) : undefined
    if (hookId) this.activeHooks.delete(hookId)

    const outcome = hookString(message.outcome)
    const exitCode =
      typeof message.exit_code === 'number' && Number.isFinite(message.exit_code)
        ? message.exit_code
        : null
    const failed =
      outcome === 'error' || (outcome !== 'cancelled' && exitCode !== null && exitCode !== 0)
    if (!failed) return []

    const hookName = hookString(message.hook_name) ?? tracked?.hookName ?? null
    const hook = describeHook({
      hookEvent: hookString(message.hook_event) ?? tracked?.hookEvent,
      hookName,
      command: hookString(message.command) ?? tracked?.command,
    })
    const { hookEvent, command } = hook
    const source = hookString(message.source) ?? tracked?.source ?? null
    const stderr = hookString(message.stderr) ?? (tracked?.stderr.trim() ? tracked.stderr : null)
    const stdout = hookString(message.stdout) ?? (tracked?.stdout.trim() ? tracked.stdout : null)
    const outputText =
      hookString(message.output) ?? (tracked?.output.trim() ? tracked.output : null)
    const error = hookString(message.error)

    const targetSession = this.route(
      message as { agent_id?: string; parent_tool_use_id?: string | null },
    )
    const dedupeKey = JSON.stringify([
      targetSession,
      hookEvent ?? '',
      hookName ?? '',
      command ?? '',
      exitCode,
      stderr?.trim() ?? '',
      error?.trim() ?? '',
    ])

    return [
      {
        sessionId: targetSession,
        map: (ctx) => {
          const out = output()
          if (exitCode === 2 && EXIT_2_SHOWN.has(hookEvent ?? '')) {
            if (hookEvent !== 'PreToolUse') return out
            const inline = !hook.hookMatcher && hookName && hookName.replace(/:$/, '') !== hookEvent
            const part = hook.hookMatcher?.match(/^[\w-]+$/)?.[0] ?? ''
            const matches = ({ id, name }: ToolUseBlock) =>
              !this.subagents.has(id) &&
              (name.includes(part) || (part === 'Task' && name === 'Agent'))
            const calls = [...(this.pendingTools.get(ctx.scope)?.values() ?? [])].filter(matches)
            const visible = ({ type, name: n, id }: ToolUseBlock) =>
              type === 'tool_use' &&
              !PLAN_TOOLS.has(n) &&
              (isClaudeRowWhenFailed(n) || SUBAGENT_TOOLS.has(n) || findActiveToolEntryId(ctx, id))
            const hidden = [...PLAN_TOOLS, ...FILE_WRITES, ...HIDDEN].some((n) => n.includes(part))
            if (!inline && (calls.length ? calls.every(visible) : !hidden)) return out
          }
          const previous = this.failedHooks.get(dedupeKey)
          if (
            previous &&
            ctx.thread.byId[previous.entryId]?.kind === 'tool' &&
            sameTurnEntry(ctx.thread.order, ctx.thread.byId, previous.entryId)
          ) {
            previous.count += 1
            const title = formatHookFailureTitle({
              ...hook,
              repeatCount: previous.count,
            })
            const markdown = formatHookFailureMarkdown({
              ...hook,
              hookName,
              source,
              exitCode,
              stderr,
              stdout,
              output: outputText,
              error,
              outcome,
              repeatCount: previous.count,
            })
            out.patches.push({
              op: 'entry.update',
              id: previous.entryId,
              changes: {
                title,
                ...(markdown ? { content: [{ type: 'markdown', markdown }] } : {}),
              },
            })
            return out
          }

          const id = ctx.nextId()
          const title = formatHookFailureTitle(hook)
          const markdown = formatHookFailureMarkdown({
            ...hook,
            hookName,
            source,
            exitCode,
            stderr,
            stdout,
            output: outputText,
            error,
            outcome,
          })
          const entry: ToolEntry = {
            kind: 'tool',
            id,
            title,
            toolKind: 'other',
            status: 'failed',
            content: markdown ? [{ type: 'markdown', markdown }] : [],
            locations: [],
            permission: null,
            permissionResult: null,
            ...(command ? { rawInput: toLf(command) } : {}),
          }
          this.failedHooks.delete(dedupeKey)
          this.failedHooks.set(dedupeKey, { entryId: id, count: 1 })
          while (this.failedHooks.size > FAILED_HOOKS_LIMIT) {
            const oldest = this.failedHooks.keys().next().value
            if (oldest === undefined) break
            this.failedHooks.delete(oldest)
          }
          addEntry(ctx, out, entry)
          return out
        },
      },
    ]
  }

  /** Syncs a title update pushed by Claude Code (hooks, `/rename`, or CLI auto-titling). */
  private sessionTitleChanged(message: SystemMessage): Delivery[] {
    const raw =
      typeof message.title === 'string'
        ? message.title
        : typeof message.session_title === 'string'
          ? message.session_title
          : null
    if (raw === null) return []
    const title = titleWithoutAhead(raw).replace(/\s+/g, ' ').trim()
    if (title === '') return []
    return [
      {
        sessionId: this.sessionId,
        map: (ctx) => {
          const firstMessage = firstUserMessage(ctx.thread)
          if (
            repeatsFirstMessage(title, firstMessage) ||
            isPreambleSummaryTitle(title, firstMessage)
          ) {
            return output()
          }
          if (ctx.thread.session.title === title) return output()
          return {
            patches: [{ op: 'session.update', changes: { title, updatedAt: ctx.now } }],
            effects: [
              {
                kind: 'title',
                title,
                ...(renamedByMessage(title, ctx.thread) ? { byUser: true as const } : {}),
              },
            ],
          }
        },
      },
    ]
  }

  private taskStarted(message: SystemMessage): Delivery[] {
    const taskId = typeof message.task_id === 'string' ? message.task_id : null
    if (!taskId) return []
    const counts = message.ambient !== true && message.skip_transcript !== true
    const subagent =
      message.task_type === 'local_agent' || typeof message.subagent_type === 'string'
    // 原生子代理仅在明确 is_backgrounded === true 时计入后台；非子代理（shell / Monitor / workflow 等）
    // 除明确在前台阻塞（is_backgrounded === false）外均计入 working，确保结束通知能正确回落 backgroundRunning。
    const trackedBackground =
      counts && (subagent ? message.is_backgrounded === true : message.is_backgrounded !== false)
    const work = trackedBackground ? this.workStarted(taskId) : []
    if (!subagent) {
      const started: Delivery[] =
        counts && message.is_backgrounded !== false
          ? [
              {
                sessionId: this.sessionId,
                map: () => ({ patches: [], effects: [{ kind: 'background' }] }),
              },
            ]
          : []
      return [...started, ...this.backgroundStarted(message, taskId), ...work]
    }
    const toolUseId = typeof message.tool_use_id === 'string' ? message.tool_use_id : null
    if (toolUseId) this.subagents.set(toolUseId, taskId)
    const parentTask = typeof message.parent_task_id === 'string' ? message.parent_task_id : null
    const parent = parentTask ?? this.sessionId
    this.running.set(taskId, parent)
    const description = typeof message.description === 'string' ? message.description : null
    const kind = typeof message.subagent_type === 'string' ? message.subagent_type : null
    const prompt = typeof message.prompt === 'string' ? message.prompt : null
    const deliveries: Delivery[] = [
      {
        sessionId: parent,
        map: () => ({
          patches: [],
          effects: [
            {
              kind: 'subagent',
              sessionId: taskId,
              title: description,
              description: kind,
              canCancel: true,
              state: { kind: 'running' },
            },
          ],
        }),
      },
    ]
    if (prompt) {
      const root = this.sessionId
      deliveries.push({
        sessionId: taskId,
        map: (ctx) => {
          const out = output()
          const id = sessionMessageEntryId(ctx, toolUseId ?? taskId)
          if (ctx.thread.byId[id]) return out
          addEntry(ctx, out, {
            kind: 'session_message',
            id,
            senderId: ctx.sessionIdFor(parent) ?? ctx.sessionIdFor(root),
            content: [{ type: 'text', text: toLf(prompt) }],
          })
          return out
        },
      })
    }
    return [...deliveries, ...work]
  }

  /** A task Claude Code started in the background, or moved there: work that still runs. */
  private workStarted(taskId: string): Delivery[] {
    this.working.add(taskId)
    return this.workChanged()
  }

  private taskNotification(message: SystemMessage): Delivery[] {
    const taskId = typeof message.task_id === 'string' ? message.task_id : null
    if (!taskId) return []
    const summary = typeof message.summary === 'string' ? message.summary : ''
    const usage = inputOf(message.usage)
    const board = this.backgroundEnded(
      taskId,
      message.status === 'completed' || message.status === 'stopped' ? message.status : 'failed',
      summary,
      typeof usage.duration_ms === 'number' ? usage.duration_ms : null,
    )
    const work = this.workEnded(taskId)
    switch (message.status) {
      case 'completed':
        return [...this.end(taskId, 'end_turn'), ...board, ...work]
      case 'stopped':
        return [...this.end(taskId, 'cancelled'), ...board, ...work]
      default:
        return [...this.end(taskId, 'error', summary), ...board, ...work]
    }
  }

  /** A task's terminal state, which Claude Code sends even when it sends no notification. */
  private taskUpdated(message: SystemMessage): Delivery[] {
    const taskId = typeof message.task_id === 'string' ? message.task_id : null
    const patch = inputOf(message.patch)
    if (!taskId) return []
    const endTime = typeof patch.end_time === 'number' ? patch.end_time : null
    const backgrounded =
      patch.is_backgrounded === true
        ? [...this.backgroundMoved(taskId), ...this.workStarted(taskId)]
        : []
    switch (patch.status) {
      case 'completed':
        return [
          ...backgrounded,
          ...this.end(taskId, 'end_turn'),
          ...this.backgroundEnded(taskId, 'completed', '', null, endTime),
          ...this.workEnded(taskId),
        ]
      case 'killed':
        return [
          ...backgrounded,
          ...this.end(taskId, 'cancelled'),
          ...this.backgroundEnded(taskId, 'stopped', '', null, endTime),
          ...this.workEnded(taskId),
        ]
      case 'failed': {
        const error = typeof patch.error === 'string' ? patch.error : ''
        return [
          ...backgrounded,
          ...this.end(taskId, 'error', error),
          ...this.backgroundEnded(taskId, 'failed', error, null, endTime),
          ...this.workEnded(taskId),
        ]
      }
      default:
        return backgrounded
    }
  }

  /** Claude Code 启动的后台命令或 Monitor：仅在非前台阻塞时展示到后台任务列表。 */
  private backgroundStarted(message: SystemMessage, taskId: string): Delivery[] {
    const tool =
      typeof message.tool_use_id === 'string' ? this.tools.get(message.tool_use_id) : null
    const kind = backgroundKind(message.task_type, tool?.name, message.kind)
    if (kind === null || message.ambient === true || message.skip_transcript === true) return []
    const title = taskTitle(
      message.description,
      inputOf(tool?.input).command,
      message.workflow_name,
    )
    const command = this.taskCommand(kind, message.tool_use_id)
    const known = this.background.get(taskId)
    if (known?.status === 'running') {
      // 若 background_tasks_changed 先于 task_started 到达且未带 tool_use_id，需在此补齐 monitor 类型、标题与命令。
      const next = {
        ...known,
        ...(kind === 'monitor' && known.kind !== 'monitor' ? { kind, outputReadable: true } : {}),
        ...(title !== '' ? { title } : {}),
        ...(command !== undefined ? { command } : {}),
      }
      if (
        next.kind === known.kind &&
        next.title === known.title &&
        next.command === known.command
      ) {
        return []
      }
      this.background.set(taskId, next)
      return this.backgroundDelivery()
    }
    const view: BackgroundTaskView = {
      id: taskId,
      kind,
      title,
      ...(command !== undefined ? { command } : {}),
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      summary: null,
      stopCapability: 'native',
      outputReadable: readsOutput(kind),
    }
    if (message.is_backgrounded === false) {
      this.foreground.set(taskId, view)
      return []
    }
    this.inferredEnded.delete(taskId)
    this.background.delete(taskId)
    this.background.set(taskId, view)
    return this.backgroundDelivery()
  }

  /** 提取 shell 或命令型 Monitor 任务对应的命令行文本。 */
  private taskCommand(kind: BackgroundTaskView['kind'], toolUseId: unknown): string | undefined {
    if ((kind !== 'shell' && kind !== 'monitor') || typeof toolUseId !== 'string') return undefined
    const command = inputOf(this.tools.get(toolUseId)?.input).command
    return typeof command === 'string' && command !== ''
      ? clip(command, TASK_COMMAND_LIMIT)
      : undefined
  }

  /** A command that blocked its tool call has moved to the background: it joins the list. */
  private backgroundMoved(taskId: string): Delivery[] {
    const view = this.foreground.get(taskId)
    if (!view) return []
    this.foreground.delete(taskId)
    this.inferredEnded.delete(taskId)
    this.background.set(taskId, view)
    return this.backgroundDelivery()
  }

  /**
   * Claude Code's whole set of live background tasks, which replaces what the list believes: a
   * task it has not seen starts as running, and a running one missing from the set has ended.
   */
  private backgroundChanged(message: SystemMessage): Delivery[] {
    if (!Array.isArray(message.tasks)) return []
    const live = new Set<string>()
    let changed = false
    this.listed = true
    this.working.clear()
    for (const item of message.tasks) {
      const entry = inputOf(item)
      const id = typeof entry.task_id === 'string' ? entry.task_id : null
      if (id === null) continue
      live.add(id)
      if (entry.ambient !== true) this.working.add(id)
      if (entry.ambient === true) {
        this.inferredEnded.delete(id)
        changed = this.background.delete(id) || changed
        this.foreground.delete(id)
        continue
      }
      const tool = typeof entry.tool_use_id === 'string' ? this.tools.get(entry.tool_use_id) : null
      const kind =
        typeof entry.subagent_type === 'string'
          ? null
          : backgroundKind(entry.task_type, tool?.name, entry.kind)
      if (kind === null) continue
      const existing = this.background.get(id)
      if (existing) {
        if (existing.status === 'running' && kind === 'monitor' && existing.kind !== 'monitor') {
          this.background.set(id, { ...existing, kind, outputReadable: true })
          changed = true
        }
        continue
      }
      const held = this.foreground.get(id)
      this.foreground.delete(id)
      this.inferredEnded.delete(id)
      const command = this.taskCommand(kind, entry.tool_use_id)
      this.background.set(
        id,
        held ?? {
          id,
          kind,
          title: taskTitle(entry.description),
          ...(command !== undefined ? { command } : {}),
          status: 'running',
          startedAt: Date.now(),
          endedAt: null,
          summary: null,
          stopCapability: 'native',
          outputReadable: readsOutput(kind),
        },
      )
      changed = true
    }
    const now = Date.now()
    for (const [id, task] of this.background) {
      if (task.status !== 'running' || live.has(id)) continue
      this.background.set(id, { ...task, status: 'completed', endedAt: now })
      this.inferredEnded.add(id)
      changed = true
    }
    return [...(changed ? this.backgroundDelivery() : []), ...this.workChanged()]
  }

  /**
   * Tells the session whether background work still runs, when that changed. Claude Code's full
   * list decides once it sent one; before that, as from a Claude Code that sends none, the starts
   * and ends of backgrounded tasks do.
   */
  private workChanged(again = false): Delivery[] {
    const now = { running: this.working.size > 0, listed: this.listed }
    if (!again) {
      if (this.told?.running === now.running && this.told.listed === now.listed) return []
      if (this.told === null && !now.running && !now.listed) return []
    }
    this.told = now
    const effect: MapperEffect = { kind: 'backgroundRunning', ...now }
    return [
      {
        sessionId: this.sessionId,
        backgroundRunning: now,
        map: () => ({ patches: [], effects: [effect] }),
      },
    ]
  }

  /**
   * The work still running as a turn ends, said again even when unchanged: a command the turn put
   * in the background may never have started, as when its permission was denied. Not from a
   * Claude Code that has reported no task at all, which may be one that never reports them.
   */
  workSettled(): Delivery[] {
    if (!this.listed && this.told === null) return []
    return this.workChanged(true)
  }

  /** A task that ended leaves the work still running. */
  private workEnded(taskId: string): Delivery[] {
    return this.working.delete(taskId) ? this.workChanged() : []
  }

  /**
   * A listed task ended; an explicit report corrects a status inferred from list removal, while a
   * task already ended explicitly only learns its summary from a later report.
   */
  private backgroundEnded(
    taskId: string,
    status: 'completed' | 'failed' | 'stopped',
    summary: string,
    duration: number | null,
    endTime: number | null = null,
  ): Delivery[] {
    if (this.foreground.delete(taskId)) return []
    const task = this.background.get(taskId)
    if (!task) return []
    const how = summary.trim() === '' ? null : clip(summary.trim(), TASK_SUMMARY_LIMIT)
    const inferred = this.inferredEnded.delete(taskId)
    if (task.status !== 'running' && !inferred) {
      if (task.summary !== null || how === null) return []
      this.background.set(taskId, { ...task, summary: how })
      return this.backgroundDelivery()
    }
    const endedAt = endTime ?? (inferred ? task.endedAt : null) ?? Date.now()
    const next: BackgroundTaskView = {
      ...task,
      status,
      endedAt,
      startedAt: duration === null ? task.startedAt : Math.min(task.startedAt, endedAt - duration),
      summary: how ?? task.summary,
    }
    if (
      inferred &&
      next.status === task.status &&
      next.endedAt === task.endedAt &&
      next.startedAt === task.startedAt &&
      next.summary === task.summary
    ) {
      return []
    }
    this.background.set(taskId, next)
    return this.backgroundDelivery()
  }

  /** The list as the host shows it: every running task and the latest ones that ended. */
  backgroundDelivery(): Delivery[] {
    // Tasks that ended in the same millisecond drop the one that started first.
    const ended = [...this.background.values()]
      .map((task, index) => ({ task, index }))
      .filter(({ task }) => task.status !== 'running')
      .sort((a, b) => (b.task.endedAt ?? 0) - (a.task.endedAt ?? 0) || b.index - a.index)
    for (const { task } of ended.slice(ENDED_TASKS_KEPT)) {
      this.background.delete(task.id)
      this.inferredEnded.delete(task.id)
    }
    const tasks = this.scheduled.mergeTasks(this.background)
    return [
      {
        sessionId: this.sessionId,
        map: () => ({ patches: [], effects: [{ kind: 'tasks', tasks }] }),
      },
    ]
  }

  /** The query that ran the tasks ended, and its Claude Code process with them. */
  endBackground(): Delivery[] {
    this.foreground.clear()
    this.working.clear()
    this.unreported.clear()
    this.inferredEnded.clear()
    this.listed = false
    const wasRunning = this.told?.running === true
    this.told = null
    const work: Delivery[] = wasRunning
      ? [
          {
            sessionId: this.sessionId,
            backgroundRunning: { running: false, listed: false },
            map: () => ({
              patches: [],
              effects: [{ kind: 'backgroundRunning', running: false, listed: false }],
            }),
          },
        ]
      : []
    const hadScheduled = this.scheduled.clear()
    if (this.background.size === 0 && !hadScheduled) return work
    this.background.clear()
    return [...this.backgroundDelivery(), ...work]
  }

  /** Ends a running subagent, once: its first terminal message says how. */
  private end(
    taskId: string,
    stopReason: 'end_turn' | 'cancelled' | 'error',
    why = '',
  ): Delivery[] {
    const parent = this.running.get(taskId)
    if (parent === undefined) return []
    this.running.delete(taskId)
    const failed = stopReason === 'error'
    return this.subagentState(parent, taskId, {
      kind: 'idle',
      stopReason,
      error: failed ? { message: why || t('session.subagent.failed') } : null,
      tokens: null,
    })
  }

  private subagentState(parent: string, taskId: string, state: SubagentState): Delivery[] {
    const effect: MapperEffect = { kind: 'subagent', sessionId: taskId, state }
    return [{ sessionId: parent, map: () => ({ patches: [], effects: [effect] }) }]
  }

  /** A running subagent's state while a permission it asked for is open, or after. */
  waiting(taskId: string, waits: boolean): Delivery[] {
    const parent = this.running.get(taskId)
    if (parent === undefined) return []
    return this.subagentState(parent, taskId, { kind: waits ? 'requires_action' : 'running' })
  }

  /** 只要仍有运行中的原生子代理或任意后台任务（含 shell / Monitor / workflow 等），即可能延后 idle。 */
  holdsIdleBack(): boolean {
    if (this.running.size > 0 || this.working.size > 0) return true
    for (const task of this.background.values()) {
      if (task.status === 'running') return true
    }
    return false
  }

  /** Ends the subagents still running when the query that ran them ends. */
  endAll(stopReason: 'cancelled' | 'error'): Delivery[] {
    return [...this.running.keys()].flatMap((taskId) => this.end(taskId, stopReason))
  }

  /**
   * A session's history as deliveries to it, each built against the thread as the ones before it
   * left it. A subagent's history is its own: `prompter` names the parent of one replayed here,
   * whose prompt its first message is; `replayed` lists those a parent's history started.
   */
  replay(
    messages: readonly StoredMessage[],
    prompter: { parentId: string; messageId: string } | null = null,
  ): Delivery[] {
    return [...this.replayBatches(messages, prompter)].flat()
  }

  /** What `replay` gives, message by message. */
  *replayBatches(
    messages: readonly StoredMessage[],
    prompter: { parentId: string; messageId: string } | null = null,
  ): Generator<Delivery[]> {
    this.prompter = prompter
    for (const message of messages) {
      if (message.parent_tool_use_id && !prompter) continue
      const deliveries: Delivery[] = []
      const common = {
        parent_tool_use_id: null,
        uuid: message.uuid,
        session_id: message.session_id,
      }
      if (message.type === 'assistant') {
        const inner = message.message as AssistantMessage['message']
        deliveries.push(...this.assistant({ type: 'assistant', message: inner, ...common }, true))
      } else if (message.type === 'user') {
        const inner = message.message as UserMessage['message']
        deliveries.push(...this.user({ type: 'user', message: inner, ...common }, true))
      }
      yield deliveries.filter((delivery) => delivery.sessionId === this.sessionId)
    }
  }
}

/** What a task is called: its description, else the command or workflow it runs. */
function taskTitle(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const line = candidate.split('\n').find((text) => text.trim() !== '')
    if (line) return clip(line.trim(), TASK_TITLE_LIMIT)
  }
  return ''
}

function inputOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function resultText(block: ToolResultBlock): string {
  if (typeof block.content === 'string') return block.content
  if (!Array.isArray(block.content)) return ''
  return block.content
    .flatMap((item) => (item.type === 'text' ? [(item as { text: string }).text] : []))
    .join('\n')
}

function setPlan(ctx: MapperContext, out: MapperOutput, items: PlanItem[]): void {
  const current = ctx.scope.planId ? ctx.thread.byId[ctx.scope.planId] : undefined
  if (current?.kind === 'plan') {
    out.patches.push({ op: 'entry.update', id: current.id, changes: { items } })
    return
  }
  const id = ctx.nextId()
  ctx.scope.planId = id
  addEntry(ctx, out, { kind: 'plan', id, items })
}

function modeChange(ctx: MapperContext, mode: string): MapperOutput {
  const out = output()
  const config = ctx.thread.session.config
  const option = config.find((item) => item.id === MODE_OPTION_ID)
  if (!option || option.value === mode || !option.choices?.some((c) => c.value === mode)) {
    return out
  }
  out.patches.push({
    op: 'session.update',
    changes: {
      config: config.map((item) => (item === option ? { ...item, value: mode } : item)),
    },
  })
  return out
}

/** The option id of the permission mode, as the ACP adapter named it. */
export const MODE_OPTION_ID = 'mode'

/** Claude Code's tools that write a file. */
const FILE_WRITES: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit'])

/** Whether the session is in Plan mode, where Claude Code writes only its plan. */
function planning(ctx: MapperContext): boolean {
  return ctx.thread.session.config.some(
    (item) => item.id === MODE_OPTION_ID && item.value === 'plan',
  )
}

/** Names the model a subagent's request ran on, on the subagent's own session. */
function subagentModel(ctx: MapperContext, model: string): MapperOutput {
  const out = output()
  const info = ctx.thread.session.subagent
  if (info && info.model !== model) {
    out.patches.push({ op: 'session.update', changes: { subagent: { ...info, model } } })
  }
  return out
}
