// OpenCode through its own server: Kettu starts one `opencode serve` for the agent, sends what
// the user does as HTTP requests, and reads every session's output from one event stream. The
// stream carries live events only, so after it drops Kettu reads each open session's messages and
// waiting requests again before it goes on listening.

import { stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { carriedEffort } from '@shared/effort'
import type { Platform } from '@shared/platform'
import { mentionedSkills } from '@shared/slash'
import type {
  ConfigOption,
  FormField,
  PendingElicitation,
  PendingQuestion,
  PermissionOption,
  SlashCommand,
  StopReason,
  TokenTotals,
} from '@shared/thread'
import {
  AgentRequestError,
  optionAnswer,
  RewindPointMissingError,
  type AgentConnection,
  type AgentInit,
  type CollectedTurn,
  type CollectOptions,
  type ConnectionHooks,
  type ForkPoint,
  type LatestTurnReply,
  type ListedSession,
  type McpServer,
  type ModelTokens,
  type OpenedSession,
  type PermissionAnswer,
  type PromptBlock,
  type PromptResult,
  type RewindPoint,
  type RewoundSession,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
} from '../connection'
import type { HostedContext } from '../driver'
import { guideBlock } from '../guide/guide'
import { t } from '../i18n'
import type { OpenCodeSessions } from '../model-requests/opencode'
import { pathKey } from '../paths'
import { paced, ReplayGate } from '../replay-pace'
import {
  addTokenTotals,
  toolEntryId,
  type MapperContext,
  type MapperOutput,
} from '../session-updates'
import { assistantMessageId, partMessageKey, SessionMapper, tokenTotals } from './mapper'
import {
  CONFIG,
  DEFAULT_EFFORT,
  configOptions,
  findModel,
  modelValue,
  modes,
  type Chosen,
  type Offer,
} from './options'
import {
  sessionOf,
  type AgentInfo,
  type CommandInfo,
  type EventData,
  reportsBackground,
  type EventType,
  type FormAnswer,
  type FormFieldInfo,
  type FormInfo,
  type MessageInfo,
  type ModelInfo,
  type ModelRef,
  type PermissionRequestInfo,
  type ServerEvent,
  type SessionInfo,
  type SkillInfo,
  type StructuredError,
} from './protocol'
import { unsafeSavedPattern } from './saved-patterns'
import {
  ServerError,
  locationQuery,
  startServer,
  type RunningServer,
  type ServerApi,
  type StartServer,
} from './server'

const PENDING_EVENTS = 2_000
/** Sessions Kettu closed: their late events are dropped, not kept for a later register. */
const CLOSED_SESSIONS = 256
/** How long a folder's models, agents and commands are taken as read. */
const OFFER_TTL_MS = 60_000
/** A folder the server has just opened activates its plugins a moment later: how often it is asked. */
const OFFER_RETRIES = 60
const OFFER_RETRY_MS = 100
/** Extra polls to wait for models to settle once built-in agents are already listed. */
const MODEL_SETTLE_RETRIES = 10
/** How far the clock that stamps OpenCode's messages may be from the one that times the stream. */
const CLOCK_SLACK_MS = 2_000
/** How long a folder's changes settle before its sessions get their options again. */
const REFRESH_MS = 300
/** 子代理结束到父会话收到 `<subagent>` 入队之间的兜底保活窗口，防止挂起的 0ms 空闲释放提前拆连。 */
const SUBAGENT_HANDOFF_MS = 2_000
/**
 * A folder the server is still opening answers 503 once its plugins took over 5 s to load, as on
 * a busy computer: how often such a request is sent again, and how long apart.
 */
const LOADING_RETRIES = 8
const LOADING_RETRY_MS = 500
/** How long a prompt waits for a dropped event stream to come back. */
const STREAM_WAIT_MS = 30_000
/** Bounded wait on abrupt server exit to drain buffered SSE chunks before aborting the stream. */
const EXIT_DRAIN_MS = 100
const RECONNECT_MS = [250, 1_000, 2_000, 5_000]
const MESSAGE_PAGE = 100
/** A linked file larger than this goes as its path, for the agent to read as much as it needs. */
const ATTACH_BYTES = 5 * 1024 * 1024
/** JSON-RPC's code for a resource that is not there, which the host reads as a session gone. */
const NOT_FOUND = -32002
/** The key of the instruction entry that holds Kettu's guide and memory. */
const INSTRUCTIONS_KEY = 'kettu'
const COMPACT = 'compact'
const SESSION_ID = /^ses_[A-Za-z0-9]+$/
const MESSAGE_ID = /^msg_[A-Za-z0-9_]+$/
const CURSOR = /^[A-Za-z0-9_-]{1,1024}$/
const COMMAND = /^\/([A-Za-z][\w-]*)(?:[ \t]+([\s\S]*))?$/
const OPTION = { allow: 'allow-once', always: 'allow-always', reject: 'reject', other: 'other' }
/** An option id answering a question's choice, as a client without the card's questions sends. */
const ANSWER = /^answer:(\d+)$/

interface Turn {
  resolve(result: PromptResult): void
  reject(error: Error): void
  tokens: TokenTotals | null
  models: Map<string, TokenTotals>
  /** Started by OpenCode between Kettu's turns, as when a subagent's result came back. */
  own: boolean
  /** How the turn's last request ended, where that names why the turn stopped. */
  finish: string | null
  /** Whether the last completed step finished with `stop` rather than a tool call. */
  answered?: boolean
  since: number
}

interface PendingPrompt {
  cancelled: boolean
  cancel(): void
  reject(error: Error): void
}

interface Session {
  id: string
  cwd: string
  mapper: SessionMapper
  /** The session a subagent runs under; null for one Kettu opened. */
  parentId: string | null
  chosen: Chosen
  turn: Turn | null
  /** Prompt awaiting `streaming()`, so `cancel()` aborts dispatch before `session.turn` exists. */
  pendingPrompt: PendingPrompt | null
  /** OpenCode's agent loop runs for it. */
  running: boolean
  /** A Stop that came before the loop started, made once it does. */
  stopping: boolean
  /** A prompt is on its way to OpenCode, which has not answered for it yet. */
  sending: boolean
  /** Aborts an in-flight `send()` when `forget()` or `close()` settles the session early. */
  abortSend: ((error: Error) => void) | null
  /** Opened for Kettu itself: no thread shows it. */
  hidden: boolean
  /** Never made on the server: it only lists a folder's options. */
  listed: boolean
  /** The cards that wait for the user, by OpenCode's id of the request. */
  requests: Map<string, AbortController>
  /** The replies of a turn Kettu collects instead of showing. */
  collected: string[] | null
  /** Activity callback for an in-flight `collect` turn. */
  collectActivity: (() => void) | null
  /** The model of the request that runs, which its tokens are counted for. */
  stepModel: string | null
  /** A subagent's tokens since its loop started. */
  spent: TokenTotals | null
  /** Guide and memory that could not go into its instructions, sent ahead of its next prompt. */
  ahead: string | null
  /** The assistant messages whose tokens are counted. */
  counted: Set<string>
  /** SSE 生命周期事件代际，用于防止 resync 异步返回时用旧快照覆盖已到达的实时事件。 */
  eventEpoch: number
  /** 运行中收到的尚未收到 `session.inbox.delivered` 的入队项 ID。 */
  midTurnInbox: Set<string>
  /** The inbox items not yet delivered that report the end of background work. */
  reports: Set<string>
  /** 已结束但尚未在父会话观测到对应 `<subagent>` 入队的子代理 ID。 */
  awaitingSubagents: Set<string>
  /** 先于子代理结束事件到达父会话的 `<subagent>` 入队子代理 ID（容忍乱序）。 */
  reportedSubagents: Set<string>
  /** 是否正通过 `backgroundRunning` 保护子代理回流交接窗口，避免 0ms 空闲释放竞态。 */
  handoff: boolean
  /** 交接窗口兜底超时定时器，超时后查询 `/inbox` 与 `/active` 决定补唤醒或释放。 */
  handoffTimer: ReturnType<typeof setTimeout> | null
}

type Deferred = (ctx: MapperContext) => MapperOutput | null

/**
 * What became of a prompt: a turn of OpenCode's that ends it, or none, with the words a command
 * answered in instead when it did.
 */
interface Sent {
  turn: boolean
  answer: string | null
  /** The id OpenCode gave the user message the prompt became, when it went as one. */
  ref?: string
  /** True when `cancel()` aborted the prompt before it was sent to OpenCode. */
  cancelled?: boolean
}

const TURN: Sent = { turn: true, answer: null }
const CANCELLED: Sent = { turn: false, answer: null, cancelled: true }

interface PromptFile {
  uri: string
  name?: string
  source?: { type: 'inline' }
}

/** A failed turn as Kettu's error, with OpenCode's own words. */
export function turnError(error: StructuredError | undefined): Error {
  return new AgentRequestError(
    'agent_error',
    error?.message || t('opencode.turnFailed'),
    null,
    error
      ? { type: error.type, ...(error.status !== undefined ? { status: error.status } : {}) }
      : {},
  )
}

function fileName(uri: string): string {
  try {
    return decodeURIComponent(new URL(uri).pathname.split('/').filter(Boolean).pop() ?? uri)
  } catch {
    return uri
  }
}

function dataUrl(mimeType: string, base64: string): string {
  return `data:${mimeType};base64,${base64}`
}

/**
 * Kettu's prompt as the text and files OpenCode takes: images and embedded text inline, and a
 * linked file or folder by its address, which OpenCode reads itself. What it cannot attach, a
 * web address or a file too large to embed, is named in the text.
 */
export async function promptInput(
  blocks: readonly PromptBlock[],
  size: (file: string) => Promise<number | null> = fileSize,
): Promise<{ text: string; files: PromptFile[] }> {
  let text = ''
  const files: PromptFile[] = []
  const named: string[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        text += block.text
        break
      case 'image':
        files.push({
          uri: dataUrl(block.mimeType, block.data),
          name: block.uri ? fileName(block.uri) : `image.${block.mimeType.split('/')[1] ?? 'png'}`,
          source: { type: 'inline' },
        })
        break
      case 'audio':
        files.push({
          uri: dataUrl(block.mimeType, block.data),
          name: block.uri ? fileName(block.uri) : 'audio',
          source: { type: 'inline' },
        })
        break
      case 'resource':
        files.push({
          uri: dataUrl(
            block.resource.mimeType || 'text/plain',
            'text' in block.resource
              ? Buffer.from(block.resource.text, 'utf8').toString('base64')
              : block.resource.blob,
          ),
          name: fileName(block.resource.uri),
          source: { type: 'inline' },
        })
        break
      case 'resource_link': {
        const file = block.uri.startsWith('file:') ? localPath(block.uri) : null
        const bytes = file ? await size(file) : null
        if (file && bytes !== null && bytes <= ATTACH_BYTES) {
          files.push({ uri: block.uri, name: block.name })
        } else {
          named.push(file ?? block.uri)
        }
        break
      }
    }
  }
  return { text: withNamed(text, named), files }
}

function withNamed(text: string, named: readonly string[]): string {
  if (named.length === 0) return text
  const list = named.map((item) => `@${item}`).join('\n')
  return text === '' ? list : `${text}\n\n${list}`
}

function localPath(uri: string): string | null {
  try {
    return fileURLToPath(uri)
  } catch {
    return null
  }
}

/** The bytes of a file, 0 for a folder, null for what is not there. */
async function fileSize(file: string): Promise<number | null> {
  try {
    const info = await stat(file)
    return info.isDirectory() ? 0 : info.size
  } catch {
    return null
  }
}

/** A prompt that is only a slash command, as its name and what follows it. */
export function parseCommand(text: string): { name: string; text: string } | null {
  const match = COMMAND.exec(text.trim())
  return match ? { name: match[1]!, text: match[2]?.trim() ?? '' } : null
}

/**
 * The OpenCode skill ids referenced as `/id` tokens in `text`, in order of first appearance.
 * Names already claimed by `/api/command` or Kettu's `compact` stay commands, not skills.
 */
export function mentionedSkillIds(
  text: string,
  skills: readonly SkillInfo[],
  commands: readonly CommandInfo[] = [],
): string[] {
  if (skills.length === 0 || !text.includes('/')) return []
  const claimed = new Set<string>([COMPACT, ...commands.map((command) => command.name)])
  const available = skills.map((skill) => skill.id).filter((id) => !claimed.has(id))
  if (available.length === 0) return []
  return mentionedSkills(text, available)
}

