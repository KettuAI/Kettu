// DeepSeek Harness through its SDK interface: one `dsh --profile sdk` process per open session,
// spoken to over newline-delimited JSON-RPC on its stdio. The wire can neither stop a turn nor close
// a session, and fixes the model at `initialize`, so Stop and a change of model end the session's
// process, and the next prompt starts another that resumes the session. The wire lists no models,
// so the menus show the list dsh gives in its ACP mode, read in a process of its own.

import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { carriedEffort } from '@shared/effort'
import { redactLogText } from '@shared/log/process-log'
import type { ConfigOption, QuestionAnswer, StopReason, TokenTotals } from '@shared/thread'
import {
  AgentRequestError,
  optionAnswer,
  type AgentConnection,
  type AgentInit,
  type CollectOptions,
  type ConnectionHooks,
  type ListedSession,
  type OpenedSession,
  type PermissionAnswer,
  type PromptBlock,
  type PromptResult,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
} from '../connection'
import { messageStream, RpcClosed, RpcError, RpcPeer } from '../codex/rpc'
import type { HostedContext } from '../driver'
import { stripAnsi } from '../exit-reason'
import { t } from '../i18n'
import {
  addTokenTotals,
  toolEntryId,
  type MapperContext,
  type MapperOutput,
  type SubagentState,
} from '../session-updates'
import {
  catalogSkillsFromEvent,
  commandList,
  parseQueryCommand,
  queryContentBlocks,
  scanDshSkills,
  supportsDshQuery,
  type DshCommand,
  type DshSkill,
} from './commands'
import { settleDshJobsOnExit, stopDshJob, type DshJobOptions } from './background-jobs'
import { SessionMapper, tokenTotals } from './mapper'
import {
  CONFIG,
  DEFAULT_LEVEL,
  DEFAULT_PRESET,
  choiceOf,
  configOptions,
  isMode,
  listedModelChoices,
  modeCommands,
  modelChoices,
  startChoice,
  type ModelChoice,
} from './options'
import type {
  ApprovalOutcome,
  ApprovalRequestParams,
  CommandResult,
  EventData,
  LlmFailure,
  PromptContent,
  QueryResult,
  QuestionRequest,
  QuestionResult,
  SessionEvent,
  SessionEventNotification,
  SessionQueryCompletedNotification,
  SessionStatusNotification,
  SubagentFinishedNotification,
  SubagentStartedNotification,
} from './protocol'
import { credentialsStamp, dshHome, readProvider, routeAccount, type Provider } from './credentials'
import { listingRows, readListing, type ListedModel } from './listing'
import {
  defaultProviderEffort,
  mcpPatch,
  normalizeProviderEfforts,
  presetPatch,
  providerPatch,
  serverName,
} from './patch'
import { clearDshRuntimeWarnings, recordDshRuntimeStderr } from './plugins'
import {
  DSH_SDK_PRESET_PROFILE,
  DSH_SDK_PROFILE,
  DshPresetRoster,
  dshProfileForVersion,
  type DshSdkProfile,
} from './presets'
import { NO_ROUTES, readRoutes, type Routes } from './routes'
import { extractDshStderrDetail, STDERR_TAIL_LIMIT } from './stderr'

export { mcpPatch, presetPatch, providerPatch, serverName }

const PENDING_EVENTS = 2_000
const INITIALIZE_TIMEOUT_MS = 60_000
const SHUTDOWN_WAIT_MS = 5_000
/** Grace window for a real dsh child to exit via HostedRun's tree stop before direct kill fallback. */
const STOP_GRACE_MS = 2_500
/** Wait after direct SIGTERM/SIGKILL fallback before escalating or warning on a wedged child. */
const STOP_KILL_WAIT_MS = 3_000
/** Bounded backoff retries for transient OS write-lock release lag right after a prior exit. */
const WRITE_HANDLE_RETRY_MS = [100, 250, 500] as const
/** Bounded wait for final stderr bytes after a real dsh child exits during startup. */
const STARTUP_STDERR_FLUSH_MS = 100
/** How long dsh's list of its models is kept, as dsh keeps what DeepSeek publishes. */
const LISTING_MAX_AGE_MS = 600_000
/** When a listing that gave no answer is tried again. */
const LISTING_RETRY_MS = 60_000
/** How long a session waits for a listing that is still being read. */
const LISTING_WAIT_MS = 20_000

/**
 * The last list read for each dsh home, which outlives the agent's connection: a listing starts
 * dsh once more, so an agent that starts again shows the last list while it reads the next.
 */
const LISTINGS = new Map<string, { listed: ListedModel[]; home: string; due: number }>()
/** The temporary folder of each listing process, and how old a leftover one is removed. */
const LISTING_PREFIX = 'kettu-dsh-models-'
const STALE_LISTING_MS = 24 * 60 * 60_000
let staleRemoved = false

/**
 * Removes listing folders a day old or older, left by a host that quit while dsh still ran; once
 * per run, since a listing removes its own.
 */
async function removeStaleListings(): Promise<void> {
  if (staleRemoved) return
  staleRemoved = true
  const tmp = os.tmpdir()
  const names = await readdir(tmp).catch(() => [])
  const now = Date.now()
  for (const name of names) {
    if (!name.startsWith(LISTING_PREFIX)) continue
    const folder = path.join(tmp, name)
    const info = await stat(folder).catch(() => null)
    if (!info?.isDirectory() || now - info.mtimeMs < STALE_LISTING_MS) continue
    await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}
const NOT_FOUND = /not found/i
const ALREADY_OWNED = /already owned by an active write handle/i
const UNKNOWN_METHOD_RE = /\b(?:unknown|unsupported)\b[^:\r\n]*\bmethod\b/i
const AUTH_CODES = new Set([
  'AUTH',
  'UNAUTHORIZED',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
])
const OPTION = { allow: 'allow-once', reject: 'reject', approve: 'approve', keep: 'keep' }
/** An option id answering a question's choice, as a client without the card's questions sends. */
const ANSWER = /^answer:(\d+)$/
const OTHER_ANSWER = 'other'

interface Turn {
  proc: Proc
  resolve(result: PromptResult): void
  reject(error: Error): void
  tokens: TokenTotals | null
  model: string | null
  /** Started by dsh itself between Kettu's turns, such as when a subagent's result came back. */
  own: boolean
  /** Whether visible assistant content, media, or tool/subagent activity occurred in this turn. */
  hasOutput: boolean
  /** Whether the model emitted reasoning blocks during this turn. */
  sawReasoning: boolean
  /** Most recent structured upstream failure observed during this turn (e.g. `llm/retry`). */
  lastFailure?: LlmFailure
  /** Bounded tail of stderr emitted by `proc` while this turn was active. */
  stderr: string
  /** Canonical command name when dispatched through `session/query`. */
  command?: DshCommand
  /** Active `session/query` command id awaiting `session.query.completed`. */
  commandId?: string
  /** Immediate command result returned by `session/query` before completion arrives. */
  commandResult?: CommandResult
  /** Whether a compaction event was observed during this turn. */
  sawCompaction?: boolean
  /** Whether a model turn started during this command query. */
  sawTurn?: boolean
  /** Turn failure observed before `session.query.completed` settled the command. */
  lastError?: Error
  /** `turn/end` reason if it arrived before a fallback `session/query` response returned. */
  earlyEnd?: EventData['turn/end']['reason']
  /** Whether a `turn/end` arrived before a fallback `session/query` response returned. */
  sawEarlyEnd?: boolean
  /** Raw `turn/end` data paired with `earlyEnd`. */
  earlyEndData?: unknown
  /** Whether this turn already settled as cancelled. */
  cancelled?: boolean
}

interface Proc {
  child: ChildProcess
  rpc: RpcPeer
  ready: Promise<void>
  /** Signals HostedRun to stop this child's full process tree (EOF, then taskkill / SIGTERM->SIGKILL). */
  stopAbort: AbortController
  /** Resolves once the underlying child process has exited and released its OS write locks. */
  exited: Promise<void>
  startedAt: number
  /** True once the underlying child process has exited or failed to spawn. */
  hasExited: boolean
  /** The `--patch` file with the home's model routes and the session's MCP servers. */
  folder: string | null
  /** 临时 `--patch` 目录清理任务（幂等，供 stop 等待彻底删除）。 */
  cleanup?: Promise<void>
  stopping: boolean
  /** Shared in-flight stop promise so concurrent stop callers wait for actual child exit. */
  stopPromise: Promise<void> | null
  /** The user stopped this process's turn; its exit resolves as cancelled. */
  cancelling: boolean
  /** Questions waiting for the user initiated by this process, by dsh's request id. */
  questions: Map<string, AbortController>
  /** Open approval callbacks initiated by this process. */
  openApprovals: number
  /** `session.query.completed` notices buffered for this process ahead of their response. */
  completedQueries: Map<string, SessionQueryCompletedNotification>
  /** Bounded tail of pre-turn startup stderr, cleared once a turn produces output. */
  startupStderr: string
  /** True once `child.stderr` has ended or closed (or when no stderr stream exists). */
  stderrEnded: boolean
  /** Resolves once `child.stderr` has drained and closed. */
  stderrDrained: Promise<void>
  /** Whether at least one turn has started on this process. */
  hadTurn: boolean
  /** Whether at least one turn has produced output on this process. */
  hadCompletedTurn: boolean
  /** Detaches the process stderr listener on exit. */
  offStderr?: () => void
}

interface PendingPrompt {
  cancelled: boolean
  cancel(): void
}

interface Session {
  id: string
  cwd: string
  options: SessionOptions
  mapper: SessionMapper
  proc: Proc | null
  /** Shared in-flight cold startup handle so concurrent `ready()` calls spawn one process. */
  starting: { promise: Promise<Proc>; abort: AbortController; aborted: boolean } | null
  /** True once `closeSession()` or `close()` retired this session. */
  closed: boolean
  /** dsh has the session on disk, so a new process resumes it rather than starting one. */
  persisted: boolean
  /** A model choice's value, and the level it runs at; null for a model without levels. */
  model: string
  effort: string | null
  preset: string
  plan: boolean
  /** Selected DSH 0.4+ agent preset id (`standard`, `ptc`, custom id, etc.); null on < 0.4. */
  agentPreset: string | null
  /** True once a turn/query started or a resumed session carries a recorded preset. */
  agentPresetLocked: boolean
  turn: Turn | null
  /** Prompt awaiting `ready()`, so `cancel()` aborts dispatch before `session.turn` exists. */
  pendingPrompt: PendingPrompt | null
  /** Local filesystem skills discovered from DSH's project and user skill roots. */
  diskSkills: DshSkill[]
  /** Local filesystem skill names explicitly marked `user-invocable: false`. */
  nonUserInvocable: Set<string>
  /** Skills reported by DSH's runtime `skill-catalog` message event. */
  catalogSkills: DshSkill[]
  /** Serialized last emitted slash-command list for deduplication. */
  commandsKey: string | null
}

type Deferred = (ctx: MapperContext) => MapperOutput | null

interface Child {
  rootId: string
  mapper: SessionMapper
}

/** Whether a JSON-RPC error reports that the SDK runtime lacks `method` (e.g. pre-0.2.2 `dsh`). */
function isUnknownMethodError(error: unknown, method: string): error is RpcError {
  if (!(error instanceof RpcError)) return false
  if (error.code === -32601) return true
  return (
    UNKNOWN_METHOD_RE.test(error.message) &&
    error.message.toLowerCase().includes(method.toLowerCase())
  )
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Extracts a structured failure from an event, notification, or prompt result payload. */
function extractFailure(raw: unknown, depth = 0): LlmFailure | null {
  if (depth > 3 || raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const message = stripAnsi(raw).trim()
    return message ? { message, code: 'UNKNOWN' } : null
  }
  const obj = asRecord(raw)
  if (!obj) return null
  const rawMessage =
    typeof obj.message === 'string'
      ? obj.message
      : typeof obj.reason === 'string'
        ? obj.reason
        : typeof obj.detail === 'string'
          ? obj.detail
          : ''
  const outerMessage = stripAnsi(rawMessage).trim()
  const outerCode = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : 'UNKNOWN'
  const outerStatus =
    typeof obj.status === 'number' && Number.isFinite(obj.status)
      ? obj.status
      : typeof obj.statusCode === 'number' && Number.isFinite(obj.statusCode)
        ? obj.statusCode
        : undefined
  const nested =
    (obj.failure !== undefined && obj.failure !== false
      ? extractFailure(obj.failure, depth + 1)
      : null) ??
    (obj.error !== undefined && obj.error !== false && obj.error !== true
      ? extractFailure(obj.error, depth + 1)
      : null)
  if (nested) {
    const message = nested.message || outerMessage
    const code = nested.code !== 'UNKNOWN' ? nested.code : outerCode
    const status = nested.status ?? outerStatus
    return {
      message,
      code,
      ...(status !== undefined ? { status } : {}),
    }
  }
  if (!outerMessage && outerCode === 'UNKNOWN' && outerStatus === undefined) return null
  return {
    message: outerMessage,
    code: outerCode,
    ...(outerStatus !== undefined ? { status: outerStatus } : {}),
  }
}

/** Extracts an explicit error payload returned inside a resolved `session/prompt` response. */
function extractPromptResultFailure(raw: unknown): LlmFailure | null {
  const obj = asRecord(raw)
  if (!obj) return null
  const explicitError =
    obj.ok === false ||
    obj.status === 'error' ||
    obj.status === 'failed' ||
    obj.kind === 'error' ||
    (obj.error !== undefined && obj.error !== null && obj.error !== false && obj.error !== '') ||
    (obj.failure !== undefined && obj.failure !== null && obj.failure !== false)
  if (!explicitError) return null
  return (
    extractFailure(obj.failure ?? obj.error ?? obj) ?? {
      message: t('notice.turnFailed'),
      code: 'UNKNOWN',
    }
  )
}

/** Inspects assistant message blocks for visible output/tool calls vs reasoning-only content. */
function inspectAssistantContent(blocks: unknown): {
  hasOutput: boolean
  hasReasoning: boolean
} {
  if (!Array.isArray(blocks)) return { hasOutput: false, hasReasoning: false }
  let hasOutput = false
  let hasReasoning = false
  for (const block of blocks) {
    const item = asRecord(block)
    if (!item || typeof item.type !== 'string') continue
    if (item.type === 'text') {
      if (typeof item.text === 'string' && item.text.trim() !== '') hasOutput = true
    } else if (item.type === 'reasoning') {
      if (typeof item.text === 'string' && item.text.trim() !== '') hasReasoning = true
    } else if (
      item.type === 'image' ||
      item.type === 'file' ||
      item.type === 'audio' ||
      item.type === 'tool-call'
    ) {
      hasOutput = true
    }
  }
  return { hasOutput, hasReasoning }
}

/** A dsh failure as Kettu's error: a sign-in it needs, or the provider's own refusal. */
export function turnError(error: { message: string; code: string; status?: number }): Error {
  const message =
    error.message.trim() ||
    (error.code && error.code !== 'UNKNOWN'
      ? error.code
      : error.status !== undefined
        ? `HTTP ${error.status}`
        : t('notice.turnFailed'))
  if (error.status === 401 || AUTH_CODES.has(error.code)) {
    return new AgentRequestError('auth_required', message)
  }
  return new AgentRequestError('agent_error', message, null, {
    code: error.code,
    ...(error.status !== undefined ? { status: error.status } : {}),
  })
}

/** Kettu's prompt as dsh's content: text, images and links, in order. */
export function promptContent(
  blocks: readonly PromptBlock[],
  platform: NodeJS.Platform = process.platform,
): PromptContent[] {
  const content: PromptContent[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        content.push({ type: 'text', text: block.text })
        break
      case 'image':
        content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
        break
      case 'resource_link':
        // dsh opens a path with its own tools; a link reads as one in the message.
        content.push({ type: 'text', text: `@${fileOf(block.uri, platform)}` })
        break
      case 'audio':
        if (block.uri) content.push({ type: 'text', text: fileOf(block.uri, platform) })
        break
      case 'resource':
        content.push({
          type: 'text',
          text:
            'text' in block.resource
              ? `<file path="${fileOf(block.resource.uri, platform)}">\n${block.resource.text}\n</file>`
              : fileOf(block.resource.uri, platform),
        })
        break
    }
  }
  return content
}

function fileOf(uri: string, platform: NodeJS.Platform = process.platform): string {
  if (!/^file:\/\//i.test(uri)) return uri
  try {
    return fileURLToPath(uri, { windows: platform === 'win32' })
  } catch {
    return uri
  }
}

function stopReason(reason: EventData['turn/end']['reason'] | undefined): StopReason {
  switch (reason?.kind) {
    case 'aborted':
    case 'interrupted':
      return 'cancelled'
    case 'max-tokens':
      return 'max_tokens'
    case 'blocked':
      return 'refusal'
    default:
      return (reason as { kind?: string } | undefined)?.kind === 'refusal' ? 'refusal' : 'end_turn'
  }
}

function queryStopReason(reason: string | undefined): StopReason {
  switch (reason) {
    case 'aborted':
    case 'interrupted':
      return 'cancelled'
    case 'max-tokens':
      return 'max_tokens'
    case 'blocked':
    case 'refusal':
      return 'refusal'
    default:
      return 'end_turn'
  }
}

/** The plan card's answer as dsh's: Approve, or Keep planning with what to change. */
export function planAnswer(
  question: { id: string; options?: { label: string }[] },
  approve: string,
  answer: { optionId: string; note?: string } | null,
): QuestionResult {
  if (answer === null) return { cancelled: true }
  if (answer.optionId === OPTION.approve)
    return { answers: [{ id: question.id, selected: [approve] }] }
  const keep = question.options?.find((option) => option.label !== approve)?.label
  return {
    answers: [
      {
        id: question.id,
        selected: keep ? [keep] : [],
        ...(answer.note ? { custom: answer.note } : {}),
      },
    ],
  }
}

/** The question card's answers as dsh's: every question once, by its own id. */
export function questionResult(request: QuestionRequest, answer: PermissionAnswer): QuestionResult {
  if (answer === 'cancelled' || 'values' in answer || 'unsupported' in answer)
    return { cancelled: true }
  const { questions } = request
  if ('optionId' in answer) {
    const first = questions[0]
    const chosen = ANSWER.exec(answer.optionId)
    const label = chosen ? first?.options?.[Number(chosen[1])]?.label : undefined
    if (!first || !label) return { cancelled: true }
    return {
      answers: questions.map((question) => ({
        id: question.id,
        selected: question === first ? [label] : [],
      })),
    }
  }
  const byIndex = new Map<number, QuestionAnswer>(answer.answers.map((a) => [a.question, a]))
  return {
    answers: questions.map((question, index) => {
      const given = byIndex.get(index)
      const labels = (question.options ?? []).map((option) => option.label)
      const selected = given ? given.choices.flatMap((choice) => labels[choice] ?? []) : []
      const custom = given?.text?.trim()
      return { id: question.id, selected, ...(custom ? { custom } : {}) }
    }),
  }
}

export class DshConnection implements AgentConnection {
  readonly closed: Promise<void>
  private resolveClosed!: () => void
  private done = false
  private version: string | null = null
  private profile: DshSdkProfile = DSH_SDK_PROFILE
  /**
   * Whether the runtime supports `session/query` (introduced in `0.2.2-alpha.3`). Starts from the
   * detected version (optimistic when unknown) and latches false if `session/query` is rejected as
   * an unknown runtime method.
   */
  private querySupported = true
  private readonly presets: DshPresetRoster
  private readonly sessions = new Map<string, Session>()
  /** In-flight process teardowns and superseded startups keyed by session id. */
  private readonly sessionTeardowns = new Map<string, Set<Promise<void>>>()
  private readonly children = new Map<string, Child>()
  private readonly targets = new Map<string, SessionTarget>()
  private readonly pending = new Map<string, Deferred[]>()
  private readonly unregistered = new Set<string>()
  private pendingCount = 0
  /** The home's model routes and DeepSeek sign-in as last read, and the models they give. */
  private routes: Routes = NO_ROUTES
  private signedIn: Provider | null = null
  private models: ModelChoice[] = modelChoices(NO_ROUTES, null)
  private reported: string | null = null
  /** dsh's own list of its models; null until one was read. */
  private listed: ListedModel[] | null = null
  /** Most recent diagnostic when listing models failed unexpectedly. */
  private listingError: string | null = null
  /** What of the home the last listing was started for, and when the next one is due. */
  private listedFor: string | null = null
  private listedDue = 0
  private listing: Promise<void> | null = null
  /** A listing ended, with a list or without: only then is a home known to offer no model. */
  private settled = false
  private readonly stopListing = new AbortController()

  constructor(
    private readonly context: HostedContext,
    private readonly jobs?: DshJobOptions,
  ) {
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve))
    this.version = context.cliVersion ?? null
    this.profile = dshProfileForVersion(this.version)
    this.querySupported = supportsDshQuery(this.version)
    this.presets = new DshPresetRoster({
      spawnDump: (profile, folder, stop) =>
        this.context.spawn({
          command: this.context.spec.command,
          args: [...this.context.spec.args, '--profile', profile, '--dump-config'],
          cwd: folder,
          env: { ...this.context.env, ...this.context.spec.env },
          signal: stop,
        }),
      signal: this.stopListing.signal,
      isDone: () => this.done,
      onStderr: (folder, stderr) => recordDshRuntimeStderr(folder, stderr),
      onChange: () => {
        for (const session of this.sessions.values()) {
          if (this.targets.has(session.id)) this.config(session)
        }
      },
    })
  }

  get isClosed(): boolean {
    return this.done
  }

  /** Whether the runtime supports native `/compact` via `session/query`. */
  get supportsCompact(): boolean {
    return this.querySupported
  }

  get hiddenSessions(): boolean {
    return false
  }

  /** dsh 0.2.2-rc.5 runs MCP tools without asking in every mode, read-only included. */
  get allowsKettuTools(): boolean {
    return true
  }

  // A session that is only opened starts no process, so dsh never hears of it.
  get unpromptedSessions(): boolean {
    return true
  }

  private get hooks(): ConnectionHooks {
    return this.context.hooks
  }

  close(): void {
    if (this.done) return
    this.done = true
    this.stopListing.abort()
    for (const session of this.sessions.values()) {
      session.closed = true
      session.pendingPrompt = null
      session.turn?.reject(new AgentRequestError('closed', 'DeepSeek Harness stopped'))
      session.turn = null
      void this.stopSessionProcess(session, { waitStarting: false })
    }
    this.resolveClosed()
  }

  /** The bin of the installed package, which the launch runs with Node.js. */
  private get entry(): string | null {
    const args = this.context.spec.args
    return args.length > 0 ? args[args.length - 1]! : null
  }

  async initialize(): Promise<AgentInit> {
    const entry = this.entry
    // The user's own dsh runs without an entry, and said its version as it was detected.
    this.version = this.context.cliVersion ?? null
    if (entry) {
      try {
        const manifest = JSON.parse(
          await readFile(path.join(path.dirname(entry), '..', 'package.json'), 'utf8'),
        ) as { version?: unknown }
        if (typeof manifest.version === 'string') this.version = manifest.version
      } catch {
        // The version is only shown.
      }
    }
    this.profile = dshProfileForVersion(this.version)
    this.querySupported = supportsDshQuery(this.version)
    await this.refresh()
    return {
      name: 'DeepSeek Harness',
      version: this.version,
      capabilities: {
        loadSession: false,
        listSessions: false,
        resumeSession: true,
        closeSession: true,
        deleteSession: false,
        forkSession: false,
        forkAtMessage: false,
        ownTitles: null,
        logout: false,
        steering: false,
        mcpHttp: true,
        mcpSse: false,
        mcpStdio: true,
        prompt: { image: true, audio: false, embeddedContext: true },
      },
      // Its account sign-in needs its web server for the callback, which the SDK runs without.
      authMethods: [
        {
          id: 'dsh-web',
          name: t('dsh.auth.account'),
          description: t('dsh.auth.accountDescription'),
          type: 'terminal',
          args: ['web'],
          env: {},
        },
      ],
      raw: { version: this.version },
    }
  }

  /**
   * Reads the home again: its routes change in dsh's own pages and its sign-in in a terminal,
   * neither of which tells Kettu.
   */
  private async refresh(): Promise<void> {
    const { env } = this.context
    const folder = dshHome(env)
    const [routes, signedIn, stamp] = await Promise.all([
      readRoutes(folder, this.profile),
      readProvider(env),
      credentialsStamp(env),
    ])
    this.routes = routes
    this.signedIn = signedIn
    // What dsh lists follows its routes and the keys it holds for them.
    const home = `${signedIn}\n${stamp}\n${routes.yaml}`
    const kept = LISTINGS.get(folder)
    if (this.listed === null && kept) {
      this.listed = kept.listed
      this.listedFor = kept.home
      this.listedDue = kept.due
      this.settled = true
    }
    if (!this.listing && !this.done && (home !== this.listedFor || Date.now() >= this.listedDue)) {
      this.listedFor = home
      this.listing = this.list(folder, home)
        .catch(() => {
          this.settled = true
          this.listedDue = Date.now() + LISTING_RETRY_MS
          this.apply()
        })
        .finally(() => {
          this.listing = null
        })
    }
    await this.presets.refresh(this.profile, folder, false)
    this.apply()
  }

  /**
   * Reads dsh's own list in a process of its own, which gets the home's routes as a session's
   * process does and keeps its session in a folder of Kettu's.
   */
  private async list(folder: string, home: string): Promise<void> {
    const { spec, env } = this.context
    void removeStaleListings()
    const own = await mkdtemp(path.join(os.tmpdir(), LISTING_PREFIX))
    let listed: ListedModel[] | null
    let listingError: string | null
    let exited: Promise<void> = Promise.resolve()
    try {
      const file = path.join(own, 'kettu.patch.yml')
      await writeFile(file, `${this.routes.yaml}${listingRows(own)}`, { mode: 0o600 })
      const listing = await readListing({
        cwd: own,
        signal: this.stopListing.signal,
        spawn: (stop) =>
          this.context.spawn({
            command: spec.command,
            args: [...spec.args, '--profile', 'acp', '--patch', file],
            cwd: own,
            env: { ...env, ...spec.env },
            signal: stop,
          }),
      }).catch(() => null)
      listed = listing?.models ?? null
      listingError = listing?.error ?? null
      exited = listing?.exited ?? exited
    } finally {
      // dsh still writes to the folder as it exits, so it goes once dsh has, in the background.
      void exited.then(() => rm(own, { recursive: true, force: true })).catch(() => {})
    }
    this.settled = true
    this.listedDue = Date.now() + (listed ? LISTING_MAX_AGE_MS : LISTING_RETRY_MS)
    if (this.done) return
    if (listed) {
      this.listed = listed
      this.listingError = null
      LISTINGS.set(folder, { listed, home, due: this.listedDue })
    } else if (!this.stopListing.signal.aborted) {
      this.listingError = listingError
      if (listingError) {
        this.hooks.log('warn', `DeepSeek Harness model listing failed: ${listingError}`)
      }
    }
    const before = JSON.stringify(this.models)
    this.apply()
    if (JSON.stringify(this.models) === before) return
    for (const session of this.sessions.values()) {
      if (this.targets.has(session.id)) this.config(session)
    }
  }

  /** Waits a while for a listing that is being read, so what follows goes by dsh's own list. */
  private async listSoon(signal?: AbortSignal): Promise<void> {
    if (!this.listing || signal?.aborted) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | null = null
    await Promise.race([
      this.listing,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LISTING_WAIT_MS)
        timer.unref()
        if (signal) {
          onAbort = resolve
          signal.addEventListener('abort', onAbort, { once: true })
        }
      }),
    ])
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }

  /**
   * The models the menus offer, which are dsh's own list once it was read and until then the ones
   * the home's files name, and the sign-in the agent shows.
   */
  private apply(): void {
    const listed = this.listed ?? []
    this.models =
      listed.length > 0
        ? listedModelChoices(listed, this.routes, this.signedIn)
        : modelChoices(this.routes, this.signedIn)
    // Another route's own key is the user's to set in dsh, so a home with one counts as signed in.
    const routed = listed.length > 0 || this.routes.groups.length > 0
    const kind = this.signedIn ?? (routed ? 'gateway' : this.settled ? 'none' : null)
    if (kind === null || kind === this.reported) return
    this.reported = kind
    this.hooks.account(
      kind === 'gateway'
        ? { kind: 'gateway', label: t('dsh.account.gateway'), email: null }
        : kind === 'none'
          ? { kind: 'none', label: '', email: null }
          : routeAccount(kind),
    )
  }

  private providerEfforts(session: Session): string[] {
    const launch = session.options.providerLaunch
    const dshProvider = launch?.dshProvider
    if (!dshProvider) return []
    const activeModel = dshProvider.models.find((model) => model.id === dshProvider.model)
    return normalizeProviderEfforts(activeModel?.reasoningEfforts ?? launch.effortLevels)
  }

  /** Keeps the session on a model the home lists, on a level that model has, and on a valid preset. */
  private settle(session: Session): ModelChoice | null {
    if (
      this.profile === DSH_SDK_PRESET_PROFILE &&
      (!session.agentPreset ||
        (!session.agentPresetLocked && !this.presets.has(this.profile, session.agentPreset)))
    ) {
      session.agentPreset = this.presets.defaultId(this.profile)
    }
    const dshProvider = session.options.providerLaunch?.dshProvider
    if (dshProvider) {
      session.model = dshProvider.model
      const efforts = this.providerEfforts(session)
      if (efforts.length === 0) {
        session.effort = null
      } else {
        const carried = session.effort === null ? null : carriedEffort(efforts, session.effort)
        session.effort = carried ?? defaultProviderEffort(efforts)
      }
      return null
    }
    const listed = this.models.find((choice) => choice.value === session.model)
    if (listed) {
      if (listed.efforts.length === 0) {
        session.effort = null
      } else {
        // A level the model lacks goes to the nearest lower one it has, else to its own.
        const carried =
          session.effort === null ? null : carriedEffort(listed.efforts, session.effort)
        session.effort = carried ?? listed.effort
      }
      return listed
    }
    const start = startChoice(this.models, this.routes)
    if (!start) return null
    session.model = start.value
    session.effort = start.effort
    return start
  }

  private options(session: Session): ConfigOption[] {
    this.settle(session)
    const dshProvider = session.options.providerLaunch?.dshProvider
    return configOptions(
      dshProvider ? { ...session, customEfforts: this.providerEfforts(session) } : session,
      this.models,
      this.presets.current(this.profile),
    )
  }

  authenticate(methodId: string): Promise<void> {
    return Promise.reject(
      new AgentRequestError('agent_error', `${methodId} signs in in a terminal`, -32602),
    )
  }

  logout(): Promise<void> {
    return Promise.reject(new AgentRequestError('agent_error', 'DeepSeek Harness has no sign-out'))
  }

  // Sessions.

  private open(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    persisted: boolean,
  ): Session {
    const session: Session = {
      id: sessionId,
      cwd,
      options,
      mapper: new SessionMapper(cwd),
      proc: null,
      starting: null,
      closed: false,
      persisted,
      model: '',
      effort: null,
      preset:
        options.fullAccess === true && !options.hidden ? 'danger-full-access' : DEFAULT_PRESET,
      plan: false,
      agentPreset:
        this.profile === DSH_SDK_PRESET_PROFILE
          ? persisted && options.agentPreset
            ? options.agentPreset
            : this.presets.defaultId(this.profile)
          : null,
      agentPresetLocked:
        this.profile === DSH_SDK_PRESET_PROFILE && persisted && Boolean(options.agentPreset),
      turn: null,
      pendingPrompt: null,
      diskSkills: [],
      nonUserInvocable: new Set(),
      catalogSkills: [],
      commandsKey: null,
    }
    this.sessions.set(sessionId, session)
    return session
  }

  private announceCommands(session: Session, force = false): void {
    if (session.options.hidden) return
    const commands = commandList(
      session.diskSkills,
      session.catalogSkills,
      session.nonUserInvocable,
      this.querySupported,
    )
    const key = JSON.stringify(commands)
    if (!force && session.commandsKey === key) return
    session.commandsKey = key
    this.deliver(session.id, {
      patches: [{ op: 'session.update', changes: { commands } }],
      effects: [],
    })
  }

  private disableQuery(session: Session, error: RpcError): void {
    if (!this.querySupported) return
    this.querySupported = false
    this.hooks.log(
      'warn',
      `DeepSeek Harness runtime does not support session/query (${error.message}); disabling query commands for ${session.id}`,
    )
    for (const open of this.sessions.values()) {
      this.announceCommands(open)
    }
  }

  private queryUnsupportedError(command: string): AgentRequestError {
    return new AgentRequestError('agent_error', t('dsh.queryUnsupported', { command }))
  }

  /**
   * When `session/query` is unavailable, allows `/plan` or `/goal` to fall through to
   * `session/prompt` only if the user explicitly invoked an identically named skill.
   */
  private canRunAsSkill(
    session: Session,
    prompt: readonly PromptBlock[],
    command: DshCommand,
  ): boolean {
    if (command === 'compact' || command === 'permission') return false
    const first = prompt[0]
    if (!first || first.type !== 'text') return false
    const token = first.text.trim().slice(1).split(/\s/u, 1)[0]
    if (token !== command) return false
    return (
      session.diskSkills.some((skill) => skill.name === command) ||
      (!session.nonUserInvocable.has(command) &&
        session.catalogSkills.some((skill) => skill.name === command))
    )
  }

  private async loadSkillsAndAnnounce(session: Session, force = false): Promise<void> {
    if (session.options.hidden) return
    const scanned = await scanDshSkills(session.cwd, this.context.env).catch(() => ({
      skills: [] as DshSkill[],
      nonUserInvocable: new Set<string>(),
    }))
    if (this.done || this.sessions.get(session.id) !== session) return
    session.diskSkills = scanned.skills
    session.nonUserInvocable = scanned.nonUserInvocable
    this.announceCommands(session, force)
  }

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    this.assertOpen()
    const dshProvider = options.providerLaunch?.dshProvider
    if (!dshProvider) {
      await this.refresh()
      // A session goes by dsh's own list: the first waits for it, as does Kettu's own read of the
      // options, which is also how it learns that a sign-in was made.
      if (options.hidden || this.listed === null) await this.listSoon()
      await this.presets.waitSoon()
      this.assertOpen()
      if (options.hidden && this.reported === 'none') {
        if (this.listingError) {
          throw new AgentRequestError('agent_error', this.listingError)
        }
        throw new AgentRequestError('auth_required', t('dsh.noModel'))
      }
    } else if (this.profile === DSH_SDK_PRESET_PROFILE) {
      await this.presets.refresh(this.profile, dshHome(this.context.env), false)
      await this.presets.waitSoon()
      this.assertOpen()
    }
    // dsh makes the id a folder name, so it stays short and plain.
    const sessionId = `kettu-${randomUUID().replace(/-/g, '')}`
    const session = this.open(sessionId, cwd, options, false)
    await this.loadSkillsAndAnnounce(session, true)
    return { sessionId, config: this.options(session) }
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.assertOpen()
    const dshProvider = options.providerLaunch?.dshProvider
    if (!dshProvider) {
      await this.refresh()
      if (this.listed === null) await this.listSoon()
      await this.presets.waitSoon()
      this.assertOpen()
    } else if (this.profile === DSH_SDK_PRESET_PROFILE) {
      await this.presets.refresh(this.profile, dshHome(this.context.env), false)
      await this.presets.waitSoon()
      this.assertOpen()
    }
    const existing = this.sessions.get(sessionId)
    if (existing) {
      existing.cwd = cwd
      existing.options = options
      if (
        this.profile === DSH_SDK_PRESET_PROFILE &&
        options.agentPreset &&
        !existing.agentPresetLocked
      ) {
        existing.agentPreset = options.agentPreset
        existing.agentPresetLocked = true
      }
      await this.loadSkillsAndAnnounce(existing, true)
      return { config: this.options(existing) }
    }
    const session = this.open(sessionId, cwd, options, true)
    if (options.folderMoved) {
      // It resumes with its first message, where a session it does not have would start as new.
      try {
        await this.ready(session)
      } catch (error) {
        await this.closeSession(sessionId)
        throw error
      }
      session.options = { ...options, folderMoved: false }
    }
    await this.loadSkillsAndAnnounce(session, true)
    return { config: this.options(session) }
  }

  loadSession(): Promise<SessionSetup> {
    return Promise.reject(
      new AgentRequestError('agent_error', 'DeepSeek Harness replays no history'),
    )
  }

  forkSession(): Promise<OpenedSession> {
    return Promise.reject(new AgentRequestError('agent_error', 'DeepSeek Harness has no forks'))
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      await this.waitForSessionTeardown(sessionId)
      return
    }
    session.closed = true
    session.pendingPrompt = null
    this.sessions.delete(sessionId)
    await this.stopSessionProcess(session, { waitStarting: false })
    for (const [childId, child] of this.children)
      if (child.rootId === sessionId) this.children.delete(childId)
  }

  deleteSession(): Promise<void> {
    return Promise.reject(
      new AgentRequestError('agent_error', 'DeepSeek Harness keeps its sessions'),
    )
  }

  async listSessions(): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    return { sessions: [], nextCursor: null }
  }

  async removeHidden(sessionId: string): Promise<void> {
    await this.closeSession(sessionId)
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
    this.unregistered.add(sessionId)
  }

  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  rootOf(id: string): string {
    return this.children.get(id)?.rootId ?? id
  }

  // Turns.

  private beginPendingPrompt(session: Session): {
    pending: PendingPrompt
    cancelled: Promise<null>
  } {
    let resolveCancelled!: () => void
    const cancelled = new Promise<null>((resolve) => {
      resolveCancelled = () => resolve(null)
    })
    const pending: PendingPrompt = {
      cancelled: false,
      cancel: () => {
        if (pending.cancelled) return
        pending.cancelled = true
        if (session.pendingPrompt === pending) session.pendingPrompt = null
        resolveCancelled()
      },
    }
    session.pendingPrompt = pending
    return { pending, cancelled }
  }

  async prompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResult> {
    const session = this.requireSession(sessionId)
    if (session.turn || session.pendingPrompt) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const parsedCommand = parseQueryCommand(prompt)
    if (
      !this.querySupported &&
      parsedCommand !== null &&
      !this.canRunAsSkill(session, prompt, parsedCommand)
    ) {
      throw this.queryUnsupportedError(`/${parsedCommand}`)
    }
    const { pending, cancelled } = this.beginPendingPrompt(session)
    let proc: Proc | null
    try {
      const ready = this.ready(session)
      // Avoid unhandled rejections if cancellation settles before a shared startup fails.
      ready.catch(() => {})
      proc = await Promise.race([ready, cancelled])
    } catch (error) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      if (pending.cancelled) return { stopReason: 'cancelled', tokens: null, models: [] }
      throw error
    }
    if (pending.cancelled || !proc) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      return { stopReason: 'cancelled', tokens: null, models: [] }
    }
    if (session.turn) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    // Hand off synchronously to `session.turn` with no await gap so `cancel()` always sees one.
    if (session.pendingPrompt === pending) session.pendingPrompt = null
    if (
      !this.querySupported &&
      parsedCommand !== null &&
      !this.canRunAsSkill(session, prompt, parsedCommand)
    ) {
      throw this.queryUnsupportedError(`/${parsedCommand}`)
    }
    proc.cancelling = false
    const command = this.querySupported ? parsedCommand : null
    let resolveTurn!: (result: PromptResult) => void
    let rejectTurn!: (error: Error) => void
    const result = new Promise<PromptResult>((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    // Avoid unhandled rejection if the process exits while the initial RPC request fails.
    result.catch(() => {})
    const turn: Turn = {
      proc,
      resolve: resolveTurn,
      reject: rejectTurn,
      tokens: null,
      model: this.modelId(session),
      own: false,
      hasOutput: false,
      sawReasoning: false,
      stderr: '',
      ...(command ? { command } : {}),
    }
    session.turn = turn
    proc.hadTurn = true
    try {
      if (command) {
        let response: QueryResult | undefined
        try {
          response = await proc.rpc.request<QueryResult | undefined>('session/query', {
            sessionId,
            contentBlocks: queryContentBlocks(promptContent(prompt)),
          })
        } catch (error) {
          if (!isUnknownMethodError(error, 'session/query')) {
            session.persisted = true
            throw error
          }
          this.disableQuery(session, error)
          if (proc.stopping || session.turn !== turn) return result
          if (this.canRunAsSkill(session, prompt, command)) {
            turn.command = undefined
            session.persisted = true
            const promptResult = await proc.rpc.request<unknown>('session/prompt', {
              sessionId,
              contentBlocks: promptContent(prompt),
            })
            const promptFailure = extractPromptResultFailure(promptResult)
            if (promptFailure && !turn.cancelled && (!turn.hasOutput || session.turn === turn)) {
              if (session.turn === turn) session.turn = null
              throw turnError(promptFailure)
            }
            return result
          }
          throw this.queryUnsupportedError(`/${command}`)
        }
        session.persisted = true
        if (response?.kind === 'command' && response.execution) {
          this.lockAgentPreset(session)
          const { commandId, result: cmdResult } = response.execution
          const completed = proc.completedQueries.get(commandId)
          if (completed) {
            proc.completedQueries.delete(commandId)
            this.finishQueryCommand(session, turn, command, cmdResult, completed)
          } else if (cmdResult?.kind === 'error') {
            this.finishQueryCommand(session, turn, command, cmdResult, null)
          } else {
            turn.commandId = commandId
            turn.commandResult = cmdResult
          }
        } else {
          turn.command = undefined
          const promptFailure = extractPromptResultFailure(response)
          if (promptFailure && !turn.cancelled && (!turn.hasOutput || session.turn === turn)) {
            if (session.turn === turn) session.turn = null
            throw turnError(promptFailure)
          }
          if (turn.sawEarlyEnd && session.turn === turn) {
            const early = turn.earlyEnd
            const earlyData = turn.earlyEndData
            session.turn = null
            this.settleTurnEnd(session, proc, turn, early, earlyData)
          }
        }
      } else {
        session.persisted = true
        this.lockAgentPreset(session)
        const promptResult = await proc.rpc.request<unknown>('session/prompt', {
          sessionId,
          contentBlocks: promptContent(prompt),
        })
        const promptFailure = extractPromptResultFailure(promptResult)
        if (promptFailure && !turn.cancelled && (!turn.hasOutput || session.turn === turn)) {
          if (session.turn === turn) session.turn = null
          throw turnError(promptFailure)
        }
      }
    } catch (error) {
      if (session.turn === turn) session.turn = null
      throw this.requestError(error)
    }
    return result
  }

  private finishQueryCommand(
    session: Session,
    turn: Turn,
    command: DshCommand,
    cmdResult: CommandResult | undefined,
    completed: SessionQueryCompletedNotification | null,
  ): void {
    if (session.turn === turn) session.turn = null
    if (turn.proc.cancelling || this.done) {
      turn.proc.cancelling = false
      turn.cancelled = true
      turn.resolve(this.result(turn, 'cancelled'))
      return
    }
    if (cmdResult?.kind === 'error') {
      const message = cmdResult.text || completed?.finalResponse || ''
      if (command === 'compact') {
        turn.reject(new AgentRequestError('agent_error', message || 'Compaction failed'))
      } else {
        if (message.trim()) this.say(session, message.trim())
        turn.resolve(this.result(turn, 'end_turn'))
      }
      return
    }
    if (completed?.finishReason === 'error') {
      if (turn.lastError) {
        turn.reject(turn.lastError)
      } else if (completed.finalResponse?.trim()) {
        turn.reject(new AgentRequestError('agent_error', completed.finalResponse.trim()))
      } else if (turn.lastFailure) {
        turn.reject(turnError(turn.lastFailure))
      } else {
        const detail = this.stderrDetail(turn.proc, turn)
        turn.reject(
          new AgentRequestError(
            'agent_error',
            detail || (command === 'compact' ? 'Compaction failed' : 'Command failed'),
          ),
        )
      }
      return
    }
    const reason = queryStopReason(completed?.finishReason)
    if (reason === 'cancelled') {
      turn.cancelled = true
      turn.resolve(this.result(turn, 'cancelled'))
      return
    }
    if (turn.lastError) {
      turn.reject(turn.lastError)
      return
    }
    if (command === 'compact' && turn.sawCompaction && turn.lastFailure) {
      turn.reject(turnError(turn.lastFailure))
      return
    }
    const text =
      (cmdResult?.kind === 'success' ? cmdResult.text : undefined) || completed?.finalResponse || ''
    if (!turn.sawTurn && !(command === 'compact' && turn.sawCompaction) && text.trim()) {
      this.say(session, text.trim())
    }
    if (
      turn.sawTurn &&
      reason === 'end_turn' &&
      !turn.hasOutput &&
      !(command === 'compact' && turn.sawCompaction)
    ) {
      const finalText = completed?.finalResponse?.trim() || ''
      if (finalText) {
        this.say(session, finalText)
        turn.hasOutput = true
      } else {
        turn.reject(
          this.emptyTurnError(session, turn.proc, turn, completed?.finishReason || 'completed'),
        )
        return
      }
    }
    if (reason === 'end_turn' && turn.hasOutput) {
      turn.proc.hadCompletedTurn = true
      turn.proc.startupStderr = ''
    }
    turn.resolve(this.result(turn, reason))
  }

  private say(session: Session, markdown: string): void {
    if (session.options.hidden) return
    const target = this.targets.get(session.id)
    if (target) target.apply(session.mapper.say(target.context(), markdown))
    else this.hold(session.id, (ctx) => session.mapper.say(ctx, markdown))
  }

  async collect(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<string[]> {
    const texts: string[] = []
    const session = this.requireSession(sessionId)
    if (session.turn || session.pendingPrompt) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const { pending, cancelled } = this.beginPendingPrompt(session)
    let proc: Proc | null
    try {
      const ready = this.ready(session)
      ready.catch(() => {})
      proc = await Promise.race([ready, cancelled])
    } catch (error) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      if (pending.cancelled) return texts
      throw error
    }
    if (pending.cancelled || !proc) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      return texts
    }
    if (session.turn) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    if (session.pendingPrompt === pending) session.pendingPrompt = null
    proc.cancelling = false
    let turn!: Turn
    const done = new Promise<void>((resolve, reject) => {
      turn = {
        proc,
        resolve: () => resolve(),
        reject,
        tokens: null,
        model: this.modelId(session),
        own: false,
        hasOutput: false,
        sawReasoning: false,
        stderr: '',
      }
      session.turn = turn
      proc.hadTurn = true
    })
    done.catch(() => {})
    const off = this.collector(sessionId, texts, options?.onActivity)
    try {
      session.persisted = true
      this.lockAgentPreset(session)
      const promptResult = await proc.rpc.request<unknown>('session/prompt', {
        sessionId,
        contentBlocks:
          typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : promptContent(prompt),
      })
      const promptFailure = extractPromptResultFailure(promptResult)
      if (promptFailure && !turn.cancelled && (!turn.hasOutput || session.turn === turn)) {
        if (session.turn === turn) session.turn = null
        throw turnError(promptFailure)
      }
      await done
    } catch (error) {
      if (session.turn === turn) session.turn = null
      throw this.requestError(error)
    } finally {
      off()
    }
    return texts
  }

  private readonly collectors = new Map<string, { texts: string[]; onActivity?: () => void }>()

  private collector(sessionId: string, texts: string[], onActivity?: () => void): () => void {
    this.collectors.set(sessionId, { texts, onActivity })
    return () => this.collectors.delete(sessionId)
  }

  async steer(): Promise<'injected' | 'promptRequired'> {
    return 'promptRequired'
  }

  async injectHistory(): Promise<boolean> {
    return false
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    if (session.pendingPrompt) {
      session.pendingPrompt.cancel()
    }
    const proc = session.proc
    if (!session.turn || !proc) return
    proc.cancelling = true
    await this.stop(session, proc)
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.setConfigOption(sessionId, CONFIG.mode, modeId)
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    const session = this.requireSession(sessionId)
    if (typeof value !== 'string') {
      throw new AgentRequestError('agent_error', t('agentRun.takesChoice', { option: optionId }))
    }
    switch (optionId) {
      case CONFIG.model:
      case CONFIG.effort: {
        const dshProvider = session.options.providerLaunch?.dshProvider
        if (dshProvider) {
          if (optionId === CONFIG.model) {
            if (value === dshProvider.model) break
            throw new AgentRequestError(
              'agent_error',
              t('agentRun.noChoice', { option: optionId, value }),
            )
          }
          const efforts = this.providerEfforts(session)
          if (!efforts.includes(value)) {
            throw new AgentRequestError(
              'agent_error',
              t('agentRun.noChoice', { option: optionId, value }),
            )
          }
          if (session.turn || session.pendingPrompt) {
            throw new AgentRequestError('agent_error', t('agentRun.betweenTurns'))
          }
          this.settle(session)
          const changed = session.effort !== value
          session.effort = value
          if (changed && (session.proc || session.starting)) {
            await this.stopSessionProcess(session, { waitStarting: false })
          }
          break
        }
        // A model added in dsh since the home was last read is one of its models too.
        if (optionId === CONFIG.model && !this.models.some((choice) => choice.value === value)) {
          await this.refresh()
          await this.listSoon()
        }
        const model =
          optionId === CONFIG.model
            ? this.models.find((choice) => choice.value === value)
            : this.settle(session)
        if (!model || (optionId === CONFIG.effort && !model.efforts.includes(value))) {
          throw new AgentRequestError(
            'agent_error',
            t('agentRun.noChoice', { option: optionId, value }),
          )
        }
        if (session.turn || session.pendingPrompt) {
          throw new AgentRequestError('agent_error', t('agentRun.betweenTurns'))
        }
        const changed =
          optionId === CONFIG.model ? session.model !== value : session.effort !== value
        if (optionId === CONFIG.model) session.model = value
        else session.effort = value
        // The route is the process's, so the next prompt starts one with it.
        if (changed && (session.proc || session.starting)) {
          await this.stopSessionProcess(session, { waitStarting: false })
        }
        break
      }
      case CONFIG.agentPreset: {
        if (this.profile !== DSH_SDK_PRESET_PROFILE) {
          throw new AgentRequestError('agent_error', t('agentRun.noOption', { option: optionId }))
        }
        if (session.agentPresetLocked) {
          if (value === session.agentPreset) break
          throw new AgentRequestError('agent_error', t('dsh.agentPreset.locked'))
        }
        if (!this.presets.has(this.profile, value)) {
          await this.presets.refresh(this.profile, dshHome(this.context.env), true)
          await this.presets.waitSoon()
        }
        if (!this.presets.has(this.profile, value)) {
          throw new AgentRequestError(
            'agent_error',
            t('agentRun.noChoice', { option: optionId, value }),
          )
        }
        if (session.turn || session.pendingPrompt) {
          throw new AgentRequestError('agent_error', t('agentRun.betweenTurns'))
        }
        const changed = session.agentPreset !== value
        session.agentPreset = value
        if (changed && (session.proc || session.starting)) {
          await this.stopSessionProcess(session, { waitStarting: false })
        }
        break
      }
      case CONFIG.mode: {
        if (!isMode(value))
          throw new AgentRequestError('agent_error', t('agentRun.noMode', { value }))
        if (value === 'plan' && !this.querySupported) {
          throw this.queryUnsupportedError('/plan')
        }
        const from = { preset: session.preset, plan: session.plan }
        if (value === 'plan') session.plan = true
        else {
          session.plan = false
          session.preset = value
        }
        if (session.proc && !session.proc.stopping && this.querySupported) {
          const liveProc = session.proc
          const commands = modeCommands(from, session)
          const sendCommands = async (): Promise<void> => {
            for (const command of commands) {
              if (this.done || session.closed || session.proc !== liveProc || liveProc.stopping) {
                return
              }
              await this.command(session, command, liveProc)
            }
          }
          // 若当前正卡在审批回调上切到完全访问，先返回让宿主层解锁待审卡，再异步同步模式命令。
          if (
            liveProc.openApprovals > 0 &&
            !session.plan &&
            session.preset === 'danger-full-access'
          ) {
            void sendCommands().catch((error: unknown) => {
              if (!this.done) {
                this.hooks.log(
                  'warn',
                  `Could not sync dsh mode update for ${session.id}: ${(error as Error).message}`,
                )
              }
            })
          } else {
            await sendCommands()
            if (value === 'plan' && !this.querySupported) {
              session.preset = from.preset
              session.plan = from.plan
              throw this.queryUnsupportedError('/plan')
            }
          }
        }
        break
      }
      default:
        throw new AgentRequestError('agent_error', t('agentRun.noOption', { option: optionId }))
    }
    return this.options(session)
  }

  private async command(session: Session, text: string, expectedProc?: Proc): Promise<void> {
    if (!this.querySupported) return
    let proc: Proc
    if (expectedProc) {
      if (this.done || session.closed || session.proc !== expectedProc || expectedProc.stopping) {
        return
      }
      await expectedProc.ready
      if (this.done || session.closed || session.proc !== expectedProc || expectedProc.stopping) {
        return
      }
      proc = expectedProc
    } else {
      proc = await this.ready(session)
    }
    if (!this.querySupported) return
    try {
      const response = await proc.rpc.request<QueryResult | undefined>('session/query', {
        sessionId: session.id,
        contentBlocks: [{ type: 'text', text }],
      })
      if (response?.kind === 'command' && response.execution?.commandId) {
        proc.completedQueries.delete(response.execution.commandId)
      }
      session.persisted = true
    } catch (error) {
      if (isUnknownMethodError(error, 'session/query')) {
        this.disableQuery(session, error)
        return
      }
      throw this.requestError(error)
    }
  }

  // The process.

  private trackSessionTeardown(sessionId: string, task: Promise<void>): Promise<void> {
    let pending = this.sessionTeardowns.get(sessionId)
    if (!pending) {
      pending = new Set()
      this.sessionTeardowns.set(sessionId, pending)
    }
    const settled = task.catch(() => {})
    pending.add(settled)
    void settled.finally(() => {
      const current = this.sessionTeardowns.get(sessionId)
      if (!current) return
      current.delete(settled)
      if (current.size === 0) this.sessionTeardowns.delete(sessionId)
    })
    return settled
  }

  private async waitForSessionTeardown(sessionId: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) return
      const pending = this.sessionTeardowns.get(sessionId)
      if (!pending || pending.size === 0) return
      const all = Promise.all([...pending]).then(() => {})
      if (!signal) {
        await all
        continue
      }
      let onAbort: (() => void) | null = null
      await Promise.race([
        all,
        new Promise<void>((resolve) => {
          onAbort = resolve
          signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  private waitForExitOrTimeout(exited: Promise<void>, ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(false)
      }, ms)
      timer.unref()
      void exited.then(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  private waitBackoff(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer)
        resolve(false)
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve(true)
      }, ms)
      timer.unref()
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async stopSessionProcess(
    session: Session,
    options: { waitStarting: boolean } = { waitStarting: true },
  ): Promise<void> {
    const prior = this.sessionTeardowns.get(session.id)
    const waitPrior = prior ? Promise.all([...prior]) : Promise.resolve()
    const starting = session.starting
    if (starting) {
      starting.aborted = true
      session.starting = null
      starting.abort.abort()
    }
    const proc = session.proc
    const stopProc = proc ? this.stop(session, proc) : Promise.resolve()
    const trackStarting = starting
      ? this.trackSessionTeardown(
          session.id,
          starting.promise.then(
            (lateProc) => this.stop(session, lateProc),
            () => {},
          ),
        )
      : Promise.resolve()
    await Promise.all([waitPrior, stopProc, ...(options.waitStarting ? [trackStarting] : [])])
  }

  /** The session's process once it answered `initialize` and holds the session, starting it if none. */
  private async ready(session: Session): Promise<Proc> {
    this.assertOpen()
    if (session.closed || this.sessions.get(session.id) !== session) {
      throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
    }
    if (session.starting) return session.starting.promise
    const existing = session.proc
    if (existing && !existing.stopping) {
      await existing.ready
      const current = this.sessions.get(session.id)
      if (this.done || session.closed || current !== session) {
        throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
      }
      if (current.proc === existing && !existing.stopping) return existing
      if (current.starting) return current.starting.promise
    }

    const start: { promise: Promise<Proc>; abort: AbortController; aborted: boolean } = {
      promise: Promise.resolve() as unknown as Promise<Proc>,
      abort: new AbortController(),
      aborted: false,
    }
    session.starting = start
    const isStillCurrent = (): boolean =>
      !this.done &&
      !session.closed &&
      !start.aborted &&
      this.sessions.get(session.id) === session &&
      session.starting === start

    start.promise = (async (): Promise<Proc> => {
      let proc: Proc | null = null
      try {
        // Wait for any previous process for this session id to exit and release its write handle
        // before spawning a replacement.
        if (this.sessionTeardowns.has(session.id)) {
          await this.waitForSessionTeardown(session.id, start.abort.signal)
          if (!isStillCurrent()) {
            throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
          }
        }
        proc = await this.spawn(session, start.abort.signal)
        if (!isStillCurrent()) {
          void this.stop(session, proc)
          throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
        }
        session.proc = proc
        proc.ready = this.handshake(session, proc)
        await proc.ready
        if (
          this.done ||
          session.closed ||
          start.aborted ||
          this.sessions.get(session.id) !== session ||
          session.proc !== proc ||
          proc.stopping
        ) {
          if (session.proc === proc) session.proc = null
          void this.stop(session, proc)
          throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
        }
        return proc
      } catch (error) {
        const startupDetail =
          proc &&
          error instanceof RpcClosed &&
          !this.done &&
          !session.closed &&
          !start.aborted &&
          !proc.cancelling
            ? await this.startupExitDetail(proc)
            : null
        if (proc) {
          if (session.proc === proc) session.proc = null
          void this.stop(session, proc)
        }
        if (startupDetail) {
          throw new AgentRequestError('agent_error', startupDetail)
        }
        throw this.requestError(error)
      } finally {
        if (session.starting === start) session.starting = null
      }
    })()

    return start.promise
  }

  private async spawn(session: Session, signal?: AbortSignal): Promise<Proc> {
    const { spec, env } = this.context
    const servers = session.options.mcpServers ?? []
    const mcp = mcpPatch(servers)
    const dshProvider = session.options.providerLaunch?.dshProvider
    const presetYaml =
      this.profile === DSH_SDK_PRESET_PROFILE ? presetPatch(session.agentPreset) : ''
    let rows: string
    let extraEnv: Record<string, string>
    if (dshProvider) {
      this.settle(session)
      const efforts = this.providerEfforts(session)
      const activeModel = dshProvider.models.find((model) => model.id === dshProvider.model)
      const patchSpec =
        efforts.length > 0 && !activeModel?.reasoningEfforts?.length
          ? {
              ...dshProvider,
              models: dshProvider.models.map((model) =>
                model.id === dshProvider.model ? { ...model, reasoningEfforts: efforts } : model,
              ),
            }
          : dshProvider
      const provider = providerPatch(patchSpec, session.effort)
      rows = `${provider.yaml}${presetYaml}${mcp.yaml}`
      extraEnv = { ...provider.env, ...mcp.env }
    } else {
      await this.refresh()
      if (this.listed === null) await this.listSoon(signal)
      await this.presets.waitSoon(signal)
      if (signal?.aborted) throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
      // A model the user removed in dsh since leaves the session on another, which its menu shows.
      const { model, effort, agentPreset } = session
      this.settle(session)
      if (
        session.model !== model ||
        session.effort !== effort ||
        session.agentPreset !== agentPreset
      )
        this.config(session)
      // The routes' rows come as the user wrote them in dsh's own files.
      rows = `${this.routes.yaml}${this.profile === DSH_SDK_PRESET_PROFILE ? presetPatch(session.agentPreset) : ''}${mcp.yaml}`
      extraEnv = mcp.env
    }
    if (signal?.aborted) throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
    let folder: string | null = null
    const args = [...spec.args, '--profile', this.profile]
    if (rows) {
      folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-dsh-'))
      const file = path.join(folder, 'kettu.patch.yml')
      try {
        await writeFile(file, rows, { mode: 0o600 })
      } catch (error) {
        await rm(folder, { recursive: true, force: true }).catch(() => {})
        throw error
      }
      if (signal?.aborted) {
        await rm(folder, { recursive: true, force: true }).catch(() => {})
        throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
      }
      args.push('--patch', file)
    }
    const stopAbort = new AbortController()
    let child: ChildProcess
    try {
      child = this.context.spawn({
        command: spec.command,
        args,
        cwd: session.cwd,
        env: {
          ...env,
          ...spec.env,
          ...extraEnv,
          DSH_PERMISSION_MODE: session.preset,
        },
        signal: stopAbort.signal,
      })
    } catch (error) {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    const { stream, close } = messageStream({
      kind: 'stdio',
      stdin: child.stdin!,
      stdout: child.stdout!,
    })
    const alreadyExited = child.exitCode !== null || child.signalCode !== null
    let resolveExited!: () => void
    const exited = alreadyExited
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          resolveExited = resolve
        })
    const stderrInitiallyEnded = !child.stderr
    let resolveStderrDrained!: () => void
    const stderrDrained = stderrInitiallyEnded
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          resolveStderrDrained = resolve
        })
    const proc: Proc = {
      child,
      rpc: null as unknown as RpcPeer,
      ready: Promise.resolve(),
      stopAbort,
      exited,
      startedAt: Date.now(),
      hasExited: alreadyExited,
      folder,
      stopping: false,
      stopPromise: null,
      cancelling: false,
      questions: new Map(),
      openApprovals: 0,
      completedQueries: new Map(),
      startupStderr: '',
      stderrEnded: stderrInitiallyEnded,
      stderrDrained,
      hadTurn: false,
      hadCompletedTurn: false,
    }
    const home = dshHome(this.context.env)
    const onStderr = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (!text) return
      recordDshRuntimeStderr(home, text)
      if (session.turn?.proc === proc) {
        session.turn.stderr = `${session.turn.stderr}${text}`.slice(-STDERR_TAIL_LIMIT)
      } else if (!proc.hadTurn && !proc.hadCompletedTurn) {
        proc.startupStderr = `${proc.startupStderr}${text}`.slice(-STDERR_TAIL_LIMIT)
      }
    }
    const detachStderr = (): void => {
      child.stderr?.off('data', onStderr)
      child.stderr?.off('end', markStderrEnded)
      child.stderr?.off('close', markStderrEnded)
      child.off('close', markStderrEnded)
    }
    const markStderrEnded = (): void => {
      if (proc.stderrEnded) return
      proc.stderrEnded = true
      detachStderr()
      resolveStderrDrained()
    }
    if (!alreadyExited) {
      const markExited = (): void => {
        if (proc.hasExited) return
        proc.hasExited = true
        child.off('exit', markExited)
        child.off('close', markExited)
        child.off('error', onSpawnError)
        resolveExited()
      }
      const onSpawnError = (): void => {
        if (child.pid === undefined) markExited()
      }
      child.once('exit', markExited)
      child.once('close', markExited)
      child.once('error', onSpawnError)
    }
    child.stderr?.on('data', onStderr)
    child.stderr?.once('end', markStderrEnded)
    child.stderr?.once('close', markStderrEnded)
    child.once('close', markStderrEnded)
    proc.offStderr = () => {
      detachStderr()
      markStderrEnded()
    }
    proc.rpc = new RpcPeer(
      stream,
      {
        notification: (method, params) => this.notification(session, proc, method, params),
        request: (method, params, _id, reqSignal) =>
          this.serve(session, proc, method, params, reqSignal),
        traffic: (direction, message) => this.hooks.traffic(direction, message),
        log: (level, message) => this.hooks.log(level, message),
      },
      () => {
        close()
        this.exited(session, proc)
      },
    )
    child.once('exit', () => proc.rpc.close())
    return proc
  }

  private async handshake(session: Session, proc: Proc): Promise<void> {
    const dshProvider = session.options.providerLaunch?.dshProvider
    let provider: string
    let modelId: string
    let activeEfforts: readonly string[]
    if (dshProvider) {
      this.settle(session)
      provider = dshProvider.providerKey
      modelId = dshProvider.model
      activeEfforts = this.providerEfforts(session)
    } else {
      const model = this.settle(session)
      if (!model) throw new AgentRequestError('auth_required', t('dsh.noModel'))
      provider = model.provider ?? this.signedIn ?? 'deepseek-official'
      modelId = model.model
      activeEfforts = model.efforts
    }
    const rawEffort = session.effort === DEFAULT_LEVEL ? null : session.effort
    const effort =
      rawEffort !== null && activeEfforts.length > 0
        ? (carriedEffort(activeEfforts, rawEffort) ?? null)
        : null
    let initTimer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<never>((_, reject) => {
      initTimer = setTimeout(
        () =>
          reject(new Error(t('dsh.initializeTimeout', { seconds: INITIALIZE_TIMEOUT_MS / 1000 }))),
        INITIALIZE_TIMEOUT_MS,
      )
      initTimer.unref()
    })
    try {
      await Promise.race([
        proc.rpc.request('initialize', {
          cwd: session.cwd,
          approvalRequests: true,
          provider,
          model: modelId,
          ...(effort !== null ? { reasoningEffort: effort } : {}),
          capabilities: { userQuestions: true },
        }),
        timeout,
      ])
    } finally {
      if (initTimer) clearTimeout(initTimer)
    }
    if (proc.startupStderr) {
      recordDshRuntimeStderr(dshHome(this.context.env), proc.startupStderr, { replace: true })
    } else {
      clearDshRuntimeWarnings(dshHome(this.context.env))
    }
    if (session.persisted) {
      for (let attempt = 0; ; attempt++) {
        try {
          await proc.rpc.request('session/resume', { sessionId: session.id })
          break
        } catch (error) {
          // Never prompted before Kettu closed it, so dsh has nothing to resume.
          if (
            error instanceof RpcError &&
            NOT_FOUND.test(error.message) &&
            !session.options.folderMoved
          ) {
            session.persisted = false
            break
          }
          if (
            error instanceof RpcError &&
            ALREADY_OWNED.test(error.message) &&
            attempt < WRITE_HANDLE_RETRY_MS.length
          ) {
            const delayMs = WRITE_HANDLE_RETRY_MS[attempt]!
            await this.waitForSessionTeardown(session.id, proc.stopAbort.signal)
            if (
              this.done ||
              session.closed ||
              session.proc !== proc ||
              proc.stopping ||
              !(await this.waitBackoff(delayMs, proc.stopAbort.signal))
            ) {
              throw error
            }
            continue
          }
          throw error
        }
      }
    }
    if (!this.querySupported) {
      if (session.plan) {
        session.plan = false
        this.config(session)
        throw this.queryUnsupportedError('/plan')
      }
      return
    }
    // A resumed session keeps the mode dsh stored, which a change while it had no process missed.
    const commands = session.persisted
      ? [`/permission ${session.preset}`, session.plan ? '/plan' : '/plan off']
      : session.plan
        ? ['/plan']
        : []
    for (const text of commands) {
      try {
        const response = await proc.rpc.request<QueryResult | undefined>('session/query', {
          sessionId: session.id,
          contentBlocks: [{ type: 'text', text }],
        })
        if (response?.kind === 'command' && response.execution?.commandId) {
          proc.completedQueries.delete(response.execution.commandId)
        }
      } catch (error) {
        if (isUnknownMethodError(error, 'session/query')) {
          this.disableQuery(session, error)
          if (session.plan) {
            session.plan = false
            this.config(session)
            throw this.queryUnsupportedError('/plan')
          }
          break
        }
        throw error
      }
    }
  }

  private abortQuestions(proc: Proc, reason: string): void {
    for (const abort of proc.questions.values()) abort.abort(new Error(reason))
    proc.questions.clear()
  }

  /** Ends the session's process: `shutdown`, then the host's stop of its tree, waiting for OS exit. */
  private stop(session: Session, proc = session.proc): Promise<void> {
    if (!proc) return Promise.resolve()
    if (session.proc === proc) session.proc = null
    if (proc.stopPromise) return proc.stopPromise
    proc.stopping = true
    const run = (async (): Promise<void> => {
      this.abortQuestions(proc, 'The session stopped')
      const stillAlive = (): boolean =>
        !proc.hasExited && proc.child.exitCode === null && proc.child.signalCode === null
      if (!proc.rpc.isClosed && stillAlive()) {
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          await Promise.race([
            proc.rpc.request('shutdown'),
            proc.exited,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, SHUTDOWN_WAIT_MS)
              timer.unref()
            }),
          ])
        } catch {
          // Gone already.
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      if (stillAlive()) {
        // Trigger HostedRun's tree teardown (EOF -> taskkill /T /F on Windows, process-group
        // SIGTERM -> SIGKILL on POSIX) before issuing direct child kill fallbacks.
        proc.stopAbort.abort()
        try {
          if (proc.child.stdin && !proc.child.stdin.destroyed && !proc.child.stdin.writableEnded) {
            proc.child.stdin.end()
          }
        } catch {
          // Stdin already closed.
        }
      }
      if (stillAlive()) {
        if (typeof proc.child.pid === 'number') {
          if (!(await this.waitForExitOrTimeout(proc.exited, STOP_GRACE_MS)) && stillAlive()) {
            try {
              proc.child.kill()
            } catch {
              // Already exited.
            }
            if (
              !(await this.waitForExitOrTimeout(proc.exited, STOP_KILL_WAIT_MS)) &&
              stillAlive()
            ) {
              try {
                proc.child.kill('SIGKILL')
              } catch {
                // Already exited.
              }
              if (
                !(await this.waitForExitOrTimeout(proc.exited, STOP_KILL_WAIT_MS)) &&
                stillAlive()
              ) {
                this.hooks.log(
                  'warn',
                  `DeepSeek Harness process for ${session.id} did not exit after kill`,
                )
              }
            }
          }
        } else {
          try {
            proc.child.kill()
          } catch {
            // Already exited.
          }
          await proc.exited
        }
      }
      if (!proc.rpc.isClosed) proc.rpc.close()
      await proc.rpc.closed
      proc.offStderr?.()
      proc.offStderr = undefined
      await this.cleanFolder(proc)
    })()
    proc.stopPromise = run
    this.trackSessionTeardown(session.id, run)
    return run
  }

  private cleanFolder(proc: Proc): Promise<void> {
    if (proc.cleanup) return proc.cleanup
    const folder = proc.folder
    if (!folder) return Promise.resolve()
    proc.folder = null
    proc.cleanup = rm(folder, { recursive: true, force: true }).catch(() => {})
    return proc.cleanup
  }

  private exited(session: Session, proc: Proc): void {
    // Keep reading stderr on real OS children until the stderr pipe drains so startup errors are
    // not dropped if stdout closes a tick ahead of stderr.
    if (typeof proc.child.pid !== 'number' || proc.stderrEnded) {
      proc.offStderr?.()
      proc.offStderr = undefined
    }
    this.abortQuestions(proc, 'DeepSeek Harness stopped')
    proc.completedQueries.clear()
    if (session.proc === proc) session.proc = null
    if (!session.closed && session.proc === null)
      settleDshJobsOnExit(session, this.children, this.targets, (id, fn) => this.hold(id, fn))
    if (!proc.hasExited && proc.child.exitCode === null && proc.child.signalCode === null) {
      // RPC closed while the child process is still running; stop it and wait for OS exit before
      // any replacement process can claim this session's write handle.
      void this.stop(session, proc)
    } else {
      void this.cleanFolder(proc)
    }
    const turn = session.turn
    if (!turn || turn.proc !== proc) return
    session.turn = null
    if (proc.cancelling || this.done) {
      proc.cancelling = false
      turn.cancelled = true
      turn.resolve(this.result(turn, 'cancelled'))
    } else {
      const detail = this.stderrDetail(proc, turn)
      turn.reject(
        new AgentRequestError(
          'closed',
          detail
            ? `DeepSeek Harness exited mid-turn: ${detail}`
            : 'DeepSeek Harness exited mid-turn',
        ),
      )
    }
  }

  private async startupExitDetail(proc: Proc): Promise<string | null> {
    if (typeof proc.child.pid === 'number' && !proc.stderrEnded) {
      let timer: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        proc.stderrDrained,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, STARTUP_STDERR_FLUSH_MS)
          timer.unref()
        }),
      ])
      if (timer) clearTimeout(timer)
    }
    return extractDshStderrDetail(proc.startupStderr, false)
  }

  // What dsh sends.

  private notification(session: Session, proc: Proc, method: string, params: unknown): void {
    if (proc.stopping || (session.proc !== null && session.proc !== proc)) return
    switch (method) {
      case 'session.event': {
        const { sessionId, event } = params as SessionEventNotification
        this.event(session, proc, sessionId, event)
        break
      }
      case 'session.status': {
        const { sessionId, status } = params as SessionStatusNotification
        if (this.children.has(sessionId)) {
          this.subagent(sessionId, {
            state: status === 'running' ? { kind: 'running' } : undefined,
          })
        } else if (sessionId === session.id && session.turn?.proc === proc) {
          const obj = asRecord(params)
          const failure = extractFailure(obj?.failure ?? obj?.error)
          if (failure) session.turn.lastFailure = failure
        }
        break
      }
      case 'session.query.completed': {
        const completed = params as SessionQueryCompletedNotification
        if (completed.sessionId !== session.id) break
        const turn = session.turn
        if (turn && turn.proc === proc && turn.commandId === completed.commandId && turn.command) {
          this.finishQueryCommand(session, turn, turn.command, turn.commandResult, completed)
          break
        }
        if (proc.completedQueries.size >= 64) {
          const oldest = proc.completedQueries.keys().next().value
          if (oldest !== undefined) proc.completedQueries.delete(oldest)
        }
        proc.completedQueries.set(completed.commandId, completed)
        break
      }
      case 'subagent.started': {
        const { parentSessionId, childSessionId } = params as SubagentStartedNotification
        const rootId = this.rootOf(parentSessionId)
        if (rootId === session.id && session.turn?.proc === proc) {
          session.turn.hasOutput = true
        }
        if (!this.children.has(childSessionId)) {
          this.children.set(childSessionId, { rootId, mapper: new SessionMapper(session.cwd) })
        }
        this.deliver(parentSessionId, {
          patches: [],
          effects: [{ kind: 'subagent', sessionId: childSessionId, state: { kind: 'running' } }],
        })
        break
      }
      case 'subagent.finished': {
        const finished = params as SubagentFinishedNotification
        this.subagent(finished.childSessionId, {
          state: {
            kind: 'idle',
            stopReason: finished.stopReason,
            error:
              finished.status === 'error'
                ? { message: t('dsh.subagent.failed', { reason: finished.stopReason }) }
                : null,
            tokens: null,
          },
        })
        break
      }
      case 'user-question.cancelled': {
        const { requestId } = params as { requestId: string }
        proc.questions.get(requestId)?.abort(new Error('dsh stopped waiting'))
        proc.questions.delete(requestId)
        break
      }
      default: {
        if (method === 'error' || method.endsWith('.error') || method.endsWith('/error')) {
          const obj = asRecord(params)
          if (typeof obj?.sessionId === 'string' && obj.sessionId !== session.id) break
          const failure = extractFailure(params)
          if (failure && session.turn?.proc === proc) {
            session.turn.lastFailure = failure
            this.hooks.log(
              'warn',
              `DeepSeek Harness error notification (${method}) for ${session.id}: ${redactLogText(failure.message || failure.code).slice(0, 240)}`,
            )
            break
          }
        }
        this.hooks.ignored(session.id, method)
      }
    }
  }

  private subagent(
    childId: string,
    changes: { state?: SubagentState; title?: string; description?: string | null },
  ): void {
    const child = this.children.get(childId)
    if (!child) return
    const parent = this.parentOf(childId)
    this.deliver(parent, {
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: childId,
          ...(changes.state ? { state: changes.state } : {}),
          ...(changes.title !== undefined ? { title: changes.title } : {}),
          ...(changes.description !== undefined ? { description: changes.description } : {}),
        },
      ],
    })
  }

  /** The session that started `childId`: its root, which every subagent's effects go to. */
  private parentOf(childId: string): string {
    return this.children.get(childId)?.rootId ?? childId
  }

  private event(session: Session, proc: Proc, sessionId: string, event: SessionEvent): void {
    const child = this.children.get(sessionId)
    const mapper = child?.mapper ?? (sessionId === session.id ? session.mapper : null)
    if (!mapper) {
      this.hooks.ignored(sessionId, event.type)
      return
    }
    if (!child) this.rootEvent(session, proc, event)
    if (event.type === 'subagent/catalog') {
      const data = event.data as { childId?: unknown; label?: unknown; name?: unknown }
      if (typeof data.childId === 'string') {
        // The label is the task; the name, the handle the parent addresses the subagent by.
        const label = typeof data.label === 'string' && data.label ? data.label : null
        const name = typeof data.name === 'string' && data.name ? data.name : null
        const title = label ?? name
        if (title) {
          this.subagent(data.childId, { title, description: name && name !== title ? name : null })
        }
      }
      return
    }
    const collector = this.collectors.get(sessionId)
    if (collector && event.type === 'assistant/message') {
      collector.onActivity?.()
      const content =
        (event.data as Partial<EventData['assistant/message']> | undefined)?.message?.content ?? []
      const text = content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
      if (text) collector.texts.push(text)
      return
    }
    const target = this.targets.get(sessionId)
    if (!target) {
      this.hold(sessionId, (ctx) => mapper.event(event, ctx))
      return
    }
    const output = mapper.event(event, target.context())
    if (output) target.apply(output)
    else if (!QUIET.has(event.type)) this.hooks.ignored(sessionId, event.type)
  }

  /** What only the session's own events change: its turn, mode and choices. */
  private rootEvent(session: Session, proc: Proc, event: SessionEvent): void {
    switch (event.type) {
      case 'turn/start':
        if (session.proc !== proc || proc.stopping) break
        if (!session.turn) {
          session.turn = {
            proc,
            resolve: (result) => this.deliver(session.id, agentTurn('ended', result)),
            reject: (error) => this.deliver(session.id, agentTurn('failed', undefined, error)),
            tokens: null,
            model: this.modelId(session),
            own: true,
            hasOutput: false,
            sawReasoning: false,
            stderr: '',
          }
          proc.hadTurn = true
          this.deliver(session.id, agentTurn('started'))
        } else if (session.turn.proc === proc) {
          session.turn.sawTurn = true
        }
        break
      case 'turn/end': {
        const turn = session.turn
        if (!turn || turn.proc !== proc) break
        const data = asRecord(event.data)
        const reason = data?.reason as EventData['turn/end']['reason'] | undefined
        if (turn.command) {
          turn.sawTurn = true
          const err = this.turnEndFailure(reason, event.data, proc, turn)
          if (err) turn.lastError = err
          if (!turn.commandId) {
            turn.sawEarlyEnd = true
            turn.earlyEnd = reason
            turn.earlyEndData = event.data
          }
          break
        }
        session.turn = null
        this.settleTurnEnd(session, proc, turn, reason, event.data)
        break
      }
      case 'user/message': {
        const skills = catalogSkillsFromEvent(event)
        if (skills) {
          session.catalogSkills = skills
          this.announceCommands(session)
        }
        break
      }
      case 'compaction/start':
        if (session.turn?.proc === proc) session.turn.sawCompaction = true
        break
      case 'compaction/end': {
        if (session.turn?.proc === proc) {
          session.turn.sawCompaction = true
          const data = event.data as Partial<EventData['compaction/end']> | undefined
          const failure = data?.error ? extractFailure(data.error) : null
          if (failure && !session.turn.lastFailure) session.turn.lastFailure = failure
        }
        break
      }
      case 'assistant/message': {
        const data = event.data as Partial<EventData['assistant/message']> | undefined
        if (!data) break
        const tokens = tokenTotals(data.usage)
        if (session.turn?.proc === proc && tokens)
          session.turn.tokens = addTokenTotals(session.turn.tokens, tokens)
        const source = data.message?.source as { model?: unknown } | undefined
        if (session.turn?.proc === proc && typeof source?.model === 'string')
          session.turn.model = source.model
        if (session.turn?.proc === proc) {
          const { hasOutput, hasReasoning } = inspectAssistantContent(data.message?.content)
          if (hasOutput) session.turn.hasOutput = true
          if (hasReasoning) session.turn.sawReasoning = true
        }
        break
      }
      case 'tool/call':
      case 'tool/result':
      case 'todo/write':
      case 'job/registered':
      case 'job/settled':
        if (session.turn?.proc === proc) session.turn.hasOutput = true
        break
      case 'llm/retry': {
        const data = event.data as Partial<EventData['llm/retry']> | undefined
        const failure = extractFailure(data?.failure ?? data)
        if (session.turn?.proc === proc && failure) session.turn.lastFailure = failure
        break
      }
      case 'assistant/attempt': {
        const obj = asRecord(event.data)
        const failure = extractFailure(obj?.failure ?? obj?.error)
        if (session.turn?.proc === proc && failure) session.turn.lastFailure = failure
        break
      }
      case 'permission/preset': {
        const { preset } = event.data as EventData['permission/preset']
        if (preset !== session.preset && isMode(preset) && preset !== 'plan') {
          session.preset = preset
          this.config(session)
        }
        break
      }
      case 'plan/mode': {
        const { active } = event.data as EventData['plan/mode']
        if (active !== session.plan) {
          session.plan = active
          this.config(session)
        }
        break
      }
      case 'agent-preset/selected': {
        const { agentPreset } = event.data as EventData['agent-preset/selected']
        if (
          this.profile === DSH_SDK_PRESET_PROFILE &&
          typeof agentPreset === 'string' &&
          agentPreset
        ) {
          const changed = session.agentPreset !== agentPreset || !session.agentPresetLocked
          session.agentPreset = agentPreset
          session.agentPresetLocked = true
          if (changed) this.config(session)
        }
        break
      }
      case 'model/selection': {
        const data = event.data as EventData['model/selection']
        const dshProvider = session.options.providerLaunch?.dshProvider
        if (dshProvider) {
          if (
            data.provider === dshProvider.providerKey &&
            data.model === dshProvider.model &&
            data.reasoningEffort &&
            this.providerEfforts(session).includes(data.reasoningEffort) &&
            session.effort !== data.reasoningEffort
          ) {
            session.effort = data.reasoningEffort
            this.config(session)
          }
          break
        }
        const model = choiceOf(this.models, data.provider, data.model)
        if (!model) break
        session.model = model.value
        if (data.reasoningEffort && model.efforts.includes(data.reasoningEffort))
          session.effort = data.reasoningEffort
        break
      }
      default: {
        if (
          event.type === 'error' ||
          event.type.endsWith('/error') ||
          event.type.endsWith('.error')
        ) {
          const failure = extractFailure(event.data)
          if (session.turn?.proc === proc && failure) session.turn.lastFailure = failure
        }
        break
      }
    }
  }

  private stderrDetail(proc: Proc, turn: Turn): string | null {
    return (
      extractDshStderrDetail(turn.stderr, false) ??
      (!proc.hadCompletedTurn ? extractDshStderrDetail(proc.startupStderr, true) : null)
    )
  }

  private turnEndFailure(
    reason: EventData['turn/end']['reason'] | undefined,
    rawData: unknown,
    proc: Proc,
    turn: Turn,
  ): Error | null {
    const reasonObj = asRecord(reason)
    const kind = typeof reasonObj?.kind === 'string' ? reasonObj.kind : undefined
    const explicitReasonError =
      kind === 'error' ||
      kind === 'failed' ||
      (reasonObj !== null &&
        reasonObj.error !== undefined &&
        reasonObj.error !== null &&
        reasonObj.error !== false)
    if (!explicitReasonError) return null
    const fromReason =
      extractFailure(reasonObj?.error ?? reasonObj) ??
      extractFailure(asRecord(rawData)?.error ?? asRecord(rawData)?.failure)
    if (fromReason?.message) return turnError(fromReason)
    if (turn.lastFailure?.message) {
      return turnError({
        message: turn.lastFailure.message,
        code: fromReason && fromReason.code !== 'UNKNOWN' ? fromReason.code : turn.lastFailure.code,
        ...(fromReason?.status !== undefined
          ? { status: fromReason.status }
          : turn.lastFailure.status !== undefined
            ? { status: turn.lastFailure.status }
            : {}),
      })
    }
    const detail = this.stderrDetail(proc, turn)
    if (detail) {
      return turnError({
        message: detail,
        code: fromReason?.code ?? 'UNKNOWN',
        ...(fromReason?.status !== undefined ? { status: fromReason.status } : {}),
      })
    }
    return turnError(fromReason ?? { message: t('notice.turnFailed'), code: 'UNKNOWN' })
  }

  private emptyTurnError(session: Session, proc: Proc, turn: Turn, reasonKind: string): Error {
    if (turn.lastFailure) {
      const detail =
        turn.lastFailure.message.trim() ||
        this.stderrDetail(proc, turn) ||
        (turn.lastFailure.code !== 'UNKNOWN'
          ? turn.lastFailure.code
          : turn.lastFailure.status !== undefined
            ? `HTTP ${turn.lastFailure.status}`
            : '')
      const err = turnError({
        ...turn.lastFailure,
        message:
          detail || (turn.sawReasoning ? t('dsh.emptyReplyAfterReasoning') : t('dsh.emptyReply')),
      })
      this.hooks.log(
        'warn',
        `DeepSeek Harness turn ended empty for ${session.id} (reason=${reasonKind}); surfacing captured error: ${redactLogText(err.message).slice(0, 240)}`,
      )
      return err
    }
    const detail = this.stderrDetail(proc, turn)
    if (detail) {
      this.hooks.log(
        'warn',
        `DeepSeek Harness turn ended empty for ${session.id} (reason=${reasonKind}); surfacing stderr: ${detail.slice(0, 240)}`,
      )
      return new AgentRequestError('agent_error', t('dsh.emptyReplyWithDetail', { detail }))
    }
    const message = turn.sawReasoning ? t('dsh.emptyReplyAfterReasoning') : t('dsh.emptyReply')
    this.hooks.log(
      'warn',
      `DeepSeek Harness turn ended empty for ${session.id} (reason=${reasonKind}${turn.sawReasoning ? ', reasoningOnly=true' : ''})`,
    )
    return new AgentRequestError('agent_error', message)
  }

  private settleTurnEnd(
    session: Session,
    proc: Proc,
    turn: Turn,
    reason: EventData['turn/end']['reason'] | undefined,
    rawData: unknown,
  ): void {
    if (proc.cancelling || this.done) {
      proc.cancelling = false
      turn.cancelled = true
      turn.resolve(this.result(turn, 'cancelled'))
      return
    }
    const explicitError = this.turnEndFailure(reason, rawData, proc, turn)
    if (explicitError) {
      turn.reject(explicitError)
      return
    }
    const mapped = stopReason(reason)
    if (mapped === 'cancelled') {
      turn.cancelled = true
      turn.resolve(this.result(turn, mapped))
      return
    }
    if (mapped === 'end_turn' && !turn.hasOutput) {
      if (reason?.kind === 'forked' || (turn.own && !turn.lastFailure)) {
        turn.resolve(this.result(turn, mapped))
        return
      }
      turn.reject(this.emptyTurnError(session, proc, turn, reason?.kind ?? 'unknown'))
      return
    }
    if (mapped === 'end_turn' && turn.hasOutput) {
      proc.hadCompletedTurn = true
      proc.startupStderr = ''
    }
    turn.resolve(this.result(turn, mapped))
  }

  private lockAgentPreset(session: Session): void {
    if (this.profile !== DSH_SDK_PRESET_PROFILE || session.agentPresetLocked) return
    session.agentPresetLocked = true
    if (this.targets.has(session.id)) this.config(session)
  }

  private config(session: Session): void {
    this.deliver(session.id, {
      patches: [{ op: 'session.update', changes: { config: this.options(session) } }],
      effects: [],
    })
  }

  /** The id of the session's model, which its usage is counted under. */
  private modelId(session: Session): string {
    const dshProvider = session.options.providerLaunch?.dshProvider
    if (dshProvider) return dshProvider.model
    return this.models.find((choice) => choice.value === session.model)?.model ?? session.model
  }

  private result(turn: Turn, reason: StopReason): PromptResult {
    return {
      stopReason: reason,
      tokens: turn.tokens,
      models: turn.tokens && turn.model ? [{ model: turn.model, tokens: turn.tokens }] : [],
    }
  }

  private deliver(sessionId: string, output: MapperOutput): void {
    const target = this.targets.get(sessionId)
    if (target) target.apply(output)
    else this.hold(sessionId, () => output)
  }

  /**
   * Keeps an event for a session no target is registered for yet, as a subagent's first ones, to
   * map once its target comes, against its thread.
   */
  private hold(sessionId: string, map: Deferred): void {
    if (this.unregistered.has(sessionId) || this.pendingCount >= PENDING_EVENTS) return
    const list = this.pending.get(sessionId) ?? []
    list.push(map)
    this.pending.set(sessionId, list)
    this.pendingCount++
  }

  // What dsh asks.

  private async serve(
    session: Session,
    proc: Proc,
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (proc.stopping || (session.proc !== null && session.proc !== proc)) {
      if (method === 'approval/request') return { outcome: 'cancelled' }
      if (method === 'user-question/ask') return { cancelled: true }
    }
    switch (method) {
      case 'approval/request':
        return {
          outcome: await this.approve(session, proc, params as ApprovalRequestParams, signal),
        }
      case 'user-question/ask':
        return this.ask(session, proc, params as QuestionRequest, signal)
      default:
        throw new RpcError(-32601, `Kettu does not answer ${method}`)
    }
  }

  private targetFor(sessionId: string): SessionTarget | null {
    return this.targets.get(sessionId) ?? null
  }

  private async approve(
    session: Session,
    proc: Proc,
    params: ApprovalRequestParams,
    signal: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const target = this.targetFor(params.sessionId)
    if (!target || !params.callId) return 'cancelled'
    const request = {
      toolCallId: params.callId,
      toolEntryId: toolEntryId(target.context(), params.callId),
      output: { patches: [], effects: [] },
      options: [
        { id: OPTION.allow, name: t('permission.allowOnce'), kind: 'allow_once' as const },
        { id: OPTION.reject, name: t('dsh.permission.reject'), kind: 'reject_once' as const },
      ],
    }
    // 会话已切到完全访问（含正在运行的回合与已启动原生子代理）时自动放行，但先遵守 PLUG-7 插件预检。
    if (!session.plan && session.preset === 'danger-full-access') {
      if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
        const denied = await target.checkPermissionPlugin(request, signal)
        if (denied !== null) {
          const picked = optionAnswer(denied)
          return picked === 'cancelled' ? 'cancelled' : 'rejected'
        }
      }
      return 'allowed-once'
    }
    proc.openApprovals++
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(request, signal)
    } catch {
      return 'cancelled'
    } finally {
      proc.openApprovals = Math.max(0, proc.openApprovals - 1)
    }
    const picked = optionAnswer(answer)
    if (picked === 'cancelled') return 'cancelled'
    return picked.optionId === OPTION.allow ? 'allowed-once' : 'rejected'
  }

  private async ask(
    session: Session,
    proc: Proc,
    request: QuestionRequest,
    signal: AbortSignal,
  ): Promise<QuestionResult> {
    const target = this.targetFor(request.sessionId)
    if (!target || request.questions.length === 0) return { cancelled: true }
    const mapper = this.children.get(request.sessionId)?.mapper ?? session.mapper
    const abort = new AbortController()
    proc.questions.set(request.requestId, abort)
    const both = AbortSignal.any([signal, abort.signal])
    try {
      const review = request.questions.length === 1 ? request.questions[0]! : null
      if (review?.intent?.kind === 'plan-review') {
        const callId = review.intent.callId ?? mapper.openCall('exit_plan_mode', target.context())
        if (!callId) return { cancelled: true }
        const approve = review.intent.approve
        const answer = await target.requestPermission(
          {
            toolCallId: callId,
            toolEntryId: toolEntryId(target.context(), callId),
            output: { patches: [], effects: [] },
            options: [
              {
                id: OPTION.approve,
                name: t('dsh.plan.approve'),
                kind: 'allow_once',
                preferred: true,
              },
              {
                id: OPTION.keep,
                name: t('permission.exitPlan.keepPlanning'),
                kind: 'reject_once',
                note: true,
              },
            ],
            plan: review.detail ?? '',
          },
          both,
        )
        const picked = optionAnswer(answer)
        return planAnswer(review, approve, picked === 'cancelled' ? null : picked)
      }
      const callId = mapper.openCall('ask_user_question', target.context())
      if (!callId) return { cancelled: true }
      const first = request.questions[0]!
      const answer = await target.requestPermission(
        {
          toolCallId: callId,
          toolEntryId: toolEntryId(target.context(), callId),
          output: { patches: [], effects: [] },
          options: [
            ...(first.options ?? []).map((option, index) => ({
              id: `answer:${index}`,
              name: option.label,
              kind: 'allow_once' as const,
              ...(option.description ? { description: option.description } : {}),
            })),
            { id: OTHER_ANSWER, name: t('question.other'), kind: 'reject_once' as const },
          ],
          questions: request.questions.map((question) => ({
            header: question.header ?? '',
            question: question.question,
            multiSelect: question.multiSelect === true,
            options: (question.options ?? []).map((option) => ({
              label: option.label,
              ...(option.description ? { description: option.description } : {}),
            })),
            allowsText: true,
            secret: false,
          })),
        },
        both,
      )
      return questionResult(request, answer)
    } catch {
      return { cancelled: true }
    } finally {
      if (proc.questions.get(request.requestId) === abort) {
        proc.questions.delete(request.requestId)
      }
    }
  }

  async stopTask(id: string, taskId: string): Promise<void> {
    this.assertOpen()
    const opts = { isOpen: () => !this.done, control: this.jobs?.processControl }
    const p = { sessions: this.sessions, children: this.children, id, taskId, ctx: this.context }
    return stopDshJob(p, opts, (o) => this.deliver(id, o))
  }

  // Helpers.

  private requireSession(sessionId: string): Session {
    this.assertOpen()
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new AgentRequestError('agent_error', t('agentRun.noSession', { id: sessionId }), -32002)
    }
    return session
  }

  private assertOpen(): void {
    if (this.done) throw new AgentRequestError('closed', 'DeepSeek Harness stopped')
  }

  private requestError(error: unknown): Error {
    if (error instanceof AgentRequestError) return error
    if (error instanceof RpcClosed)
      return new AgentRequestError('closed', 'DeepSeek Harness stopped')
    if (error instanceof RpcError)
      return new AgentRequestError('agent_error', error.message, error.code)
    return new AgentRequestError('agent_error', (error as Error)?.message ?? String(error))
  }
}