/** An MCP server as OpenCode's configuration names it; null for a transport it does not take. */
export function mcpConfig(server: McpServer): Record<string, unknown> | null {
  switch (server.type) {
    case 'http':
      return {
        type: 'remote',
        url: server.url,
        headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
        oauth: false,
      }
    case 'stdio':
      return {
        type: 'local',
        command: [server.command, ...server.args],
        environment: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
      }
    default:
      return null
  }
}

/** The servers' paragraphs, Kettu's memory and the role, as a session's instructions take them. */
function instructionsFor(options: SessionOptions): string | null {
  const parts = [
    ...(options.mcpServers ?? []).flatMap((server) =>
      server.type === 'stdio' ? [] : (server.prompt ?? []),
    ),
    ...(options.memory ? [options.memory.text] : []),
    ...(options.role ? [options.role] : []),
    ...(options.workspace ? [options.workspace] : []),
    ...(options.botContext ? [options.botContext] : []),
  ]
  return parts.length > 0 ? parts.join('\n\n') : null
}

/** A form OpenCode's question tool made, as the questions of one card; null for any other form. */
export function formQuestions(form: FormInfo): PendingQuestion[] | null {
  if (form.metadata?.kind !== 'question' || form.fields.length === 0) return null
  const questions: PendingQuestion[] = []
  for (const field of form.fields) {
    if (field.type !== 'string' && field.type !== 'multiselect') return null
    questions.push({
      header: field.title ?? '',
      question: field.description ?? field.title ?? '',
      multiSelect: field.type === 'multiselect',
      options: (field.options ?? []).map((option) => ({
        label: option.label,
        ...(option.description ? { description: option.description } : {}),
      })),
      allowsText: field.custom === true || (field.options ?? []).length === 0,
      secret: false,
    })
  }
  return questions
}

/** The question card's answers as the form's: each answered field by its key. */
export function questionAnswer(form: FormInfo, answer: PermissionAnswer): FormAnswer | null {
  if (answer === 'cancelled' || 'values' in answer || 'unsupported' in answer) return null
  const result: FormAnswer = {}
  if ('optionId' in answer) {
    const first = form.fields[0]
    const chosen = ANSWER.exec(answer.optionId)
    const options = first && 'options' in first ? (first.options ?? []) : []
    const value = chosen ? options[Number(chosen[1])]?.value : undefined
    if (!first || value === undefined) return null
    result[first.key] = first.type === 'multiselect' ? [value] : value
    return result
  }
  for (const given of answer.answers) {
    const field = form.fields[given.question]
    if (!field || (field.type !== 'string' && field.type !== 'multiselect')) continue
    const options = field.options ?? []
    const values = given.choices.flatMap((choice) => options[choice]?.value ?? [])
    const text = given.text?.trim() ?? ''
    if (field.type === 'multiselect') {
      const all = text ? [...values, text] : values
      if (all.length > 0) result[field.key] = all
    } else {
      const value = text || values[0]
      if (value !== undefined) result[field.key] = value
    }
  }
  return Object.keys(result).length > 0 ? result : null
}

function formField(field: FormFieldInfo): FormField | null {
  const base = {
    key: field.key,
    title: field.title ?? field.key,
    ...(field.description ? { description: field.description } : {}),
    required: field.required === true,
  }
  switch (field.type) {
    case 'string': {
      const options = field.options ?? []
      if (options.length > 0 && field.custom !== true) {
        return {
          ...base,
          type: 'choice',
          choices: options.map(({ value, label }) => ({ value, label })),
          ...(field.default !== undefined ? { default: field.default } : {}),
        }
      }
      return {
        ...base,
        type: 'text',
        ...(field.format ? { format: field.format } : {}),
        ...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
        ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
        ...(field.default !== undefined ? { default: field.default } : {}),
      }
    }
    case 'number':
    case 'integer':
      return {
        ...base,
        type: 'number',
        integer: field.type === 'integer',
        ...(typeof field.minimum === 'number' ? { minimum: field.minimum } : {}),
        ...(typeof field.maximum === 'number' ? { maximum: field.maximum } : {}),
        ...(typeof field.default === 'number' ? { default: field.default } : {}),
      }
    case 'boolean':
      return {
        ...base,
        type: 'boolean',
        ...(field.default !== undefined ? { default: field.default } : {}),
      }
    case 'multiselect':
      return {
        ...base,
        type: 'choices',
        choices: field.options.map(({ value, label }) => ({ value, label })),
        ...(field.minItems !== undefined ? { minItems: field.minItems } : {}),
        ...(field.maxItems !== undefined ? { maxItems: field.maxItems } : {}),
        ...(field.default !== undefined ? { default: field.default } : {}),
      }
    default:
      return null
  }
}

/** Any other form as a request to fill in, or a page to open; null when a field has no card. */
export function formElicitation(form: FormInfo): PendingElicitation | null {
  const shown = form.fields.filter((field) => field.hidden !== true)
  const page = shown.length === 1 && shown[0]!.type === 'external' ? shown[0]! : null
  if (page && page.type === 'external') {
    return { kind: 'url', server: form.title, message: page.description ?? '', url: page.url }
  }
  const fields: FormField[] = []
  for (const field of shown) {
    const mapped = formField(field)
    if (!mapped) return null
    fields.push(mapped)
  }
  return fields.length > 0 ? { kind: 'form', server: form.title, message: '', fields } : null
}

function stopReason(outcome: 'succeeded' | 'interrupted', finish: string | null): StopReason {
  if (outcome === 'interrupted') return 'cancelled'
  if (finish === 'length') return 'max_tokens'
  if (finish === 'content-filter') return 'refusal'
  return 'end_turn'
}

/** 取消息列表末尾对应的当前轮次 `idle` 标记，不跨越更新的 user/assistant/synthetic 消息以免误读旧轮结果。 */
function latestIdle(
  messages: readonly MessageInfo[],
): Extract<MessageInfo, { type: 'idle' }> | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.type === 'idle') return message
    if (message.type === 'user' || message.type === 'assistant' || message.type === 'synthetic') {
      return null
    }
  }
  return null
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  const error = new Error(
    typeof signal.reason === 'string' && signal.reason !== '' ? signal.reason : 'Aborted',
  )
  error.name = 'AbortError'
  return error
}

function backgroundRunning(running: boolean): MapperOutput {
  return { patches: [], effects: [{ kind: 'backgroundRunning', running, listed: false }] }
}

function agentTurn(
  phase: 'started' | 'joined' | 'ended' | 'failed',
  result?: PromptResult,
  error?: unknown,
): MapperOutput {
  if (phase === 'started' || phase === 'joined') {
    return { patches: [], effects: [{ kind: 'agentTurn', phase }] }
  }
  if (phase === 'ended') {
    return { patches: [], effects: [{ kind: 'agentTurn', phase: 'ended', result: result! }] }
  }
  return { patches: [], effects: [{ kind: 'agentTurn', phase: 'failed', error }] }
}