/** Events the mapper takes no part of and nobody needs to hear about. */
const QUIET = new Set([
  'system/message',
  'user/message',
  'developer/message',
  'request/header',
  'step/start',
  'step/end',
  'turn/end',
  'agent/inbox/spliced',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'approval/asked',
  'approval/decided',
  'plan/mode',
  'model/selection',
  'session/title',
  'command/run',
  'command/done',
  'assistant/attempt',
  'llm/retry-started',
  'subagent/descriptor',
  'subagent/model-selection-policy',
  'working-directory/change',
  'workspace-root/change',
  'environment/change',
  'session-log-deepseek/delivery-accepted',
  'compaction/summary',
  'compaction/prune',
  'image/offload',
  'goal/change',
  'agent-preset/selected',
  'web/deepseek-search-llm-request',
  'deliverables/presented',
  'action-cards/decision',
  'schedule/change',
])

function agentTurn(
  phase: 'started' | 'ended' | 'failed',
  result?: PromptResult,
  error?: unknown,
): MapperOutput {
  if (phase === 'started')
    return { patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] }
  if (phase === 'ended')
    return { patches: [], effects: [{ kind: 'agentTurn', phase: 'ended', result: result! }] }
  return { patches: [], effects: [{ kind: 'agentTurn', phase: 'failed', error }] }
}