export class OpenCodeConnection implements AgentConnection {
  readonly closed: Promise<void>
  readonly ownInstructions = true
  private resolveClosed!: () => void
  private done = false
  private exiting = false
  private server: RunningServer | null = null
  private readonly sessions = new Map<string, Session>()
  private readonly targets = new Map<string, SessionTarget>()
  private readonly gate = new ReplayGate((error) =>
    this.hooks.log('error', `OpenCode event held by a replay: ${(error as Error).message}`),
  )
  private readonly pending = new Map<string, Deferred[]>()
  private readonly unregistered = new Set<string>()
  private pendingCount = 0
  private readonly offers = new Map<string, { offer: Offer; at: number }>()
  /** Bumped on folder invalidation so an in-flight read cannot cache a stale snapshot. */
  private readonly offerGenerations = new Map<string, number>()
  private globalOfferGeneration = 0
  private readonly offerRetryMs: number
  private readonly handoffMs: number
  private readonly exitDrainMs: number
  private readonly streamWaitMs: number
  /** The MCP servers each folder has on this server, by name, as the configuration last put. */
  private readonly mounted = new Map<string, Map<string, string>>()
  private readonly stream = new AbortController()
  private streamRead: Promise<void> | null = null
  /** Settles once the event stream is open; a new one waits while it is down. */
  private up!: Promise<void>
  private streamIsUp: () => void = () => {}
  private streamDown: (error: Error) => void = () => {}
  private streamed = false
  /** When the stream's latest event came: what ended before it, the stream has delivered. */
  private seenAt = 0
  private listings = 0
  /** The folders whose sessions get their options again once their changes settle. */
  private readonly refreshing = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly context: HostedContext,
    private readonly start: StartServer = startServer,
    options: {
      offerRetryMs?: number
      handoffMs?: number
      exitDrainMs?: number
      streamWaitMs?: number
    } = {},
  ) {
    this.offerRetryMs = options.offerRetryMs ?? OFFER_RETRY_MS
    this.handoffMs = options.handoffMs ?? SUBAGENT_HANDOFF_MS
    this.exitDrainMs = options.exitDrainMs ?? EXIT_DRAIN_MS
    this.streamWaitMs = options.streamWaitMs ?? STREAM_WAIT_MS
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve))
    this.resetStreamUp()
  }

  private resetStreamUp(): void {
    this.up = new Promise<void>((resolve, reject) => {
      this.streamIsUp = resolve
      this.streamDown = reject
    })
    // Avoid unhandled rejections when close() settles `this.up` with no active waiter.
    this.up.catch(() => {})
  }

  private get platform(): Platform {
    return this.context.platform ?? (process.platform as Platform)
  }

  private folderKey(cwd: string): string {
    return pathKey(cwd, this.platform)
  }

  private sameFolder(a: string, b: string): boolean {
    const resolve = this.platform === 'win32' ? path.win32.resolve : path.posix.resolve
    return this.folderKey(resolve(a)) === this.folderKey(resolve(b))
  }

  private offerGeneration(key: string): string {
    return `${this.globalOfferGeneration}:${this.offerGenerations.get(key) ?? 0}`
  }

  get isClosed(): boolean {
    return this.done
  }

  /** Whether this server runs the session, a subagent's included. */
  has(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /** Drops cached folder offers so the next session or options read queries OpenCode again. */
  invalidateOffers(cwd?: string): void {
    if (cwd === undefined) {
      this.globalOfferGeneration++
      this.offers.clear()
      return
    }
    const key = this.folderKey(cwd)
    this.offerGenerations.set(key, (this.offerGenerations.get(key) ?? 0) + 1)
    this.offers.delete(key)
  }

  get hiddenSessions(): boolean {
    return true
  }

  get unpromptedSessions(): boolean {
    return true
  }

  private get hooks(): ConnectionHooks {
    return this.context.hooks
  }

  private get api(): ServerApi {
    if (this.done || !this.server) throw new AgentRequestError('closed', 'OpenCode stopped')
    return this.server.api
  }

  close(): void {
    if (this.done) return
    this.done = true
    this.exiting = true
    const closed = new AgentRequestError('closed', 'OpenCode stopped')
    this.stream.abort()
    this.streamDown(closed)
    for (const timer of this.refreshing.values()) clearTimeout(timer)
    this.refreshing.clear()
    for (const session of [...this.sessions.values()]) {
      this.settleSession(session, 'OpenCode stopped', closed)
    }
    this.mounted.clear()
    this.server?.stop()
    this.resolveClosed()
  }

  /**
   * Gives the active SSE reader a short bounded window to drain already-buffered frames after the
   * server process exits so streamed assistant deltas reach targets before closing the connection.
   */
  private async onServerExited(): Promise<void> {
    if (this.done) return
    this.exiting = true
    const reading = this.streamRead
    if (this.streamed && reading && this.exitDrainMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.exitDrainMs)
        timer.unref?.()
      })
      await Promise.race([reading.catch(() => {}), limit])
      if (timer) clearTimeout(timer)
    }
    this.close()
  }

  private waitForStart(
    starting: Promise<RunningServer>,
    signal?: AbortSignal,
  ): Promise<RunningServer> {
    if (this.done) return Promise.reject(new AgentRequestError('closed', 'OpenCode stopped'))
    if (signal?.aborted) return Promise.reject(abortError(signal))
    let onClose: (() => void) | null = null
    const closed = new Promise<never>((_, reject) => {
      onClose = () => reject(new AgentRequestError('closed', 'OpenCode stopped'))
      if (this.stream.signal.aborted) onClose()
      else this.stream.signal.addEventListener('abort', onClose, { once: true })
    })
    closed.catch(() => {})
    let onAbort: (() => void) | null = null
    const aborted = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => reject(abortError(signal))
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
      : null
    aborted?.catch(() => {})
    const racers: Promise<RunningServer>[] = []
    if (aborted) racers.push(aborted)
    racers.push(starting, closed)
    return Promise.race(racers).finally(() => {
      if (onClose) this.stream.signal.removeEventListener('abort', onClose)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    })
  }

  async initialize(_appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    if (this.done) throw new AgentRequestError('closed', 'OpenCode stopped')
    if (signal?.aborted) {
      this.close()
      throw abortError(signal)
    }
    let startFailed = false
    let serverExited = false
    const startAbort = new AbortController()
    const onSignalAbort = (): void => startAbort.abort(signal?.reason)
    const onCloseAbort = (): void => {
      if (!startFailed && !serverExited) {
        startAbort.abort(new AgentRequestError('closed', 'OpenCode stopped'))
      }
    }
    signal?.addEventListener('abort', onSignalAbort, { once: true })
    this.stream.signal.addEventListener('abort', onCloseAbort, { once: true })
    try {
      const starting = this.start(this.context, startAbort.signal)
      void starting.then(
        (lateServer) => {
          if (this.done && this.server !== lateServer) lateServer.stop()
        },
        () => {
          startFailed = true
        },
      )
      const server = await this.waitForStart(starting, signal)
      if (this.done || signal?.aborted) {
        server.stop()
        this.close()
        if (signal?.aborted) throw abortError(signal)
        throw new AgentRequestError('closed', 'OpenCode stopped')
      }
      this.server = server
      void server.exited.then(() => {
        serverExited = true
        void this.onServerExited()
      })
      void this.listen()
      // Nothing is sent before the stream is open, since it replays nothing.
      await this.streaming(undefined, signal)
      if (this.done || this.exiting || signal?.aborted) {
        this.close()
        if (signal?.aborted) throw abortError(signal)
        throw new AgentRequestError('closed', 'OpenCode stopped')
      }
      return {
        name: 'OpenCode',
        version: server.version,
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: true,
          deleteSession: true,
          forkSession: true,
          forkAtMessage: true,
          ownTitles: 'sent',
          logout: false,
          steering: true,
          quietSteering: true,
          stepSteering: true,
          rewind: true,
          rewindFiles: true,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: true, audio: false, embeddedContext: true },
        },
        authMethods: [],
        raw: { version: server.version },
      }
    } catch (error) {
      this.close()
      if (signal?.aborted) throw abortError(signal)
      throw error
    } finally {
      signal?.removeEventListener('abort', onSignalAbort)
      this.stream.signal.removeEventListener('abort', onCloseAbort)
    }
  }

  authenticate(methodId: string): Promise<void> {
    return Promise.reject(
      new AgentRequestError('agent_error', `${methodId} signs in in a terminal`, -32602),
    )
  }

  logout(): Promise<void> {
    return Promise.reject(new AgentRequestError('agent_error', 'OpenCode signs out per provider'))
  }

  /**
   * OpenCode's stored sessions, read from the server that runs them: it answers for what its own
   * version wrote, which a background service left running from an older one may not.
   */
  readonly stored: OpenCodeSessions = {
    messages: async (sessionId, cursor) => {
      if (!SESSION_ID.test(sessionId) || (cursor !== null && !CURSOR.test(cursor))) return null
      const query = cursor === null ? '' : `?cursor=${cursor}`
      const page = await this.read<{ data?: unknown[]; cursor?: { next?: unknown } }>(
        `/api/session/${sessionId}/message${query}`,
      )
      if (!Array.isArray(page?.data)) return null
      const next = page.cursor?.next
      return { messages: page.data, next: typeof next === 'string' && next !== '' ? next : null }
    },
    message: async (sessionId, messageId) => {
      if (!SESSION_ID.test(sessionId) || !MESSAGE_ID.test(messageId)) return null
      const answer = await this.read<{ data?: unknown }>(
        `/api/session/${sessionId}/message/${messageId}`,
      )
      return answer?.data ?? null
    },
    session: async (sessionId) => {
      if (!SESSION_ID.test(sessionId)) return null
      const answer = await this.read<{ data?: unknown }>(`/api/session/${sessionId}`)
      const data = answer?.data
      return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null
    },
  }

  /** Reads from the server; null when it cannot answer. */
  private async read<T>(route: string): Promise<T | null> {
    try {
      return await this.api.request<T>('GET', route)
    } catch {
      return null
    }
  }

  // Requests.

  private async call<T>(
    method: string,
    route: string,
    body?: unknown,
    shown: unknown = body,
  ): Promise<T> {
    const api = this.api
    this.hooks.traffic('out', {
      method,
      path: route,
      ...(shown !== undefined ? { body: shown } : {}),
    })
    try {
      return await this.loaded(() => api.request<T>(method, route, body))
    } catch (error) {
      throw this.requestError(error)
    }
  }

  /** Runs a request again while the server says the folder it is for is still loading. */
  private async loaded<T>(run: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      try {
        return await run()
      } catch (error) {
        const loading = error instanceof ServerError && error.status === 503
        if (!loading || tries >= LOADING_RETRIES || this.done) throw error
        await new Promise((resolve) => setTimeout(resolve, LOADING_RETRY_MS))
      }
    }
  }

  private requestError(error: unknown): Error {
    if (error instanceof AgentRequestError) return error
    if (this.done) return new AgentRequestError('closed', 'OpenCode stopped')
    if (error instanceof ServerError) {
      const gone = error.tag === 'SessionNotFoundError'
      return new AgentRequestError('agent_error', error.message, gone ? NOT_FOUND : null, {
        status: error.status,
        ...(error.tag ? { tag: error.tag } : {}),
      })
    }
    return new AgentRequestError('agent_error', (error as Error)?.message ?? String(error))
  }

  // What a folder offers.

  private async offer(cwd: string, fresh = false): Promise<Offer> {
    const key = this.folderKey(cwd)
    const known = this.offers.get(key)
    if (known && !fresh && Date.now() - known.at < OFFER_TTL_MS) return known.offer
    const query = locationQuery(cwd)
    const waitRetry = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, this.offerRetryMs))
    const list = async <T>(route: string): Promise<T[]> => {
      const answer = await this.loaded(() =>
        this.api.request<{ data?: T[] }>('GET', `${route}?${query}`),
      )
      return Array.isArray(answer?.data) ? answer.data : []
    }
    const listModels = (): Promise<ModelInfo[]> =>
      // The model list holds each provider's settings, keys among them, so only these fields stay.
      list<ModelInfo>('/api/model').then((all) =>
        all
          .filter((model) => model.enabled !== false)
          .map(
            ({
              id,
              providerID,
              name,
              family,
              canonical_id,
              canonicalId,
              variants,
              limit,
            }): ModelInfo => {
              const canonical =
                typeof canonical_id === 'string' && canonical_id.trim() !== ''
                  ? canonical_id.trim()
                  : typeof canonicalId === 'string' && canonicalId.trim() !== ''
                    ? canonicalId.trim()
                    : undefined
              const modelFamily =
                typeof family === 'string' && family.trim() !== '' ? family.trim() : undefined
              return {
                id,
                providerID,
                name,
                ...(canonical ? { canonicalId: canonical } : {}),
                ...(modelFamily ? { family: modelFamily } : {}),
                variants: (variants ?? []).map((variant) => ({ id: variant.id })),
                ...(limit?.context ? { limit: { context: limit.context } } : {}),
              }
            },
          ),
      )
    const listAgents = (): Promise<AgentInfo[]> =>
      list<AgentInfo>('/api/agent').then((all) =>
        all.map(({ id, name, description, mode, hidden }) => ({
          id,
          name,
          mode,
          ...(description ? { description } : {}),
          ...(hidden ? { hidden } : {}),
        })),
      )
    const listCommands = (): Promise<CommandInfo[]> =>
      list<CommandInfo>('/api/command').catch(() => [])
    const listSkills = (): Promise<SkillInfo[]> =>
      // Skills carry full SKILL.md bodies in `content`; keep only what slash menus and prompts need.
      list<SkillInfo>('/api/skill')
        .then((all) =>
          all.flatMap((skill): SkillInfo[] => {
            if (!skill || typeof skill !== 'object') return []
            const id = typeof skill.id === 'string' ? skill.id.trim() : ''
            if (!id || /\s/.test(id)) return []
            const name = typeof skill.name === 'string' ? skill.name.trim() : ''
            const description =
              typeof skill.description === 'string'
                ? skill.description.replace(/\s+/g, ' ').trim()
                : ''
            return [
              {
                id,
                ...(name ? { name } : {}),
                ...(description ? { description } : {}),
              },
            ]
          }),
        )
        .catch(() => [])
    const readDefault = (): Promise<ModelRef | null> =>
      this.loaded(() =>
        this.api.request<{ data?: ModelRef | null }>('GET', `/api/model/default?${query}`),
      )
        .then((answer) => answer?.data ?? null)
        .catch(() => null)
    const pluginsReady = async (): Promise<boolean> => {
      try {
        const answer = await this.loaded(() =>
          this.api.request<{ data?: unknown[] }>('GET', `/api/plugin?${query}`),
        )
        return !Array.isArray(answer?.data) || answer.data.length > 0
      } catch {
        return true
      }
    }
    const readSnapshot = (): Promise<
      [ModelInfo[], AgentInfo[], CommandInfo[], SkillInfo[], ModelRef | null]
    > =>
      Promise.all([listModels(), listAgents(), listCommands(), listSkills(), readDefault()]).catch(
        (error: unknown) => {
          throw this.requestError(error)
        },
      )

    for (let pass = 0; ; pass++) {
      const generation = this.offerGeneration(key)
      // OpenCode activates built-in and configured provider plugins asynchronously on a cold
      // folder; wait until plugins finish settling before trusting the model snapshot.
      for (let tries = 0; tries < OFFER_RETRIES && !this.done; tries++) {
        if (await pluginsReady()) break
        await waitRetry()
      }
      let [models, agents, commands, skills, standard] = await readSnapshot()
      // Every folder has OpenCode's own agents, so an empty agent list, a missing default model,
      // or a momentarily empty model list indicates the folder's catalog is still settling.
      let settleTries = 0
      for (let tries = 0; tries < OFFER_RETRIES && !this.done; tries++) {
        const missingDefault = standard !== null && !findModel(models, modelValue(standard))
        const settlingModels =
          (models.length === 0 || missingDefault) && settleTries < MODEL_SETTLE_RETRIES
        if (agents.length > 0 && !settlingModels) break
        if (agents.length > 0 && (models.length === 0 || missingDefault)) settleTries++
        await waitRetry()
        ;[models, agents, commands, skills, standard] = await readSnapshot()
      }
      const offer: Offer = {
        models,
        agents,
        commands,
        skills,
        defaultModel: standard ? { id: standard.id, providerID: standard.providerID } : null,
      }
      if (this.offerGeneration(key) === generation) {
        this.offers.set(key, { offer, at: Date.now() })
        return offer
      }
      if (pass >= 2 || this.done) return offer
    }
  }

  private config(session: Session, offer: Offer): ConfigOption[] {
    const model = session.chosen.model ?? offer.defaultModel
    const known = model ? findModel(offer.models, modelValue(model)) : null
    session.mapper.window(known?.limit?.context ?? null)
    return configOptions(offer, session.chosen)
  }

  /**
   * A folder's models, agents or commands changed: its open sessions get their options and
   * commands as they now are, once the changes have settled.
   */
  private refresh(directory: string | null): void {
    const targets = new Map<string, string>()
    if (directory === null) {
      this.globalOfferGeneration++
      this.offers.clear()
      for (const session of this.sessions.values()) {
        const key = this.folderKey(session.cwd)
        if (!targets.has(key)) targets.set(key, session.cwd)
      }
    } else {
      const key = this.folderKey(directory)
      this.offerGenerations.set(key, (this.offerGenerations.get(key) ?? 0) + 1)
      this.offers.delete(key)
      const matched = [...this.sessions.values()].find(
        (session) => this.folderKey(session.cwd) === key,
      )
      targets.set(key, matched?.cwd ?? directory)
    }
    for (const [key, cwd] of targets) {
      if (this.refreshing.has(key)) continue
      const timer = setTimeout(() => {
        this.refreshing.delete(key)
        this.detached(this.republish(key, cwd))
      }, REFRESH_MS)
      timer.unref?.()
      this.refreshing.set(key, timer)
    }
  }

  private async republish(key: string, cwd: string): Promise<void> {
    const open = (): Session[] =>
      [...this.sessions.values()].filter(
        (session) => this.folderKey(session.cwd) === key && !session.hidden && !session.listed,
      )
    if (this.done || open().length === 0) return
    let offer: Offer
    try {
      offer = await this.offer(cwd, true)
    } catch (error) {
      this.hooks.log('warn', `Could not read what OpenCode offers: ${(error as Error).message}`)
      return
    }
    for (const session of open()) {
      const changes = session.parentId
        ? { config: this.config(session, offer) }
        : { config: this.config(session, offer), commands: this.commands(offer) }
      this.deliver(session.id, { patches: [{ op: 'session.update', changes }], effects: [] })
    }
  }

  /** OpenCode's commands, Kettu's `compact`, and OpenCode's skills, each name once. */
  private commands(offer: Offer): SlashCommand[] {
    const listed = new Map<string, SlashCommand>()
    for (const command of offer.commands) {
      if (command.name === COMPACT || listed.has(command.name)) continue
      listed.set(command.name, {
        name: command.name,
        description: command.description ?? '',
        ...(command.source === 'skill' ? { kind: 'skill' as const } : {}),
      })
    }
    listed.set(COMPACT, { name: COMPACT, description: t('opencode.command.compact') })
    for (const skill of offer.skills) {
      if (listed.has(skill.id)) continue
      listed.set(skill.id, {
        name: skill.id,
        description: skill.description ?? '',
        kind: 'skill',
      })
    }
    return [...listed.values()]
  }

  // Sessions.

  private open(id: string, cwd: string, options: SessionOptions, parentId: string | null): Session {
    const existing = this.sessions.get(id)
    if (existing) return existing
    const session: Session = {
      id,
      cwd,
      mapper: new SessionMapper(cwd),
      parentId,
      chosen: { model: null, agent: null },
      turn: null,
      pendingPrompt: null,
      running: false,
      stopping: false,
      sending: false,
      abortSend: null,
      hidden: options.hidden !== undefined,
      listed: false,
      requests: new Map(),
      collected: null,
      collectActivity: null,
      stepModel: null,
      spent: null,
      ahead: null,
      counted: new Set(),
      eventEpoch: 0,
      midTurnInbox: new Set(),
      reports: new Set(),
      awaitingSubagents: new Set(),
      reportedSubagents: new Set(),
      handoff: false,
      handoffTimer: null,
    }
    this.sessions.set(id, session)
    return session
  }

  private choose(session: Session, info: SessionInfo): void {
    session.chosen = {
      model: info.model
        ? {
            id: info.model.id,
            providerID: info.model.providerID,
            ...(info.model.variant && info.model.variant !== DEFAULT_EFFORT
              ? { variant: info.model.variant }
              : {}),
          }
        : null,
      agent: info.agent ?? null,
    }
  }

  /** Gives a session what Kettu adds to it: its MCP servers, its instructions and its commands. */
  private async attach(
    session: Session,
    options: SessionOptions,
    fresh: boolean,
  ): Promise<ConfigOption[]> {
    const offer = await this.offer(session.cwd)
    if (!session.hidden) {
      await this.mount(session.cwd, options.mcpServers ?? [])
      await this.instruct(session, options, fresh)
      this.deliver(session.id, {
        patches: [{ op: 'session.update', changes: { commands: this.commands(offer) } }],
        effects: [],
      })
    }
    return this.config(session, offer)
  }

  /**
   * Adds the session's MCP servers to its folder on this server. OpenCode keeps them by name for
   * each folder and names the calling session on each tool call, so one that is already there as
   * given is left alone.
   */
  private async mount(cwd: string, servers: readonly McpServer[]): Promise<void> {
    const key = this.folderKey(cwd)
    let mounted = this.mounted.get(key)
    if (!mounted) {
      mounted = new Map()
      this.mounted.set(key, mounted)
    }
    for (const server of servers) {
      const config = mcpConfig(server)
      if (!config) continue
      const signature = JSON.stringify(config)
      if (mounted.get(server.name) === signature) continue
      try {
        await this.call(
          'PUT',
          `/api/experimental/mcp/${encodeURIComponent(server.name)}?${locationQuery(cwd)}`,
          { config },
          // Headers and variables hold tokens, which stay out of the records.
          { config: { type: config.type, ...(server.type === 'http' ? { url: server.url } : {}) } },
        )
        if (!this.done) mounted.set(server.name, signature)
      } catch (error) {
        this.hooks.log(
          'warn',
          `OpenCode did not take the MCP server ${server.name}: ${(error as Error).message}`,
        )
      }
    }
  }

  /**
   * Puts Kettu's guide and memory into the session's own instructions, where they outlast a
   * compaction and leave the user's messages as written. A session whose instructions cannot
   * take them gets them ahead of its next prompt instead.
   */
  private async instruct(session: Session, options: SessionOptions, fresh: boolean): Promise<void> {
    if (options.promptAhead) return
    const text = instructionsFor(options)
    const route = `/api/experimental/session/${session.id}/instructions/entries`
    try {
      let current: string | null = null
      if (!fresh) {
        const entries = await this.api.request<{ data?: { key: string; value: unknown }[] }>(
          'GET',
          route,
        )
        const entry = entries?.data?.find((item) => item.key === INSTRUCTIONS_KEY)
        current = typeof entry?.value === 'string' ? entry.value : null
      }
      if (text === current) return
      if (text === null) await this.call('DELETE', `${route}/${INSTRUCTIONS_KEY}`)
      else await this.call('PUT', `${route}/${INSTRUCTIONS_KEY}`, { value: text })
    } catch (error) {
      this.hooks.log(
        'warn',
        `OpenCode did not take the session's instructions: ${(error as Error).message}`,
      )
      session.ahead = text
    }
  }

  /** Switches a session to the model named by its Kettu-managed provider launch. */
  private async applyProviderModel(session: Session, options: SessionOptions): Promise<void> {
    const providerModel = options.providerLaunch?.opencodeProviderEntry?.modelRef
    if (!providerModel?.providerID || !providerModel.id) return
    try {
      await this.call('POST', `/api/session/${session.id}/model`, { model: providerModel })
      session.chosen = { ...session.chosen, model: { ...providerModel } }
    } catch (error) {
      if (this.done) throw error
      this.hooks.log(
        'warn',
        `OpenCode did not switch session ${session.id} to ${modelValue(providerModel)}: ${(error as Error).message}`,
      )
    }
  }

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    if (options.hidden === 'options') {
      // The lists answer without a session, so none is made only to read them.
      const offer = await this.offer(cwd, true)
      const session = this.open(`kettu-options-${++this.listings}`, cwd, options, null)
      session.listed = true
      return { sessionId: session.id, config: this.config(session, offer) }
    }
    const made = await this.call<{ data: SessionInfo }>('POST', '/api/session', {
      location: { directory: cwd },
    })
    const session = this.open(made.data.id, cwd, options, null)
    this.choose(session, made.data)
    await this.applyProviderModel(session, options)
    return { sessionId: session.id, config: await this.attach(session, options, true) }
  }

  /** A session OpenCode has, opened here again as it stands there. */
  private async existing(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ): Promise<Session> {
    const info = await this.call<{ data: SessionInfo }>('GET', `/api/session/${sessionId}`)
    if (options.folderMoved && !this.sameFolder(info.data.location.directory, cwd)) {
      await this.call('POST', `/api/session/${sessionId}/move`, { directory: cwd })
    }
    const session = this.open(sessionId, cwd, options, null)
    session.hidden = options.hidden !== undefined
    this.choose(session, info.data)
    return session
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const session = await this.existing(sessionId, cwd, options)
    await this.applyProviderModel(session, options)
    const config = await this.attach(session, options, false)
    void this.waiting(session)
    return { config }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const session = await this.existing(sessionId, cwd, options)
    await this.applyProviderModel(session, options)
    const history = await this.messages(sessionId)
    await this.gate.run(sessionId, async () => {
      this.gate.seal(sessionId)
      await paced(
        history,
        (message) => void this.deliver(sessionId, (ctx) => session.mapper.message(message, ctx)),
        {
          signal: options.signal,
          check: () => {
            if (this.done) throw new AgentRequestError('closed', 'OpenCode stopped')
          },
        },
      )
    })
    const config = await this.attach(session, options, false)
    void this.waiting(session)
    return { config }
  }

  async readLatestTurnReplies(sessionId: string): Promise<LatestTurnReply[] | null> {
    if (!SESSION_ID.test(sessionId) || this.done || !this.server) return null
    let latest: MessageInfo[]
    try {
      latest = await this.messages(sessionId, true)
    } catch {
      return null
    }
    let lastUserIdx = -1
    for (let i = latest.length - 1; i >= 0; i--) {
      if (latest[i]?.type === 'user') {
        lastUserIdx = i
        break
      }
    }
    if (lastUserIdx < 0) return []
    const userMsg = latest[lastUserIdx]!
    const promptText = userMsg.type === 'user' ? userMsg.text : null
    const replies: LatestTurnReply[] = []
    for (let i = lastUserIdx + 1; i < latest.length; i++) {
      const msg = latest[i]!
      if (msg.type !== 'assistant') continue
      let texts = 0
      for (const part of msg.content) {
        if (part.type !== 'text') continue
        const ordinal = texts++
        if (part.text.trim() === '') continue
        replies.push({
          messageKey: partMessageKey(msg.id, ordinal),
          markdown: part.text,
          ...(typeof msg.time?.completed === 'number'
            ? { at: msg.time.completed }
            : typeof msg.time?.created === 'number'
              ? { at: msg.time.created }
              : {}),
          promptText,
        })
      }
    }
    return replies
  }

  /** A session's messages, oldest first: all of them, or only the latest page. */
  private async messages(sessionId: string, latest = false): Promise<MessageInfo[]> {
    type Page = { data?: MessageInfo[]; cursor?: { next?: string | null } }
    const route = `/api/session/${sessionId}/message`
    if (latest) {
      const page = await this.api.request<Page>('GET', `${route}?limit=${MESSAGE_PAGE}`)
      return [...(page?.data ?? [])].reverse()
    }
    const all: MessageInfo[] = []
    let query = `order=asc&limit=${MESSAGE_PAGE}`
    for (;;) {
      const page = await this.api.request<Page>('GET', `${route}?${query}`).catch((error) => {
        throw this.requestError(error)
      })
      const items = page?.data ?? []
      all.push(...items)
      // A full page always names a next one; the end shows as an empty page.
      const next = page?.cursor?.next
      if (items.length === 0 || !next) return all
      query = `cursor=${encodeURIComponent(next)}`
    }
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    const before = point ? await this.forkBefore(sessionId, point) : null
    const made = await this.call<{ data: SessionInfo }>(
      'POST',
      `/api/session/${sessionId}/fork`,
      before ? { before } : {},
    )
    const fork = made.data
    try {
      if (!this.sameFolder(fork.location.directory, cwd)) {
        await this.call('POST', `/api/session/${fork.id}/move`, { directory: cwd })
      }
    } catch (error) {
      await this.api.request('DELETE', `/api/session/${fork.id}`).catch(() => {})
      throw error
    }
    const session = this.open(fork.id, cwd, options, null)
    this.choose(session, fork)
    await this.applyProviderModel(session, options)
    return { sessionId: fork.id, config: await this.attach(session, options, false) }
  }

  /**
   * The message a fork that ends with the reply `point` names is taken before: the one after
   * that reply's turn marker, or null when nothing follows and the whole session is copied.
   */
  private async forkBefore(sessionId: string, point: ForkPoint): Promise<string | null> {
    const messages = await this.messages(sessionId)
    let index = messages.findIndex((message) => message.id === assistantMessageId(point.messageId))
    if (index < 0) {
      // A reply an earlier connection gave another id is found by its text.
      let seen = 0
      index = messages.findIndex((message) => {
        if (message.type !== 'assistant') return false
        const said = message.content.some(
          (part) => part.type === 'text' && part.text.trim() === point.text.trim(),
        )
        return said && ++seen === point.occurrence
      })
    }
    if (index < 0) {
      throw new AgentRequestError('agent_error', t('opencode.replyGone'))
    }
    let next = index + 1
    if (messages[next]?.type === 'idle') next++
    return messages[next]?.id ?? null
  }

  // Edit from a message: OpenCode stages a revert to before the message, which takes back the
  // files its turns changed since. Clearing it returns them, and a commit drops the messages.

  /** Stages the revert as an edit goes back, so the files go back with the turns. */
  async stageRewind(sessionId: string, _cwd: string, point: RewindPoint): Promise<void> {
    await this.stage(sessionId, point, true)
  }

  /** Put back: the staged revert goes, and the files it took back return. */
  async unstageRewind(sessionId: string): Promise<void> {
    await this.call('DELETE', `/api/session/${sessionId}/revert`)
  }

  /**
   * Commits the staged revert; the session keeps its id. One cleared elsewhere is staged again
   * without the files, which are then left as they are.
   */
  async rewindSession(
    sessionId: string,
    _cwd: string,
    point: RewindPoint,
  ): Promise<RewoundSession> {
    const info = await this.call<{ data?: SessionInfo }>('GET', `/api/session/${sessionId}`)
    if (!info?.data?.revert) await this.stage(sessionId, point, false)
    await this.call('POST', `/api/session/${sessionId}/revert/commit`)
    return { sessionId }
  }

  /** Stages a revert to before the user message of the prompt `point` names. */
  private async stage(sessionId: string, point: RewindPoint, files: boolean): Promise<void> {
    const route = `/api/session/${sessionId}/revert/stage`
    if (point.ref !== null) {
      try {
        await this.call('POST', route, { messageID: point.ref, files })
        return
      } catch (error) {
        // A fork gives its copies new ids, so the message is found by its text instead.
        const tag = ((error as AgentRequestError).data as { tag?: string } | undefined)?.tag
        if (tag !== 'MessageNotFoundError') throw error
      }
    }
    const messageID = await this.promptMessage(sessionId, point)
    await this.call('POST', route, { messageID, files })
  }

  /** The nth user message holding the prompt's first line, for one whose id Kettu lacks. */
  private async promptMessage(sessionId: string, point: RewindPoint): Promise<string> {
    const line = point.text.trim()
    const same = (await this.messages(sessionId)).filter(
      (message) => message.type === 'user' && message.text.includes(line),
    )
    const found = same[point.occurrence - 1]
    if (found) return found.id
    throw new RewindPointMissingError(t('rewind.noPoint'))
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    try {
      if (session.running && !session.listed) {
        await this.api.request('POST', `/api/session/${sessionId}/interrupt`).catch(() => {})
      }
    } finally {
      if (this.sessions.get(sessionId) === session) this.forget(sessionId)
    }
  }

  private settleSession(session: Session, reason: string, error: Error): void {
    this.clearHandoff(session, false)
    this.withdraw(session, reason)
    session.running = false
    session.stopping = false
    session.collected = null
    session.collectActivity = null
    session.midTurnInbox.clear()
    session.awaitingSubagents.clear()
    session.reportedSubagents.clear()
    const pending = session.pendingPrompt
    session.pendingPrompt = null
    const abortSend = session.abortSend
    session.abortSend = null
    const turn = session.turn
    session.turn = null
    pending?.reject(error)
    turn?.reject(error)
    abortSend?.(error)
  }

  private forget(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    const gone = new AgentRequestError(
      'agent_error',
      t('agentRun.noSession', { id: sessionId }),
      NOT_FOUND,
    )
    if (session.parentId) {
      const root = this.sessions.get(this.rootOf(session.id))
      root?.awaitingSubagents.delete(session.id)
      root?.reportedSubagents.delete(session.id)
    }
    this.sessions.delete(sessionId)
    this.settleSession(session, 'The session closed', gone)
    this.dropPending(sessionId)
    for (const child of [...this.sessions.values()]) {
      if (child.parentId === sessionId) this.forget(child.id)
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.call('DELETE', `/api/session/${sessionId}`)
    } catch (error) {
      if (error instanceof AgentRequestError && error.code === NOT_FOUND) {
        this.forget(sessionId)
      }
      throw error
    }
    this.forget(sessionId)
  }

  async removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    const session = this.sessions.get(sessionId)
    this.closedSession(sessionId)
    this.forget(sessionId)
    if (session?.listed) return
    try {
      await this.api.request('DELETE', `/api/session/${sessionId}`)
    } catch (error) {
      if (!this.done) log(`Could not remove the session ${sessionId}: ${(error as Error).message}`)
    }
  }

  async listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    if (cwd === null) return { sessions: [], nextCursor: null }
    const query = cursor
      ? `cursor=${encodeURIComponent(cursor)}`
      : `directory=${encodeURIComponent(cwd)}&parentID=null&limit=${MESSAGE_PAGE}`
    const page = await this.call<{ data?: SessionInfo[]; cursor?: { next?: string | null } }>(
      'GET',
      `/api/session?${query}`,
    )
    const items = page?.data ?? []
    return {
      sessions: items
        .filter((item) => !item.parentID && this.sessions.get(item.id)?.hidden !== true)
        .map((item) => ({
          sessionId: item.id,
          title: item.title ?? null,
          updatedAt: new Date(item.time.updated).toISOString(),
          cwd: item.location.directory,
        })),
      // OpenCode names a next page whenever it answers; only a full page has one.
      nextCursor: items.length >= MESSAGE_PAGE ? (page?.cursor?.next ?? null) : null,
    }
  }

  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    const early = this.pending.get(sessionId)
    if (!early) return
    this.pending.delete(sessionId)
    this.pendingCount -= early.length
    for (const map of early) {
      const output = map(target.context())
      if (output) target.apply(output)
    }
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    if (options?.unload) return
    this.dropPending(sessionId)
    this.closedSession(sessionId)
  }

  /** Notes a session Kettu closed, whose late events are dropped rather than kept. */
  private closedSession(sessionId: string): void {
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_SESSIONS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
  }

  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  rootOf(id: string): string {
    let current = id
    for (let depth = 0; depth < 16; depth++) {
      const parent = this.sessions.get(current)?.parentId
      if (!parent) break
      current = parent
    }
    return current
  }

  private dropPending(sessionId: string): void {
    const held = this.pending.get(sessionId)
    if (!held) return
    this.pending.delete(sessionId)
    this.pendingCount -= held.length
  }

  // Turns.

  private beginPendingPrompt(session: Session): {
    pending: PendingPrompt
    settled: Promise<void>
  } {
    let resolveSettled!: () => void
    let rejectSettled!: (error: Error) => void
    const settled = new Promise<void>((resolve, reject) => {
      resolveSettled = resolve
      rejectSettled = reject
    })
    // Avoid unhandled rejections if streaming() settles before close() or forget() rejects it.
    settled.catch(() => {})
    let done = false
    const pending: PendingPrompt = {
      cancelled: false,
      cancel: () => {
        if (done) return
        done = true
        pending.cancelled = true
        if (session.pendingPrompt === pending) session.pendingPrompt = null
        resolveSettled()
      },
      reject: (error: Error) => {
        if (done) return
        done = true
        if (session.pendingPrompt === pending) session.pendingPrompt = null
        rejectSettled(error)
      },
    }
    session.pendingPrompt = pending
    return { pending, settled }
  }

  async prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    heard?: (ref: string) => void,
  ): Promise<PromptResult> {
    const session = this.require(sessionId)
    if (session.pendingPrompt || (session.turn && !session.turn.own)) {
      throw new AgentRequestError('agent_error', 'A turn is already running')
    }
    const { pending, settled } = this.beginPendingPrompt(session)
    try {
      await this.streaming(settled)
    } catch (error) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      if (pending.cancelled) return { stopReason: 'cancelled', tokens: null, models: [] }
      throw error
    }
    if (session.pendingPrompt === pending) session.pendingPrompt = null
    if (pending.cancelled) {
      return { stopReason: 'cancelled', tokens: null, models: [] }
    }
    if (this.done) throw new AgentRequestError('closed', 'OpenCode stopped')
    if (this.sessions.get(sessionId) !== session) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.noSession', { id: sessionId }),
        NOT_FOUND,
      )
    }
    if (session.turn && !session.turn.own) {
      throw new AgentRequestError('agent_error', 'A turn is already running')
    }
    let turn!: Turn
    const result = new Promise<PromptResult>((resolve, reject) => {
      const running = session.turn
      if (running) {
        // The prompt crossed a turn OpenCode started itself: it joins it, and ends with it.
        running.own = false
        running.resolve = resolve
        running.reject = reject
        turn = running
        this.deliver(sessionId, agentTurn('joined'))
      } else {
        turn = this.turn(resolve, reject, false)
        session.turn = turn
      }
    })
    // Avoid unhandled rejections if forget(), close(), or an early failure settles `result`
    // while `send()` is still in flight or fails.
    result.catch(() => {})
    if (this.done || this.sessions.get(sessionId) !== session || session.turn !== turn) {
      return result
    }
    if (session.handoff) this.clearHandoff(session)
    session.stopping = false
    let sent: Sent
    let sendAbortedBySettle = false
    let abortSend!: (error: Error) => void
    const sendAborted = new Promise<never>((_, reject) => {
      abortSend = (error: Error) => {
        sendAbortedBySettle = true
        reject(error)
      }
    })
    sendAborted.catch(() => {})
    session.abortSend = abortSend
    session.sending = true
    try {
      const sending = this.send(session, prompt, null)
      sending.catch(() => {})
      sent = await Promise.race([sending, sendAborted])
    } catch (error) {
      if (sendAbortedBySettle) return result
      if (session.turn === turn && !session.running) {
        const cancelled = session.stopping
        session.turn = null
        session.stopping = false
        if (cancelled) return { stopReason: 'cancelled', tokens: null, models: [] }
      } else if (session.turn === turn) {
        this.ownTurn(session, turn)
      }
      throw error
    } finally {
      session.sending = false
      if (session.abortSend === abortSend) session.abortSend = null
    }
    if (this.done || this.sessions.get(sessionId) !== session) return result
    if (sent.ref) heard?.(sent.ref)
    if (sent.answer !== null && !session.hidden) {
      const answer = sent.answer
      this.deliver(sessionId, (ctx) => session.mapper.say(ctx, answer))
    }
    if (!sent.turn && session.turn === turn && !session.running) {
      // Nothing of OpenCode's runs for the command, so no event will end its turn.
      session.turn = null
      session.stopping = false
      return { stopReason: sent.cancelled ? 'cancelled' : 'end_turn', tokens: null, models: [] }
    }
    return result
  }

  private turn(
    resolve: (result: PromptResult) => void,
    reject: (error: Error) => void,
    own: boolean,
  ): Turn {
    return {
      resolve,
      reject,
      tokens: null,
      models: new Map(),
      own,
      finish: null,
      since: Date.now(),
    }
  }

  /** Hands a turn that goes on without its prompt back to the thread as OpenCode's own. */
  private ownTurn(session: Session, turn: Turn): void {
    turn.own = true
    turn.resolve = (result) => this.deliver(session.id, agentTurn('ended', result))
    turn.reject = (error) => this.deliver(session.id, agentTurn('failed', undefined, error))
  }

  /** Sends a prompt: a slash command through its own request, anything else as a message. */
  private async send(
    session: Session,
    prompt: readonly PromptBlock[],
    delivery: 'steer' | null,
  ): Promise<Sent> {
    const input = await promptInput(prompt)
    if (this.done || this.sessions.get(session.id) !== session) return CANCELLED
    if (delivery === null && session.stopping) return CANCELLED
    const route = `/api/session/${session.id}`
    const command = input.files.length === 0 ? parseCommand(input.text) : null
    if (command?.name === COMPACT) {
      await this.call('POST', `${route}/compact`, {})
      return TURN
    }
    let offer: Offer | null = null
    if (command || (!session.hidden && input.text.includes('/'))) {
      offer = await this.offer(session.cwd)
      if (this.done || this.sessions.get(session.id) !== session) return CANCELLED
      if (delivery === null && session.stopping) return CANCELLED
    }
    if (command && offer && offer.commands.some((item) => item.name === command.name)) {
      const commandSkills = !session.hidden
        ? mentionedSkillIds(command.text, offer.skills, offer.commands)
        : []
      const ran = await this.run(session, command, commandSkills)
      if (ran) return ran
      if (offer.skills.some((skill) => skill.id === command.name)) {
        offer = await this.offer(session.cwd, true).catch(() => offer)
      }
      if (this.done || this.sessions.get(session.id) !== session) return CANCELLED
      if (delivery === null && session.stopping) return CANCELLED
    }
    let skills =
      !session.hidden && offer ? mentionedSkillIds(input.text, offer.skills, offer.commands) : []
    const ahead = session.ahead
    session.ahead = null
    const text = ahead ? `${guideBlock(ahead)}\n\n${input.text}` : input.text
    const body = (
      files: PromptFile[],
      said: string,
      attached: readonly string[],
    ): Record<string, unknown> => ({
      text: said,
      ...(files.length > 0 ? { files } : {}),
      ...(attached.length > 0 ? { skills: attached.map((id) => ({ id })) } : {}),
      ...(delivery ? { delivery } : {}),
    })
    const shown = (
      files: PromptFile[],
      said: string,
      attached: readonly string[],
    ): Record<string, unknown> => ({
      ...body([], said, attached),
      ...(files.length > 0
        ? { files: files.map((file) => ({ name: file.name, inline: file.source !== undefined })) }
        : {}),
    })
    type Admitted = { data?: { id?: unknown } } | undefined
    const refOf = (admitted: Admitted): Sent => {
      const id = admitted?.data?.id
      return typeof id === 'string' && MESSAGE_ID.test(id) ? { ...TURN, ref: id } : TURN
    }
    let files = input.files
    let said = text
    let droppedLinked = false
    let refreshedSkills = false
    for (;;) {
      if (this.done || this.sessions.get(session.id) !== session) {
        session.ahead = ahead
        return CANCELLED
      }
      if (delivery === null && session.stopping) {
        session.ahead = ahead
        return CANCELLED
      }
      try {
        return refOf(
          await this.call<Admitted>(
            'POST',
            `${route}/prompt`,
            body(files, said, skills),
            shown(files, said, skills),
          ),
        )
      } catch (error) {
        const tag = ((error as AgentRequestError).data as { tag?: string } | undefined)?.tag
        if (!refreshedSkills && skills.length > 0 && tag === 'SkillNotFoundError') {
          // A skill removed since the folder offer was cached is dropped so the prompt still goes.
          refreshedSkills = true
          const fresh = await this.offer(session.cwd, true).catch(() => null)
          const next = fresh ? mentionedSkillIds(input.text, fresh.skills, fresh.commands) : []
          skills =
            next.length === skills.length && next.every((id, index) => id === skills[index])
              ? []
              : next
          continue
        }
        const linked = droppedLinked ? [] : files.filter((file) => file.source === undefined)
        if (linked.length > 0 && tag === 'InvalidRequestError') {
          // A linked file OpenCode cannot read goes as its path instead.
          droppedLinked = true
          files = files.filter((file) => file.source !== undefined)
          said = withNamed(
            said,
            linked.map((file) => localPath(file.uri) ?? file.uri),
          )
          continue
        }
        session.ahead = ahead
        throw error
      }
    }
  }

  /**
   * Runs one of OpenCode's commands. Most start a turn, as a prompt does. One may also take
   * effect without a turn, as clearing a goal does, or only answer in its own words, as it does
   * when there is no goal to clear: OpenCode shows that as a notice, and nothing of it enters the
   * session. Null for a command the folder no longer has, which then goes as the user's words.
   */
  private async run(
    session: Session,
    command: { name: string; text: string },
    skills: readonly string[] = [],
    retried = false,
  ): Promise<Sent | null> {
    const body = skills.length > 0 ? { ...command, skills: skills.map((id) => ({ id })) } : command
    try {
      await this.call('POST', `/api/session/${session.id}/command`, body)
    } catch (error) {
      const tag = ((error as AgentRequestError).data as { tag?: string } | undefined)?.tag
      if (tag === 'CommandExecutionError') return { turn: false, answer: (error as Error).message }
      if (tag === 'CommandNotFoundError') return null
      if (!retried && skills.length > 0 && tag === 'SkillNotFoundError') {
        const fresh = await this.offer(session.cwd, true).catch(() => null)
        if (this.done || this.sessions.get(session.id) !== session || session.stopping) {
          return CANCELLED
        }
        const next = fresh ? mentionedSkillIds(command.text, fresh.skills, fresh.commands) : []
        const kept =
          next.length === skills.length && next.every((id, index) => id === skills[index])
            ? []
            : next
        return this.run(session, command, kept, true)
      }
      throw error
    }
    if (this.done || this.sessions.get(session.id) !== session) return CANCELLED
    return (await this.runsNothing(session)) ? { turn: false, answer: null } : TURN
  }

  /** Whether OpenCode has nothing to run for the session: no loop, and nothing in its inbox. */
  private async runsNothing(session: Session): Promise<boolean> {
    if (session.running) return false
    try {
      const [inbox, active] = await Promise.all([
        this.api.request<{ data?: unknown[] }>('GET', `/api/session/${session.id}/inbox`),
        this.api.request<{ data?: Record<string, unknown> }>('GET', '/api/session/active'),
      ])
      const waiting = (inbox?.data ?? []).length > 0
      const runs = active?.data !== undefined && session.id in active.data
      return !waiting && !runs && !session.running
    } catch {
      // A turn that does run then shows as one OpenCode started itself.
      return true
    }
  }

  async collect(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<string[]> {
    return (await this.collectWithUsage(sessionId, prompt, options)).texts
  }

  async collectWithUsage(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<CollectedTurn> {
    const session = this.require(sessionId)
    const startedAt = performance.now()
    const texts: string[] = []
    session.collected = texts
    session.collectActivity = options?.onActivity ?? null
    let result: PromptResult
    try {
      result = await this.prompt(
        sessionId,
        typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt,
      )
    } finally {
      session.collected = null
      session.collectActivity = null
    }
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    const model =
      result.models[0]?.model ??
      (session.chosen.model ? modelValue(session.chosen.model) : session.stepModel)
    return {
      texts,
      tokens: result.tokens,
      model,
      models: result.models,
      durationMs,
      coldStartMs: null,
    }
  }

  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
  ): Promise<'injected' | 'promptRequired'> {
    const session = this.sessions.get(sessionId)
    if (!session?.running || !session.turn || this.done) return 'promptRequired'
    const text = prompt.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
    // A command is a turn of its own.
    if (prompt.every((block) => block.type === 'text') && parseCommand(text)) {
      return 'promptRequired'
    }
    const sent = await this.send(session, prompt, 'steer')
    return sent.cancelled ? 'promptRequired' : 'injected'
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session || session.listed) return
    if (session.pendingPrompt) {
      session.pendingPrompt.cancel()
      if (!session.running && !session.turn) return
    }
    const turn = session.turn
    if (session.sending && !session.running) {
      session.stopping = true
    }
    const answer = await this.call<{ interrupted?: boolean }>(
      'POST',
      `/api/session/${sessionId}/interrupt`,
    )
    if (answer?.interrupted === true || !turn || session.turn !== turn || session.running) return
    if (session.sending || !(await this.runsNothing(session))) {
      // A prompt on its way, or one OpenCode took but has not started, is stopped once it starts.
      if (session.turn === turn) session.stopping = true
      return
    }
    // Nothing runs for the turn, so no event will end it.
    if (session.turn !== turn || session.running) return
    session.turn = null
    session.stopping = false
    turn.resolve({ stopReason: 'cancelled', tokens: turn.tokens, models: [] })
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.setConfigOption(sessionId, CONFIG.mode, modeId)
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    const session = this.require(sessionId, true)
    if (typeof value !== 'string') {
      throw new AgentRequestError('agent_error', t('agentRun.takesChoice', { option: optionId }))
    }
    const key = this.folderKey(session.cwd)
    const cached = this.offers.get(key)
    const fromCache = cached !== undefined && Date.now() - cached.at < OFFER_TTL_MS
    let offer = await this.offer(session.cwd)
    const route = `/api/session/${sessionId}`
    switch (optionId) {
      case CONFIG.model: {
        let model = findModel(offer.models, value)
        if (!model && fromCache) {
          offer = await this.offer(session.cwd, true)
          model = findModel(offer.models, value)
        }
        if (!model) throw new AgentRequestError('agent_error', t('agentRun.noModel', { value }))
        const current = session.chosen.model ?? offer.defaultModel
        // An effort the new model lacks goes to the nearest lower one it has, else to its default.
        const variant = current?.variant
        const variants = (model.variants ?? []).map((item) => item.id)
        const kept = variant ? carriedEffort(variants, variant) : null
        const next: ModelRef = {
          id: model.id,
          providerID: model.providerID,
          ...(kept ? { variant: kept } : {}),
        }
        if (!session.listed) await this.call('POST', `${route}/model`, { model: next })
        session.chosen = { ...session.chosen, model: next }
        break
      }
      case CONFIG.effort: {
        const findEffort = (source: Offer): { current: ModelRef | null; known: boolean } => {
          const current = session.chosen.model ?? source.defaultModel
          const model = current ? findModel(source.models, modelValue(current)) : null
          const known =
            value === DEFAULT_EFFORT ||
            (model?.variants?.some((item) => item.id === value) ?? false)
          return { current, known }
        }
        let { current, known } = findEffort(offer)
        if ((!current || !known) && fromCache) {
          offer = await this.offer(session.cwd, true)
          ;({ current, known } = findEffort(offer))
        }
        if (!current || !known) {
          throw new AgentRequestError('agent_error', t('agentRun.noEffort', { value }))
        }
        const next: ModelRef = {
          id: current.id,
          providerID: current.providerID,
          ...(value !== DEFAULT_EFFORT ? { variant: value } : {}),
        }
        if (!session.listed) await this.call('POST', `${route}/model`, { model: next })
        session.chosen = { ...session.chosen, model: next }
        break
      }
      case CONFIG.mode: {
        let found = modes(offer.agents).some((agent) => agent.id === value)
        if (!found && fromCache) {
          offer = await this.offer(session.cwd, true)
          found = modes(offer.agents).some((agent) => agent.id === value)
        }
        if (!found) {
          throw new AgentRequestError('agent_error', t('agentRun.noMode', { value }))
        }
        if (!session.listed) await this.call('POST', `${route}/agent`, { agent: value })
        session.chosen = { ...session.chosen, agent: value }
        break
      }
      default:
        throw new AgentRequestError('agent_error', t('agentRun.noOption', { option: optionId }))
    }
    return this.config(session, offer)
  }

  // The event stream.

  private streaming(settled?: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (this.done) return Promise.reject(new AgentRequestError('closed', 'OpenCode stopped'))
    if (signal?.aborted) return Promise.reject(abortError(signal))
    let timer: ReturnType<typeof setTimeout> | null = null
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new AgentRequestError('agent_error', t('opencode.noEvents'))),
        this.streamWaitMs,
      )
      timer.unref?.()
    })
    late.catch(() => {})
    let onClose: (() => void) | null = null
    const closed = new Promise<never>((_, reject) => {
      onClose = () => reject(new AgentRequestError('closed', 'OpenCode stopped'))
      if (this.stream.signal.aborted) onClose()
      else this.stream.signal.addEventListener('abort', onClose, { once: true })
    })
    closed.catch(() => {})
    let onAbort: (() => void) | null = null
    const aborted = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => reject(abortError(signal))
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
      : null
    aborted?.catch(() => {})
    const racers: Promise<void>[] = []
    if (aborted) racers.push(aborted)
    racers.push(this.up, closed, late)
    if (settled) racers.push(settled)
    return Promise.race(racers)
      .then(() => {
        if (signal?.aborted) throw abortError(signal)
        if (this.done) throw new AgentRequestError('closed', 'OpenCode stopped')
      })
      .finally(() => {
        if (timer) clearTimeout(timer)
        if (onClose) this.stream.signal.removeEventListener('abort', onClose)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      })
  }

  private sleepStream(ms: number): Promise<void> {
    if (this.done || this.exiting || this.stream.signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.stream.signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      this.stream.signal.addEventListener('abort', done, { once: true })
    })
  }

  private async listen(): Promise<void> {
    let attempt = 0
    while (!this.done && !this.exiting) {
      let opened = false
      let reading: Promise<void>
      try {
        reading = this.api.events((event) => {
          if (this.done) return
          const seenAt = this.seenAt
          this.seenAt = Date.now()
          if (event.type === 'server.connected') {
            opened = true
            attempt = 0
            this.connected(seenAt)
            return
          }
          try {
            this.onEvent(event)
          } catch (error) {
            this.hooks.log('error', `OpenCode event ${event.type}: ${(error as Error).message}`)
          }
        }, this.stream.signal)
      } catch (error) {
        if (!this.done && !this.exiting) {
          this.hooks.log('warn', `OpenCode's event stream dropped: ${(error as Error).message}`)
        }
        if (this.done || this.exiting) return
        const wait = RECONNECT_MS[Math.min(attempt++, RECONNECT_MS.length - 1)]!
        await this.sleepStream(wait)
        continue
      }
      this.streamRead = reading
      try {
        await reading
      } catch (error) {
        if (!this.done && !this.exiting) {
          this.hooks.log('warn', `OpenCode's event stream dropped: ${(error as Error).message}`)
        }
      } finally {
        if (this.streamRead === reading) this.streamRead = null
      }
      if (this.done || this.exiting) return
      if (opened) this.resetStreamUp()
      const wait = RECONNECT_MS[Math.min(attempt++, RECONNECT_MS.length - 1)]!
      await this.sleepStream(wait)
    }
  }

  /** The stream is open. One that opened before dropped after the event that came at `seenAt`. */
  private connected(seenAt: number): void {
    if (this.done) return
    const again = this.streamed
    this.streamed = true
    this.streamIsUp()
    if (!again) return
    this.refresh(null)
    for (const session of [...this.sessions.values()]) {
      if (!session.listed) void this.resync(session, seenAt - CLOCK_SLACK_MS)
    }
  }

  /**
   * Catches a session up after the stream dropped: what its latest messages hold, whether its
   * loop still runs, and the requests that wait for the user.
   */
  private async resync(session: Session, since: number): Promise<void> {
    const epochBefore = session.eventEpoch
    const turnBefore = session.turn
    try {
      const readInbox = async (): Promise<unknown[]> => {
        try {
          const answer = await this.api.request<{ data?: unknown[] }>(
            'GET',
            `/api/session/${session.id}/inbox`,
          )
          return Array.isArray(answer?.data) ? answer.data : []
        } catch (error) {
          if (error instanceof ServerError && error.status === 404) return []
          throw error
        }
      }
      const [messages, active, inbox] = await Promise.all([
        this.messages(session.id, true),
        this.api.request<{ data?: Record<string, unknown> }>('GET', '/api/session/active'),
        readInbox(),
      ])
      const replayed = this.gate.released(this.rootOf(session.id))
      if (replayed) await replayed
      if (this.done || this.sessions.get(session.id) !== session) return
      const turn = session.turn
      if (!session.hidden) {
        // Only what was not whole when the stream was last heard: the thread has the rest, some
        // of it under ids an earlier connection gave it.
        for (const message of messages) {
          const missed =
            message.type === 'assistant'
              ? (message.time?.completed ?? Infinity) >= since
              : message.type === 'compaction' &&
                (message.status === 'running' || (message.time?.created ?? 0) >= since)
          if (!missed) continue
          this.deliver(session.id, (ctx) => session.mapper.message(message, ctx, true))
        }
      }
      for (const message of messages) {
        if (message.type !== 'assistant' || session.counted.has(message.id)) continue
        if (!turn || (message.time?.created ?? 0) < turn.since - CLOCK_SLACK_MS) continue
        if (message.time?.completed === undefined) continue
        this.count(session, message.id, message.model ?? null, message.tokens)
        if (message.finish) turn.finish = message.finish
      }
      // 请求在途期间若已有实时 SSE 生命周期事件推进状态，保留消息补放但不再用旧快照覆写 turn 生命周期。
      if (session.eventEpoch !== epochBefore || session.turn !== turnBefore) return
      const runs = active?.data !== undefined && session.id in active.data
      const queued = inbox.length > 0
      if (runs) {
        if (!session.running) this.started(session)
        await this.waiting(session)
        return
      }
      if (queued) {
        if (session.running) {
          const idle = latestIdle(messages)
          session.midTurnInbox.clear()
          session.awaitingSubagents.clear()
          this.ended(session, idle?.outcome ?? 'succeeded', idle?.error)
        }
        if (!session.parentId && !session.hidden) this.beginOwnTurn(session)
        this.clearHandoff(session)
        return
      }
      if (session.running || (session.turn !== null && !session.sending)) {
        const idle = latestIdle(messages)
        // 服务端已确认既无活跃循环也无待处理 inbox，清空残留的跟踪集合后彻底收敛悬挂 turn。
        session.midTurnInbox.clear()
        session.awaitingSubagents.clear()
        this.ended(session, idle?.outcome ?? 'succeeded', idle?.error)
      }
      if (session.handoff && !session.sending) {
        session.awaitingSubagents.clear()
        this.clearHandoff(session)
      }
    } catch (error) {
      if (!this.done) {
        this.hooks.log(
          'warn',
          `Could not catch up on the OpenCode session ${session.id}: ${(error as Error).message}`,
        )
      }
    }
  }

  /** Asks the user again for what a session still waits on. */
  private async waiting(session: Session): Promise<void> {
    if (session.hidden) return
    try {
      const route = `/api/session/${session.id}`
      const [permissions, forms] = await Promise.all([
        this.api.request<{ data?: PermissionRequestInfo[] }>('GET', `${route}/permission`),
        this.api.request<{ data?: FormInfo[] }>('GET', `${route}/form`),
      ])
      if (this.done || this.sessions.get(session.id) !== session) return
      for (const request of permissions?.data ?? []) {
        if (!session.requests.has(request.id)) this.detached(this.ask(session, request))
      }
      for (const form of forms?.data ?? []) {
        if (!session.requests.has(form.id)) this.detached(this.fill(session, form))
      }
    } catch (error) {
      if (!this.done) {
        this.hooks.log(
          'warn',
          `Could not read what OpenCode waits for: ${(error as Error).message}`,
        )
      }
    }
  }

  private onEvent(event: ServerEvent): void {
    switch (event.type) {
      case 'model.updated':
      case 'agent.updated':
      case 'command.updated':
      case 'skill.updated':
      case 'provider.updated':
      case 'config.updated':
        this.refresh(event.location?.directory ?? null)
        return
    }
    const sessionId = sessionOf(event)
    if (!sessionId) return
    const created = event.type === 'session.created' ? event.data : undefined
    const parent = (created as EventData['session.created'] | undefined)?.parentID
    const handle = (): void => this.onSessionEvent(sessionId, event)
    if (!this.gate.keep(this.rootOf(parent ?? sessionId), handle)) handle()
  }

  private onSessionEvent(sessionId: string, event: ServerEvent): void {
    const data = <K extends EventType>(): EventData[K] => (event.data ?? {}) as EventData[K]
    if (event.type === 'session.created') this.created(data<'session.created'>())
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.hooks.traffic('in', event)
    switch (event.type as EventType) {
      case 'session.inbox.enqueued':
        session.eventEpoch++
        this.enqueued(session, data<'session.inbox.enqueued'>())
        return
      case 'session.inbox.delivered': {
        session.eventEpoch++
        const { inboxID } = data<'session.inbox.delivered'>()
        if (typeof inboxID === 'string') session.midTurnInbox.delete(inboxID)
        if (session.reports.delete(inboxID)) {
          if (session.turn) session.turn.answered = false
          this.deliver(session.id, {
            patches: [],
            effects: [{ kind: 'roundResumed', background: true }],
          })
        } else if (session.turn?.answered) {
          session.turn.answered = false
          this.deliver(session.id, {
            patches: [],
            effects: [{ kind: 'roundResumed', background: false }],
          })
        }
        return
      }
      case 'session.execution.started':
        session.eventEpoch++
        this.started(session)
        break
      case 'session.execution.succeeded':
        session.eventEpoch++
        this.ended(session, 'succeeded', undefined)
        break
      case 'session.execution.interrupted':
        session.eventEpoch++
        this.ended(session, 'interrupted', undefined)
        break
      case 'session.execution.failed':
        session.eventEpoch++
        this.ended(session, 'failed', data<'session.execution.failed'>().error)
        break
      case 'session.step.started': {
        if (session.turn) session.turn.answered = false
        const model = data<'session.step.started'>().model
        session.stepModel = model ? modelValue(model) : null
        // The context is the running model's, also for a subagent and after a switch.
        const known = model
          ? findModel(
              this.offers.get(this.folderKey(session.cwd))?.offer.models ?? [],
              modelValue(model),
            )
          : null
        session.mapper.window(known?.limit?.context ?? null)
        break
      }
      case 'session.step.ended': {
        const step = data<'session.step.ended'>()
        this.count(session, step.assistantMessageID, null, step.tokens)
        if (session.turn && step.finish) {
          session.turn.finish = step.finish
          session.turn.answered = step.finish === 'stop'
        }
        break
      }
      case 'session.step.failed': {
        const step = data<'session.step.failed'>()
        this.count(session, step.assistantMessageID, null, step.tokens)
        break
      }
      case 'session.model.selected': {
        const { model } = data<'session.model.selected'>()
        session.chosen = {
          ...session.chosen,
          model: {
            id: model.id,
            providerID: model.providerID,
            ...(model.variant && model.variant !== DEFAULT_EFFORT
              ? { variant: model.variant }
              : {}),
          },
        }
        this.publishConfig(session)
        break
      }
      case 'session.agent.selected':
        session.chosen = { ...session.chosen, agent: data<'session.agent.selected'>().agent }
        this.publishConfig(session)
        break
      case 'session.tool.progress':
        this.progress(session, data<'session.tool.progress'>())
        break
      case 'permission.asked':
        this.detached(this.ask(session, data<'permission.asked'>()))
        return
      case 'permission.replied':
        this.answered(session, data<'permission.replied'>().requestID)
        return
      case 'form.created':
        this.detached(this.fill(session, data<'form.created'>().form))
        return
      case 'form.replied':
      case 'form.cancelled':
        this.answered(session, data<'form.replied'>().id)
        return
      case 'session.deleted':
        this.forget(session.id)
        return
    }
    this.map(session, event)
  }

  private map(session: Session, event: ServerEvent): void {
    if (session.collected) {
      if (
        event.type === 'session.text.started' ||
        event.type === 'session.text.delta' ||
        event.type === 'session.text.ended' ||
        event.type === 'session.reasoning.started' ||
        event.type === 'session.reasoning.delta' ||
        event.type === 'session.reasoning.ended'
      ) {
        session.collectActivity?.()
      }
      if (event.type === 'session.text.ended') {
        const { text } = (event.data ?? {}) as EventData['session.text.ended']
        if (text) session.collected.push(text)
      }
      return
    }
    if (session.hidden) return
    const target = this.targets.get(session.id)
    if (!target) {
      this.hold(session.id, (ctx) => session.mapper.event(event, ctx))
      return
    }
    const output = session.mapper.event(event, target.context())
    if (output) target.apply(output)
  }

  /** A session OpenCode made under one Kettu has: a subagent's, which shows as its own session. */
  private created(data: EventData['session.created']): void {
    const parent = data.parentID ? this.sessions.get(data.parentID) : undefined
    if (!parent || parent.hidden || this.sessions.has(data.sessionID)) return
    const child = this.open(data.sessionID, parent.cwd, {}, parent.id)
    child.chosen = { ...parent.chosen }
    this.deliver(this.rootOf(parent.id), {
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: child.id,
          title: data.title ?? null,
          canCancel: true,
          state: { kind: 'running' },
        },
      ],
    })
  }

  /** A subagent call names the session it started, which then takes what the call says of it. */
  private progress(session: Session, data: EventData['session.tool.progress']): void {
    const childId = data.metadata?.sessionID
    if (typeof childId !== 'string' || !session.mapper.startsSubagent(data.id)) return
    if (this.sessions.get(childId)?.parentId !== session.id) return
    const agent = session.mapper.subagentAgent(data.id)
    if (!agent) return
    this.deliver(this.rootOf(session.id), {
      patches: [],
      effects: [{ kind: 'subagent', sessionId: childId, description: agent }],
    })
  }

  /** 开启一轮由 OpenCode 自身触发的 turn（如子代理回流），提前通知宿主保活并推进主窗口状态。 */
  private beginOwnTurn(session: Session): void {
    if (session.turn || session.hidden) return
    session.turn = this.turn(
      () => {},
      () => {},
      true,
    )
    this.ownTurn(session, session.turn)
    this.deliver(session.id, agentTurn('started'))
  }

  /**
   * OpenCode 往会话 inbox 入队待处理项（例如最后一个子代理完成后的 `<subagent>` synthetic 回流）：
   * 在 `session.execution.started` 到达前即开启 own turn，消除入队到启动之间的释放空窗。
   */
  private enqueued(session: Session, data: EventData['session.inbox.enqueued']): void {
    if (session.parentId || session.hidden) return
    if (reportsBackground(data.item?.type, data.item?.payload?.metadata)) {
      session.reports.add(data.inboxID)
    }
    const childId = data.item?.payload?.metadata?.childID
    if (typeof childId === 'string' && childId !== '') {
      if (session.awaitingSubagents.has(childId)) {
        session.awaitingSubagents.delete(childId)
      } else {
        session.reportedSubagents.add(childId)
      }
    }
    if (session.running) {
      if (typeof data.inboxID === 'string' && data.inboxID !== '') {
        session.midTurnInbox.add(data.inboxID)
      }
      return
    }
    this.beginOwnTurn(session)
    if (session.handoff) this.clearHandoff(session)
  }

  /**
   * 为子代理回流交接窗口挂载兜底定时器，返回是否首次进入交接态（需要向宿主发送 `backgroundRunning: true`）。
   */
  private armHandoff(session: Session): boolean {
    const entering = !session.handoff
    session.handoff = true
    if (session.handoffTimer) clearTimeout(session.handoffTimer)
    session.handoffTimer = setTimeout(() => {
      session.handoffTimer = null
      this.detached(this.settleHandoff(session))
    }, this.handoffMs)
    session.handoffTimer.unref?.()
    return entering
  }

  private holdHandoff(session: Session): void {
    if (this.armHandoff(session)) {
      this.deliver(session.id, backgroundRunning(true))
    }
  }

  private clearHandoff(session: Session, notify = true): void {
    if (session.handoffTimer) {
      clearTimeout(session.handoffTimer)
      session.handoffTimer = null
    }
    if (!session.handoff) return
    session.handoff = false
    if (notify && !this.done) {
      this.deliver(session.id, backgroundRunning(false))
    }
  }

  /** 交接窗口超时后向服务端核验 `/inbox` 与 `/active`，有待处理项则补唤醒，确无后续则安全释放保活。 */
  private async settleHandoff(session: Session): Promise<void> {
    if (this.done || this.sessions.get(session.id) !== session || !session.handoff) return
    if (session.running || session.turn) {
      this.clearHandoff(session)
      return
    }
    const epochBefore = session.eventEpoch
    try {
      const [inbox, active] = await Promise.all([
        this.api
          .request<{ data?: unknown[] }>('GET', `/api/session/${session.id}/inbox`)
          .catch(() => null),
        this.api
          .request<{ data?: Record<string, unknown> }>('GET', '/api/session/active')
          .catch(() => null),
      ])
      if (
        this.done ||
        this.sessions.get(session.id) !== session ||
        session.eventEpoch !== epochBefore ||
        !session.handoff
      ) {
        return
      }
      const runs = active?.data !== undefined && session.id in active.data
      const queued = (inbox?.data ?? []).length > 0
      if (runs) {
        this.started(session)
        await this.waiting(session)
        return
      }
      if (queued) {
        this.beginOwnTurn(session)
        this.clearHandoff(session)
        return
      }
    } catch {
      // 核验失败时释放交接保活，避免永久阻塞会话释放。
    }
    session.awaitingSubagents.clear()
    this.clearHandoff(session)
  }

  private started(session: Session): void {
    session.running = true
    session.spent = null
    session.midTurnInbox.clear()
    if (session.stopping) {
      session.stopping = false
      void this.api.request('POST', `/api/session/${session.id}/interrupt`).catch(() => {})
    }
    if (session.parentId) {
      const rootId = this.rootOf(session.id)
      const root = this.sessions.get(rootId)
      root?.awaitingSubagents.delete(session.id)
      root?.reportedSubagents.delete(session.id)
      this.deliver(rootId, {
        patches: [],
        effects: [{ kind: 'subagent', sessionId: session.id, state: { kind: 'running' } }],
      })
      return
    }
    this.beginOwnTurn(session)
    this.clearHandoff(session)
  }

  private ended(
    session: Session,
    outcome: 'succeeded' | 'failed' | 'interrupted',
    error: StructuredError | undefined,
  ): void {
    session.running = false
    session.stopping = false
    this.withdraw(session, 'The turn ended')
    if (session.parentId) {
      const rootId = this.rootOf(session.id)
      const root = this.sessions.get(rootId)
      const effects: MapperOutput['effects'] = []
      if (root && !root.hidden) {
        const alreadyReported = root.reportedSubagents.delete(session.id)
        if (!alreadyReported) {
          root.awaitingSubagents.add(session.id)
          // 在向宿主报告最后一个子代理变为空闲前先打开交接保活，消除子代理结束到 `<subagent>` 入队之间的 0ms 释放竞态。
          if (!root.running && !root.turn && this.armHandoff(root)) {
            effects.push({ kind: 'backgroundRunning', running: true, listed: false })
          }
        }
      }
      effects.push({
        kind: 'subagent',
        sessionId: session.id,
        state: {
          kind: 'idle',
          stopReason:
            outcome === 'interrupted' ? 'cancelled' : outcome === 'failed' ? 'error' : 'end_turn',
          error:
            outcome === 'failed'
              ? { message: error?.message || t('session.subagent.failed') }
              : null,
          tokens: session.spent,
        },
      })
      this.deliver(rootId, { patches: [], effects })
      session.spent = null
      return
    }
    const expectFollowUp =
      outcome === 'succeeded' &&
      !session.hidden &&
      (session.midTurnInbox.size > 0 || session.awaitingSubagents.size > 0)
    session.midTurnInbox.clear()
    if (expectFollowUp) {
      this.holdHandoff(session)
    } else {
      session.awaitingSubagents.clear()
      this.clearHandoff(session)
    }
    const turn = session.turn
    session.turn = null
    if (!turn) return
    if (outcome === 'failed') {
      turn.reject(turnError(error))
      return
    }
    const models: ModelTokens[] = [...turn.models].map(([model, tokens]) => ({ model, tokens }))
    turn.resolve({ stopReason: stopReason(outcome, turn.finish), tokens: turn.tokens, models })
  }

  /** Adds a request's tokens to the turn, once for each assistant message. */
  private count(
    session: Session,
    messageId: string,
    model: ModelRef | null,
    usage: Parameters<typeof tokenTotals>[0],
  ): void {
    const tokens = tokenTotals(usage)
    if (!tokens || session.counted.has(messageId)) return
    session.counted.add(messageId)
    if (session.parentId) {
      session.spent = addTokenTotals(session.spent, tokens)
      return
    }
    const turn = session.turn
    if (!turn) return
    turn.tokens = addTokenTotals(turn.tokens, tokens)
    const name = model ? modelValue(model) : session.stepModel
    if (name) turn.models.set(name, addTokenTotals(turn.models.get(name) ?? null, tokens))
  }

  private publishConfig(session: Session): void {
    if (session.hidden) return
    const known = this.offers.get(this.folderKey(session.cwd))?.offer
    if (!known) return
    this.deliver(session.id, {
      patches: [{ op: 'session.update', changes: { config: this.config(session, known) } }],
      effects: [],
    })
  }

  private deliver(sessionId: string, output: MapperOutput | Deferred): void {
    const map: Deferred = typeof output === 'function' ? output : () => output
    const target = this.targets.get(sessionId)
    if (!target) {
      this.hold(sessionId, map)
      return
    }
    const mapped = map(target.context())
    if (mapped) target.apply(mapped)
  }

  /** Keeps what a session without a target got, as a subagent's first events, for when it has one. */
  private hold(sessionId: string, map: Deferred): void {
    if (this.unregistered.has(sessionId) || this.pendingCount >= PENDING_EVENTS) return
    const list = this.pending.get(sessionId) ?? []
    list.push(map)
    this.pending.set(sessionId, list)
    this.pendingCount++
  }

  // What OpenCode asks.

  /** Takes back the cards of requests that no longer wait: answered elsewhere, or their turn over. */
  private withdraw(session: Session, reason: string): void {
    for (const abort of session.requests.values()) abort.abort(new Error(reason))
    session.requests.clear()
  }

  private answered(session: Session, requestId: string): void {
    session.requests.get(requestId)?.abort(new Error('Answered elsewhere'))
    session.requests.delete(requestId)
  }

  private async ask(session: Session, request: PermissionRequestInfo): Promise<void> {
    const route = `/api/session/${session.id}/permission/${request.id}/reply`
    const target = this.targets.get(session.id)
    if (!target || session.hidden) {
      // Never approve without the user: nobody can answer for a session no thread shows.
      this.hooks.log('warn', `Permission request for a session without a thread: ${session.id}`)
      await this.api.request('POST', route, { decision: 'reject' }).catch(() => {})
      return
    }
    const ctx = target.context()
    const { callId, output } = session.mapper.asked(request, ctx)
    const entryId = toolEntryId(ctx, callId)
    const saved = (request.save ?? []).filter((pattern) => pattern !== '')
    const options: PermissionOption[] = [
      { id: OPTION.allow, name: t('permission.allowOnce'), kind: 'allow_once' },
      ...(saved.length > 0 && !saved.some((pattern) => unsafeSavedPattern(request.action, pattern))
        ? [
            {
              id: OPTION.always,
              name: t('permission.allowAlways', {
                changes: saved
                  .map((pattern) => `\`${pattern}\``)
                  .join(t('permission.listSeparator')),
              }),
              kind: 'allow_always' as const,
            },
          ]
        : []),
      { id: OPTION.reject, name: t('dsh.permission.reject'), kind: 'reject_once' },
    ]
    const abort = new AbortController()
    session.requests.set(request.id, abort)
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(
        { toolCallId: callId, toolEntryId: entryId, output, options },
        abort.signal,
      )
    } catch {
      return
    } finally {
      if (session.requests.get(request.id) === abort) session.requests.delete(request.id)
    }
    if (abort.signal.aborted || this.done || this.sessions.get(session.id) !== session) return
    const picked = optionAnswer(answer)
    const decision =
      picked === 'cancelled' || picked.optionId === OPTION.reject
        ? 'reject'
        : picked.optionId === OPTION.always
          ? 'always'
          : 'once'
    const note = picked !== 'cancelled' && decision === 'reject' ? picked.note?.trim() : undefined
    try {
      await this.call('POST', route, { decision, ...(note ? { message: note } : {}) })
    } catch (error) {
      this.hooks.log('warn', `OpenCode did not take the answer: ${(error as Error).message}`)
      return
    }
    const current = this.targets.get(session.id)
    if (current)
      current.apply(session.mapper.settle(callId, decision !== 'reject', current.context()))
  }

  private async fill(session: Session, form: FormInfo): Promise<void> {
    const route = `/api/session/${session.id}/form/${form.id}`
    const cancel = (): Promise<unknown> => this.api.request('DELETE', route).catch(() => {})
    const target = this.targets.get(session.id)
    const questions = formQuestions(form)
    const elicitation = questions ? null : formElicitation(form)
    if (!target || session.hidden || (!questions && !elicitation)) {
      if (target && !session.hidden) this.hooks.ignored(session.id, `form ${form.title}`)
      await cancel()
      return
    }
    const toolId = form.metadata?.tool?.id
    const callId = toolId ?? form.id
    const ctx = target.context()
    const output: MapperOutput = toolId
      ? { patches: [], effects: [] }
      : session.mapper.formRow(form.id, form.title, ctx)
    const entryId = toolEntryId(ctx, callId)
    const first = questions?.[0]
    const options: PermissionOption[] = questions
      ? [
          ...(first?.options ?? []).map((option, index) => ({
            id: `answer:${index}`,
            name: option.label,
            kind: 'allow_once' as const,
            ...(option.description ? { description: option.description } : {}),
          })),
          { id: OPTION.other, name: t('question.other'), kind: 'reject_once' as const },
        ]
      : elicitation?.kind === 'url'
        ? [
            { id: OPTION.allow, name: t('elicitation.open'), kind: 'allow_once' },
            { id: OPTION.reject, name: t('elicitation.decline'), kind: 'reject_once' },
          ]
        : [
            { id: OPTION.allow, name: t('elicitation.submit'), kind: 'allow_once' },
            { id: OPTION.reject, name: t('elicitation.decline'), kind: 'reject_once' },
          ]
    const abort = new AbortController()
    session.requests.set(form.id, abort)
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(
        {
          toolCallId: callId,
          toolEntryId: entryId,
          output,
          options,
          ...(questions ? { questions } : {}),
          ...(elicitation ? { elicitation } : {}),
        },
        abort.signal,
      )
    } catch {
      return
    } finally {
      if (session.requests.get(form.id) === abort) session.requests.delete(form.id)
    }
    if (abort.signal.aborted || this.done || this.sessions.get(session.id) !== session) return
    let given: FormAnswer | null
    if (questions) given = questionAnswer(form, answer)
    else if (answer !== 'cancelled' && 'values' in answer) given = answer.values
    else if (
      elicitation?.kind === 'url' &&
      answer !== 'cancelled' &&
      'optionId' in answer &&
      answer.optionId === OPTION.allow
    ) {
      given = {}
    } else given = null
    let sent = false
    if (given) {
      try {
        await this.call('POST', `${route}/reply`, { answer: given })
        sent = true
      } catch (error) {
        this.hooks.log('warn', `OpenCode did not take the answer: ${(error as Error).message}`)
      }
    }
    if (!sent) await cancel()
    if (toolId) return
    const current = this.targets.get(session.id)
    if (current) current.apply(session.mapper.settle(callId, sent, current.context()))
  }

  // Helpers.

  /** Lets work nobody waits for fail quietly: once the connection closed, its requests all do. */
  private detached(work: Promise<unknown>): void {
    work.catch((error: unknown) => {
      if (!this.done) this.hooks.log('warn', (error as Error)?.message ?? String(error))
    })
  }

  /** The open session `sessionId` names; one that only lists options takes no turn. */
  private require(sessionId: string, listed = false): Session {
    if (this.done) throw new AgentRequestError('closed', 'OpenCode stopped')
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.noSession', { id: sessionId }),
        NOT_FOUND,
      )
    }
    if (session.listed && !listed) {
      throw new AgentRequestError('agent_error', 'This session only lists options')
    }
    return session
  }
}
