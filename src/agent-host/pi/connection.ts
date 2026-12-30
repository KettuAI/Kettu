// Pi through its RPC mode: one `pi --mode rpc` process per open session, the user's own pi, spoken
// to over JSON lines on its stdio. A process holds one session, so a session that is closed loses
// its process and the next use starts another on the session's file; a fork starts one from a copy
// pi makes. By default interactive sessions keep Pi native without injecting permission modes or
// tool interception. When the user opts in via Settings > Agents > Pi (on Pi >= 1.0.0), or when
// `SessionOptions.enforcePermissions` is set for Routine/workflow/Bot scopes, Kettu's extension
// intercepts every `tool_call` and routes it through Kettu's managed permission modes (`default`,
// `accept-edits`, `auto`, `plan`, `full-access`) without restarting the Pi process.

import type { ChildProcess } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FSWatcher } from 'node:fs'
import { readFile, realpath, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { SessionBranchesResult } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type {
  ConfigOption,
  SessionUsage,
  StopReason,
  TokenTotals,
  ToolEntry,
  UserContent,
} from '@shared/thread'
import {
  AgentRequestError,
  RewindPointMissingError,
  type AgentConnection,
  type AgentInit,
  type CollectedTurn,
  type CollectOptions,
  type ConnectionHooks,
  type ForkPoint,
  type ListedSession,
  type ModelTokens,
  type OpenedSession,
  type PermissionAnswer,
  type PermissionRequest,
  type PromptBlock,
  type PromptOptions,
  type PromptResult,
  type RequeuedMessage,
  type RewindPoint,
  type RewoundSession,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  steersInEveryWay,
} from '../connection'
import type { HostedContext } from '../driver'
import { t } from '../i18n'
import { pathKey, samePath } from '../paths'
import {
  addTokenTotals,
  isAheadOnly,
  toolEntryId,
  type MapperContext,
  type MapperOutput,
} from '../session-updates'
import { compareVersions } from '../versions'
import {
  createPiAutoCompactState,
  loadPiAutoCompactPolicy,
  runPiAutoCompactCommand,
  syncPiAutoCompact,
  type PiAutoCompactState,
} from './auto-compact'
import { raceAbort } from '../race-abort'
import { paced, ReplayGate } from '../replay-pace'
import { ChildOutputDecoder } from '../stderr-decode'
import { commandList, parseCommand, queueMode, statsMessage, type ParsedCommand } from './commands'
import { readBefore, writtenBefore, type Before } from './before'
import { buildPiBranches, readPiSessionEntries, resolveEffectiveLeaf } from './branches'
import { dialogOf } from './dialogs'
import { PiExtensionUi } from './extension-ui'
import {
  EXTENSION_SINCE,
  EXIT_PLAN_TITLE,
  NAVIGATE_COMMAND,
  NAVIGATE_READY_STATUS,
  NAVIGATE_STATUS,
  NAVIGATE_VARIABLE,
  PERMISSION_AUTO_ALLOW_VARIABLE,
  PERMISSION_ENFORCED_VARIABLE,
  PERMISSION_GATE_VARIABLE,
  PERMISSION_MODES_VARIABLE,
  PERMISSION_NONCE_VARIABLE,
  TOOL_CHECK_TITLE,
  TOOL_CHECK_VARIABLE,
  PERMISSION_TITLE,
  PLAN_CHECK_TITLE,
  PROJECT_TRUST_VARIABLE,
  PROVIDERS_VARIABLE,
  piAutoAllowTools,
  piExtension,
  SCOPE_STATUS,
  SCOPE_VARIABLE,
  SKILL_ROOTS_FILE_VARIABLE,
  writePiSkillRootsFile,
} from './extension'
import { handMcpServers } from './mcp-extension'
import { buildPiPlanOptions, EXIT_PLAN_BUILD_MODES, parseExitPlanPayload } from './plan-approval'
import { PiToolLoopController } from './tool-loop'
import {
  checkWindowsCommandLineBudget,
  resolvePiWindowsCommand,
  type WindowsShimDeps,
} from './windows-launch'
import {
  buildPiPermission,
  parsePermissionGatePayload,
  PI_PERMISSION_ALLOW,
  type PiPermissionGatePayload,
  type PiPermissionRequestDetails,
} from './permissions'
import {
  evaluatePiPermission,
  optionsWithPiSessionGrant,
  PI_SESSION_ALLOW_OPTION_ID,
  PiSessionGrants,
  type PiPolicyContext,
} from './policy'
import {
  activeBranch,
  blockText,
  forkEntry,
  mcpTool,
  rewindEntry,
  SessionMapper,
  TIMESTAMP_REF_PREFIX,
  tokenTotals,
  toolPath,
  writesFile,
  type PiMapperHooks,
} from './mapper'
import {
  CONFIG,
  configOptions,
  DEFAULT_PI_MODE,
  hasModel,
  isPiMode,
  modelLevels,
  modelProviders,
  parseModelValue,
  parseScope,
  sameScope,
  type PiMode,
} from './options'
import type {
  PiCommandInfo,
  PiDisposition,
  PiEntry,
  PiEvent,
  PiImage,
  PiMessage,
  PiModel,
  PiState,
  PiStats,
  PiUiRequest,
} from './protocol'
import { PiClosed, PiCommandError, PiRpc } from './rpc'
import {
  findSessionFile,
  listSessionFiles,
  piAgentDir,
  piFolders,
  piSessionDir,
  readPiSessionEntriesFrom,
  removeSessionFile,
  type PiFolders,
} from './session-files'
import {
  buildInspectRpcCommand,
  classifySubagentWidget,
  extractModelFromEntries,
  filterForkedSubagentEntries,
  mapInspectReplyToOutput,
  parseAsyncStatusSnapshot,
  parseInspectReply,
  parsePiSubagentSessionId,
  parseSubagentNotifyRuns,
  parseSubagentToolDetails,
  PiSubagentRegistry,
  prepareSubagentBranchEntries,
  resolveSubagentSessionFile,
  scanParentFileForSubagentMeta,
  subagentFallbackNoticeOutput,
  subagentModelPatch,
  subagentTitleRepairPatch,
  summarizeSubagentUsage,
  type InspectReply,
  type SubagentDiffItem,
} from './subagents'
import { watchUntilGone } from '../watch-until-gone'

const START_TIMEOUT_MS = 60_000
const STATS_TIMEOUT_MS = 2_000
const ABORT_TIMEOUT_MS = 15_000
const SUBAGENT_INSPECT_TIMEOUT_MS = 5_000
const SUBAGENT_INSPECT_THROTTLE_MS = 2_500
const SUBAGENT_WATCH_DEBOUNCE_MS = 250
const SUBAGENT_WAKEUP_HANDOFF_MS = 2_000
const SUBAGENT_EMPTY_SETTLE_MS = 80
const PENDING_EVENTS = 2_000
const STDERR_TAIL = 2_000
const PAGE_SIZE = 50
const CHANGELOG_CHARS = 20_000
const RESOURCE_NOT_FOUND = -32002
const MAX_TIMER_MS = 2 ** 31 - 1
export const PI_SIGN_IN_METHOD = 'pi_terminal_login'
/** The first pi with `clear_queue`, without which a queued message cannot be taken back. */
const STEERING_SINCE = '0.84.4'
/** The first pi with `--no-approve` and extension `project_trust` hooks to isolate project extensions. */
const PROJECT_TRUST_SINCE = '1.8.0'
/** Pi's words when its model has no credentials, which a sign-in settles. */
const NEEDS_SIGN_IN = /api key|not configured|unauthorized|authentication|\/login/i

interface Turn {
  proc: Proc
  resolve(result: PromptResult): void
  reject(error: Error): void
  tokens: TokenTotals | null
  models: Map<string, TokenTotals>
  /** The error its latest reply ended with, which a retry that answers clears. */
  error: string | null
  /** Its latest reply ended as stopped or as cut at the output limit. */
  stop: 'aborted' | 'length' | null
  /** Pi started a run for it. */
  started: boolean
  /** Started by pi itself between Kettu's turns, such as for a message left in its queue. */
  own: boolean
  /** Reports the user prompt's timestamp reference once pi echoes it, for edit-from-here rewind. */
  sent?: (ref: string) => void
}

interface Proc {
  child: ChildProcess
  rpc: PiRpc
  /** Stops the process as a stop of the agent does: EOF, then its whole tree. */
  stop: AbortController
  ready: Promise<void>
  stopping: boolean
  /** The user stopped this process's turn or command. */
  cancelling: boolean
  /** Whether Kettu's extension registered its internal tree navigation command in this process. */
  treeNavReady: boolean
  /** Per-process nonce authenticating Kettu's extension permission gate; null when gate is off. */
  permissionNonce: string | null
  /** What the files of `write` calls held, by call, for this process. */
  befores: Map<string, { file: string; text: Promise<Before> }>
  /** Process launch + handshake duration in milliseconds, captured once `ready` resolves. */
  coldStartMs: number | null
  /** True once a prompt turn has run on this process (distinguishes warm vs fresh cold start). */
  used: boolean
  /** The end of what it wrote to stderr, which says why a start failed. */
  stderr: string
  /** Stateful stderr decoder handling Windows ANSI/OEM code-page messages cleanly. */
  stderrDecoder: ChildOutputDecoder
  /** Per-launch skill-roots manifest file to remove on process exit if not already unlinked. */
  skillRootsFile: string | null
  /** Last non-JSON line written to stdout before startup completed, as fallback start context. */
  stdoutGarbage: string | null
  /** Last error notification emitted by an extension before the process exited. */
  lastNotifyError: string | null
}

/** Outcome emitted by Kettu's Pi extension after invoking `ctx.navigateTree`. */
interface NavigationOutcome {
  ok: boolean
  cancelled?: boolean
  error?: string
}

/** Live incremental `.jsonl` reader and optional `fs.watch` handle for an opened Pi subagent. */
interface LiveSubagentTail {
  sessionId: string
  parentSessionId: string
  cwd: string
  file: string | null
  isFork: boolean
  offset: number
  forkResolved: boolean
  skippedParentCount: number
  mapper: SessionMapper
  watcher: FSWatcher | null
  debounce: ReturnType<typeof setTimeout> | null
  reading: boolean
  pendingRead: boolean
  lastInspectAt: number
  inspectPending: boolean
}

/** Pending permission gate wait tracked for live re-evaluation on mode or grant changes. */
interface PendingGate {
  requestId: string
  proc: Proc
  dialog: { abort: AbortController; proc: Proc; answered: boolean }
  payload: PiPermissionGatePayload
  details: PiPermissionRequestDetails
  request: PermissionRequest
  abort: AbortController
  autoAllowed: boolean
  pluginDenied: boolean
  pluginChecked: boolean
  rechecking: boolean
}

/** Original payload of a steered message waiting in Pi's steering queue. */
interface PendingSteer {
  text: string
  images: readonly PiImage[]
  content?: readonly UserContent[]
  acked: boolean
}

/** Per-prompt cancellation handle while a prompt waits for `ready()` before dispatching RPCs. */
interface PendingPrompt {
  cancelled: boolean
  cancel(): void
}

function hasStructuredContent(content: readonly UserContent[]): boolean {
  return content.some((item) => item.type !== 'text' || item.command !== undefined)
}

interface Session {
  id: string
  cwd: string
  options: SessionOptions
  mapper: SessionMapper
  proc: Proc | null
  /** Most recently published process for this session (persists across stop() detaching proc). */
  ownerProc: Proc | null
  /** Shared in-flight startup handle so concurrent cold `ready()` calls spawn one process. */
  starting: { promise: Promise<Proc> } | null
  /** True once `closeSession()`, `attachSession()`, `discard()`, or `close()` retired this session. */
  closed: boolean
  /** Its file in pi's sessions folder; null while pi has written none, or for one never saved. */
  file: string | null
  /** Opened for Kettu's own use: nothing of it is saved or shown. */
  hidden: boolean
  /** Active Kettu-managed permission mode, or null when Pi < 1.0.0 lacks extension gate support. */
  mode: PiMode | null
  /** Last non-plan build mode before entering Plan mode, preferred on the Plan approval card. */
  prePlanMode: 'default' | 'accept-edits' | 'auto'
  /** Fine-grained session-scoped grants approved by the user on permission cards. */
  grants: PiSessionGrants
  /** Active permission gate requests awaiting user input, keyed by Pi request id. */
  pendingGates: Map<string, PendingGate>
  /** Tool calls the user approved when a plugin had them asked, until the gate lets them pass. */
  approvedTools: Set<string>
  model: PiModel | null
  level: string
  models: PiModel[]
  levels: string[]
  autoCompact: PiAutoCompactState
  scope: ReadonlySet<string> | null
  turn: Turn | null
  /** Per-prompt cancellation token while awaiting `ready()` before creating `turn` or `busy`. */
  pendingPrompt: PendingPrompt | null
  /** One of Kettu's own commands for pi runs, which a stop ends as it does a turn. */
  busy: boolean
  /** A parent session context compaction is currently in progress. */
  compacting: boolean
  /** A native tree branch switch is in progress for this session. */
  switching: boolean
  /** Pending extension-based tree navigations, keyed by request id. */
  navigations: Map<string, { proc: Proc; resolve: (outcome: NavigationOutcome) => void }>
  /** Messages in pi's queue, which a settled run leaves there. */
  queued: number
  /** Steered messages Kettu sent to Pi's steering queue, in FIFO order. */
  pendingSteers: PendingSteer[]
  /** Dialogs waiting for the user, by pi's id for the request. */
  dialogs: Map<string, { abort: AbortController; proc: Proc; answered: boolean }>
  /** Ephemeral status entries and text widgets published by native Pi extensions. */
  extensionUi: PiExtensionUi
  /** Whether background `pi-subagents` tasks are currently keeping this session alive. */
  subagentBackgroundActive: boolean
  /** Brief handoff window keeping `backgroundRunning: true` until `subagent-notify` starts a turn. */
  subagentWakeupHandoff: ReturnType<typeof setTimeout> | null
  /** Short grace timer before an empty `subagent-async` widget settles still-running async nodes. */
  subagentEmptySettle: ReturnType<typeof setTimeout> | null
  /** Pending `/subagents-inspect-rpc` requests keyed by `requestId`. */
  inspectWaiters: Map<
    string,
    {
      proc: Proc
      resolve: (reply: InspectReply | null) => void
      timer: ReturnType<typeof setTimeout>
    }
  >
  /** Serializes `/subagents-inspect-rpc` prompt commands on this parent session. */
  inspectQueue: Promise<void>
  /** Watched non-local subagent IDs waiting for the parent turn to settle before refreshing inspect. */
  pendingInspectRefresh: Set<string>
  /** The session's events are handled one after another. */
  events: Promise<void>
  /** The text of each reply, for a session Kettu prompts for itself. */
  collected: string[] | null
  /** Activity callback for an in-flight `collect` turn. */
  collectActivity: (() => void) | null
}

type Deferred = (ctx: MapperContext) => MapperOutput | null

type Start =
  { kind: 'new' } | { kind: 'resume'; file: string | null } | { kind: 'fork'; file: string }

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

function fileOf(uri: string): string | null {
  if (!uri.startsWith('file://')) return null
  try {
    return decodeURIComponent(new URL(uri).pathname)
  } catch {
    return null
  }
}

/**
 * Calls `fire` once a dialog's timeout of `ms` is up, and returns what stops it; null for no
 * timeout, which is also what a time that is not a positive finite number means. A timer holds at
 * most `MAX_TIMER_MS` and fires at once past it, so a longer time is waited out in steps.
 */
export function dialogTimeout(ms: number | undefined, fire: () => void): (() => void) | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  let timer: ReturnType<typeof setTimeout>
  const wait = (left: number): void => {
    const step = Math.min(left, MAX_TIMER_MS)
    timer = setTimeout(() => (left > step ? wait(left - step) : fire()), step)
  }
  wait(ms)
  return () => clearTimeout(timer)
}

/** `[@name](uri)`, the form a replay reads back as an attachment. */
function fileLink(name: string | null, uri: string): string {
  const shown = name ?? fileOf(uri)?.split('/').pop() ?? null
  return shown ? `[@${shown}](${uri})` : uri
}

/** Kettu's prompt as pi's: one text with the files it names, and its images beside it. */
export function promptMessage(blocks: readonly PromptBlock[]): {
  message: string
  images: PiImage[]
} {
  let message = ''
  const images: PiImage[] = []
  const line = (text: string): void => {
    if (message !== '' && !message.endsWith('\n')) message += '\n'
    message += `${text}\n`
  }
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        message += block.text
        break
      case 'image':
        images.push({ type: 'image', data: block.data, mimeType: block.mimeType })
        break
      case 'resource_link':
        line(fileLink(block.name, block.uri))
        break
      case 'audio':
        if (block.uri) line(fileLink(null, block.uri))
        break
      case 'resource': {
        const { uri } = block.resource
        line(
          'text' in block.resource
            ? `${fileLink(null, uri)}\n<context ref="${uri}">\n${block.resource.text}\n</context>`
            : fileLink(null, uri),
        )
        break
      }
    }
  }
  return { message: message.replace(/\n+$/, ''), images }
}

/** A failure of pi's as Kettu's error: a sign-in its model needs, or what pi said. */
export function commandError(error: unknown, name = 'Pi'): Error {
  if (error instanceof AgentRequestError) return error
  if (error instanceof PiClosed) return new AgentRequestError('closed', `${name} stopped`)
  const message = error instanceof Error ? error.message : String(error)
  if (
    error instanceof PiCommandError &&
    error.command === 'prompt' &&
    NEEDS_SIGN_IN.test(message)
  ) {
    return new AgentRequestError('auth_required', message)
  }
  return new AgentRequestError('agent_error', message)
}

/** The status a provider's error names, as pi writes it before the provider's own words. */
export function turnError(message: string): Error {
  const status = /^(\d{3})\b/.exec(message.trim())?.[1]
  return new AgentRequestError('agent_error', message, null, {
    ...(status ? { status: Number(status) } : {}),
  })
}

export interface PiLaunchDeps {
  /** Override Windows non-UTF-8 stderr fallback encoding (e.g. `'gb18030'`) in tests. */
  windowsStderrEncoding?: string
  /** Override Windows `.cmd`/`.bat` shim inspection helpers in tests. */
  shimDeps?: WindowsShimDeps
}

function dedupeSkillRoots(roots: readonly string[] | undefined): string[] {
  if (!roots || roots.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const root of roots) {
    if (!root || seen.has(root)) continue
    seen.add(root)
    out.push(root)
  }
  return out
}

export class PiConnection implements AgentConnection {
  readonly closed: Promise<void>
  private resolveClosed!: () => void
  private done = false
  private cli: string
  private readonly version: string | null
  /** Kettu's extension, once `initialize` wrote it for a pi that takes MCP servers from one. */
  private extension: string | null = null
  private readonly platform: Platform
  private folders: Promise<PiFolders> | null = null
  private readonly sessions = new Map<string, Session>()
  /** Each session's file once pi named it, kept after the session closed. */
  private readonly files = new Map<string, string>()
  /** Selected native leaf id per session, kept across close/reconnect until a new turn writes. */
  private readonly selectedLeaves = new Map<string, string | null>()
  /** Last active permission mode per session, preserved across idle close and reconnect. */
  private readonly sessionModes = new Map<string, PiMode>()
  /** The folder pi keeps each working directory's sessions in, once one named it. */
  private readonly sessionDirs = new Map<string, string>()
  private readonly targets = new Map<string, SessionTarget>()
  private readonly gate = new ReplayGate(() => {})
  private readonly pending = new Map<string, Deferred[]>()
  private readonly loopGuard = new PiToolLoopController()
  private readonly unregistered = new Set<string>()
  private pendingCount = 0
  /** Per-parent-session `pi-subagents` registries, kept across close/reopen for metadata lookup. */
  private readonly subagentRegistries = new Map<string, PiSubagentRegistry>()
  /** Active incremental `.jsonl` watchers for currently viewed Pi subagents, keyed by child ID. */
  private readonly subagentWatchers = new Map<string, LiveSubagentTail>()
  /** Cached parent `.jsonl` entry IDs for fork prefix deduplication, keyed by parent file path. */
  private readonly parentEntryIdCache = new Map<
    string,
    { size: number; mtimeMs: number; ids: Set<string> }
  >()

  constructor(
    private readonly context: HostedContext,
    private readonly deps: PiLaunchDeps = {},
  ) {
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve))
    const { spec } = context
    this.cli = spec.cli ?? spec.command
    this.version = context.cliVersion ?? null
    this.platform = context.platform ?? (process.platform as Platform)
  }

  get isClosed(): boolean {
    return this.done
  }

  /** A session Kettu opens for itself is never saved, so nothing of it stays in pi's history. */
  get hiddenSessions(): boolean {
    return true
  }

  get unpromptedSessions(): boolean {
    return true
  }

  /** Kettu's own `autoAllow` tools run without asking once Kettu's extension is active. */
  get allowsKettuTools(): boolean {
    return this.extension !== null
  }

  /** Whether Kettu-managed permission modes are enabled for interactive Pi sessions (off by default). */
  private permissionModesEnabled(): boolean {
    return this.context.piPermissionModes?.() === true
  }

  /** Kettu manages Pi's Full access mode via its extension gate whenever Pi >= 1.0.0. */
  offersFullAccess(): boolean {
    return this.extension !== null
  }

  /** Default permission mode for new interactive Pi sessions when Settings > Agents sets none. */
  async defaultMode(): Promise<string> {
    return DEFAULT_PI_MODE
  }

  private get hooks(): ConnectionHooks {
    return this.context.hooks
  }

  /** Whether the user's pi is `version` or later; false when it printed no version. */
  private since(version: string): boolean {
    return this.version !== null && compareVersions(this.version, version) >= 0
  }

  close(): void {
    if (this.done) return
    this.done = true
    for (const id of [...this.subagentWatchers.keys()]) {
      this.stopSubagentWatcher(id)
    }
    this.subagentRegistries.clear()
    this.parentEntryIdCache.clear()
    for (const session of this.sessions.values()) {
      session.closed = true
      session.starting = null
      const turn = session.turn
      session.turn = null
      session.queued = 0
      session.pendingSteers = []
      turn?.reject(new AgentRequestError('closed', 'Pi stopped'))
      this.endNavigations(session, 'Pi stopped')
      this.endInspectWaiters(session)
      this.clearSubagentEmptySettle(session)
      this.clearSubagentWakeupHandoff(session)
      this.endDialogs(session)
      this.clearExtensionUi(session)
      void this.stop(session)
    }
    this.resolveClosed()
  }

  async initialize(): Promise<AgentInit> {
    const dir = this.context.kettuDir
    if (dir && this.since(EXTENSION_SINCE)) {
      try {
        this.extension = await piExtension(dir)
      } catch (error) {
        // Unwritten, pi runs by itself, only without Kettu's tools.
        this.hooks.log('warn', `Could not write Kettu's extension: ${(error as Error).message}`)
      }
    }
    const tools = this.extension !== null
    return {
      name: 'Pi',
      version: this.version,
      capabilities: {
        loadSession: true,
        listSessions: true,
        resumeSession: true,
        closeSession: true,
        deleteSession: true,
        forkSession: true,
        forkAtMessage: true,
        // Pi cuts conversation history natively via RPC `fork`; disk file edits stay untouched.
        rewind: true,
        branches: true,
        ownTitles: null,
        logout: false,
        ...steersInEveryWay(this.since(STEERING_SINCE)),
        // Pi takes MCP servers through Kettu's extension, which registers them with its own MCP.
        mcpHttp: tools,
        mcpSse: false,
        mcpStdio: tools,
        prompt: { image: true, audio: false, embeddedContext: true },
      },
      // Pi signs in to its model providers in its own terminal UI, with `/login`.
      authMethods: [
        {
          id: PI_SIGN_IN_METHOD,
          name: t('pi.auth.terminal'),
          description: t('pi.auth.terminalDescription'),
          type: 'terminal',
          command: this.cli,
          args: [],
          env: {},
        },
      ],
      raw: { version: this.version, extension: tools },
    }
  }

  authenticate(methodId: string): Promise<void> {
    return Promise.reject(
      new AgentRequestError('agent_error', `${methodId} signs in in a terminal`, -32602),
    )
  }

  logout(): Promise<void> {
    return Promise.reject(new AgentRequestError('agent_error', 'Pi has no sign-out of its own'))
  }

  // Sessions.

  /** Whether its tools go past the host before they run. */
  private watchesTools(session: Session): boolean {
    return session.options.watchTools === true || this.context.toolPlugins?.() === true
  }

  /** Maps `SessionOptions.enforcePermissions` / `enforcedPermissionMode` to Pi's policy tier. */
  private enforcedModeOf(options: SessionOptions): PiMode | null {
    if (!options.enforcePermissions) return null
    if (options.fullAccess) return 'full-access'
    switch (options.enforcedPermissionMode) {
      case 'full-access':
        return 'full-access'
      case 'auto':
        return 'auto'
      case 'accept-edits':
        return 'accept-edits'
      case 'ask':
      default:
        return 'default'
    }
  }

  private initialMode(options: SessionOptions, remembered?: PiMode): PiMode | null {
    if (!this.extension || !this.since(EXTENSION_SINCE)) return null
    if (options.hidden === 'side' || !this.permissionModesEnabled()) return null
    if (options.enforcePermissions) {
      return this.enforcedModeOf(options) ?? 'default'
    }
    if (options.fullAccess) return 'full-access'
    return remembered ?? DEFAULT_PI_MODE
  }

  private createSessionMapper(session: Session): SessionMapper {
    const hooks: PiMapperHooks = {
      onSubagentNotify: ({ content, details, replaying }) => {
        if (!session.id || session.hidden) return
        const runs = parseSubagentNotifyRuns(details, content)
        if (runs.length === 0) return
        const registry = this.subagentRegistry(session.id)
        const diffs = registry.applyNotify(runs)
        this.deliverSubagentDiffs(session, diffs, replaying)
        if (!replaying && session.subagentEmptySettle && !registry.hasRunningAsync()) {
          this.clearSubagentEmptySettle(session)
          this.updateSubagentBackground(session, false)
        }
      },
      onSubagentToolUpdate: ({ toolCallId, args, partialResult }) => {
        if (!session.id || session.hidden) return
        const runs = parseSubagentToolDetails(
          args,
          partialResult?.details,
          false,
          toolCallId,
          false,
        )
        if (runs.length === 0) return
        const diffs = this.subagentRegistry(session.id).applyToolRuns(runs, false, toolCallId)
        this.deliverSubagentDiffs(session, diffs, false)
      },
      onSubagentToolEnd: (call) => {
        if (!session.id || session.hidden) return
        const diffs = this.subagentRegistry(session.id).applyToolEnd(call)
        this.deliverSubagentDiffs(session, diffs, call.replaying)
      },
    }
    return new SessionMapper(session.cwd, hooks)
  }

  private blank(cwd: string, options: SessionOptions, rememberedMode?: PiMode): Session {
    const mode = this.initialMode(options, rememberedMode)
    const prePlanMode =
      mode === 'default' || mode === 'accept-edits' || mode === 'auto' ? mode : 'auto'
    const session: Session = {
      id: '',
      cwd,
      options,
      mapper: null as unknown as SessionMapper,
      proc: null,
      ownerProc: null,
      starting: null,
      closed: false,
      file: null,
      hidden: options.hidden !== undefined,
      mode,
      prePlanMode,
      grants: new PiSessionGrants(this.platform),
      pendingGates: new Map(),
      approvedTools: new Set(),
      model: null,
      level: 'off',
      models: [],
      levels: [],
      autoCompact: createPiAutoCompactState(),
      scope: null,
      turn: null,
      pendingPrompt: null,
      busy: false,
      compacting: false,
      switching: false,
      navigations: new Map(),
      queued: 0,
      pendingSteers: [],
      dialogs: new Map(),
      extensionUi: new PiExtensionUi(),
      subagentBackgroundActive: false,
      subagentWakeupHandoff: null,
      subagentEmptySettle: null,
      inspectWaiters: new Map(),
      inspectQueue: Promise.resolve(),
      pendingInspectRefresh: new Set(),
      events: Promise.resolve(),
      collected: null,
      collectActivity: null,
    }
    session.mapper = this.createSessionMapper(session)
    return session
  }

  /** Starts a session's process and takes the session in, once pi named it and has a model. */
  private async open(session: Session, start: Start, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const { env, spec } = this.context
    session.autoCompact.policy = await loadPiAutoCompactPolicy(env, spec.env, this.platform)
    syncPiAutoCompact(session)
    const proc = await this.launch(session, start)
    if (this.done || session.closed) {
      void this.stop(session, proc)
      throw new AgentRequestError('closed', 'Pi stopped')
    }
    session.proc = proc
    session.ownerProc = proc
    const abort = (): void => void this.stop(session, proc)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) {
        abort()
        signal.throwIfAborted()
      }
      await raceAbort(proc.ready, signal)
      signal?.throwIfAborted()
      if (session.models.length === 0 && !hasModel(session.model)) {
        throw new AgentRequestError('auth_required', t('pi.auth.required'))
      }
    } catch (error) {
      if (session.proc === proc) session.proc = null
      const failure = signal?.aborted
        ? (signal.reason ?? new Error('Aborted'))
        : this.startError(error, proc, start)
      void this.stop(session, proc)
      if (!signal?.aborted && start.kind === 'resume' && session.id) {
        this.dropPending(session.id)
        if (
          error instanceof PiClosed ||
          (failure instanceof AgentRequestError && failure.code === RESOURCE_NOT_FOUND)
        ) {
          this.files.delete(session.id)
          this.selectedLeaves.delete(session.id)
        }
      }
      if (start.kind === 'fork' && session.file && session.file !== start.file) {
        const file = session.file
        session.file = null
        void removeSessionFile(file).catch(() => {})
      }
      throw failure
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    this.sessions.set(session.id, session)
    if (!session.hidden) {
      if (session.mode !== null) this.sessionModes.set(session.id, session.mode)
      const target = this.targets.get(session.id)
      if (target) this.syncExtensionUi(session, target)
      this.announceCommands(session, proc)
    }
  }

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    this.assertOpen()
    const session = this.blank(cwd, options)
    await this.open(session, { kind: 'new' }, options.signal)
    return { sessionId: session.id, ...this.setup(session) }
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.assertOpen()
    const session = await this.attachSession(sessionId, cwd, options)
    const preferred = this.preferredLeaf(sessionId, options)
    if (typeof preferred === 'string' && preferred !== '') {
      await this.syncPreferredLeaf(session, session.proc!, preferred)
    }
    return this.setup(session)
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.assertOpen()
    const session = await this.attachSession(sessionId, cwd, options)
    const proc = session.proc!
    const preferred = this.preferredLeaf(sessionId, options)
    const history = await this.syncPreferredLeaf(session, proc, preferred)
    await this.replayEntries(session, history.entries, history.leafId, options.signal)
    await this.readStats(session, proc)
    return this.setup(session)
  }

  /** The session with a process of its own on its file, started anew with `options`. */
  private async attachSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ): Promise<Session> {
    const existing = this.sessions.get(sessionId)
    if (existing?.turn || existing?.busy || existing?.switching || existing?.pendingPrompt) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    if (existing) {
      // Its servers and their tokens are the process's, so it starts again with the new ones.
      existing.closed = true
      existing.starting = null
      this.sessions.delete(sessionId)
      await this.stop(existing)
    }
    const file = await this.fileOf(sessionId, cwd)
    const session = this.blank(cwd, options, this.sessionModes.get(sessionId))
    session.id = sessionId
    await this.open(session, { kind: 'resume', file }, options.signal)
    return session
  }

  /** Reads the native branch tree of a Pi session, live via RPC or directly from its JSONL file. */
  async listBranches(
    sessionId: string,
    cwd: string,
    preferredLeafId?: string | null,
  ): Promise<SessionBranchesResult> {
    this.assertOpen()
    const existing = this.sessions.get(sessionId)
    const proc = existing?.proc
    if (existing && proc && !proc.stopping) {
      try {
        await proc.ready
        const history = await proc.rpc.request<{ entries?: PiEntry[]; leafId?: string | null }>({
          type: 'get_entries',
        })
        const entries = Array.isArray(history?.entries) ? history.entries : []
        const leafId = resolveEffectiveLeaf(entries, history?.leafId ?? null)
        return buildPiBranches(entries, leafId)
      } catch (error) {
        throw commandError(error)
      }
    }
    const file = await this.fileOf(sessionId, existing?.cwd ?? cwd)
    if (!file) {
      return { activeLeafId: null, branchCount: 0, hasBranches: false, nodes: [] }
    }
    try {
      const stored = await readPiSessionEntries(file)
      const preferred =
        preferredLeafId !== undefined ? preferredLeafId : this.selectedLeaves.get(sessionId)
      const leafId = resolveEffectiveLeaf(stored.entries, stored.leafId, preferred)
      return buildPiBranches(stored.entries, leafId)
    } catch (error) {
      throw new AgentRequestError('agent_error', (error as Error).message)
    }
  }

  /**
   * Switches a Pi session's native active branch to `branchId`, then replays the active root-to-leaf
   * path to the registered target. Strictly rejects while a turn, dialog or switch is active.
   */
  async switchBranch(
    sessionId: string,
    cwd: string,
    branchId: string,
    options: SessionOptions = {},
    beforeReplay?: () => void,
  ): Promise<{ setup: SessionSetup; branches: SessionBranchesResult }> {
    this.assertOpen()
    const existing = this.sessions.get(sessionId)
    if (
      existing &&
      (existing.turn ||
        existing.busy ||
        existing.switching ||
        existing.pendingPrompt ||
        existing.dialogs.size > 0)
    ) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const session =
      existing && existing.proc && !existing.proc.stopping
        ? existing
        : await this.attachSession(sessionId, cwd, options)
    if (
      session.turn ||
      session.busy ||
      session.switching ||
      session.pendingPrompt ||
      session.dialogs.size > 0
    ) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    session.switching = true
    try {
      const proc = await this.ready(session)
      let history: { entries?: PiEntry[]; leafId?: string | null }
      try {
        history = await proc.rpc.request({ type: 'get_entries' })
      } catch (error) {
        throw commandError(error)
      }
      let entries = Array.isArray(history?.entries) ? history.entries : []
      if (!entries.some((entry) => entry.id === branchId)) {
        throw new AgentRequestError('agent_error', t('pi.branch.notFound'))
      }
      let leafId = history?.leafId ?? null
      if (leafId !== branchId) {
        await this.navigateProc(session, proc, branchId)
        try {
          history = await proc.rpc.request({ type: 'get_entries' })
        } catch (error) {
          throw commandError(error)
        }
        entries = Array.isArray(history?.entries) ? history.entries : []
        leafId = history?.leafId ?? null
        await this.refresh(session, proc).catch(() => {})
      }
      this.selectedLeaves.set(sessionId, leafId)
      beforeReplay?.()
      await this.replayEntries(session, entries, leafId, options.signal)
      await this.readStats(session, proc)
      return {
        setup: this.setup(session),
        branches: buildPiBranches(entries, leafId),
      }
    } finally {
      session.switching = false
    }
  }

  /** Replays the active branch into the session target with a fresh mapper state. */
  private async replayEntries(
    session: Session,
    entries: readonly PiEntry[],
    leafId: string | null,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const { proc } = session
    session.mapper = this.createSessionMapper(session)
    session.mapper.setContextWindow(session.model?.contextWindow)
    syncPiAutoCompact(session)
    await this.gate.run(session.id, () =>
      paced(
        activeBranch(entries, leafId),
        (entry) => void this.deliver(session.id, (ctx) => session.mapper.entry(entry, ctx)),
        {
          signal,
          check: () => {
            this.assertOpen()
            if (session.proc !== proc) throw new AgentRequestError('closed', 'Pi stopped')
          },
        },
      ),
    )
  }

  /** Remembered leaf preference: explicit option from host record wins over in-memory cache. */
  private preferredLeaf(sessionId: string, options: SessionOptions): string | null | undefined {
    if ('branchLeafId' in options && options.branchLeafId !== undefined) {
      this.selectedLeaves.set(sessionId, options.branchLeafId)
      return options.branchLeafId
    }
    return this.selectedLeaves.get(sessionId)
  }

  /**
   * Reads `get_entries` from `proc` and, when a remembered `preferredLeafId` differs from Pi's
   * default leaf and still exists in the tree, navigates Pi natively to restore that branch.
   */
  private async syncPreferredLeaf(
    session: Session,
    proc: Proc,
    preferredLeafId: string | null | undefined,
  ): Promise<{ entries: PiEntry[]; leafId: string | null }> {
    let history: { entries?: PiEntry[]; leafId?: string | null }
    try {
      history = await proc.rpc.request({ type: 'get_entries' })
    } catch (error) {
      throw commandError(error)
    }
    let entries = Array.isArray(history?.entries) ? history.entries : []
    let leafId = history?.leafId ?? null
    if (
      typeof preferredLeafId === 'string' &&
      preferredLeafId !== '' &&
      leafId !== preferredLeafId &&
      entries.some((entry) => entry.id === preferredLeafId)
    ) {
      await this.navigateProc(session, proc, preferredLeafId)
      try {
        history = await proc.rpc.request({ type: 'get_entries' })
      } catch (error) {
        throw commandError(error)
      }
      entries = Array.isArray(history?.entries) ? history.entries : []
      leafId = history?.leafId ?? null
      await this.refresh(session, proc).catch(() => {})
    }
    return { entries, leafId }
  }

  /**
   * Moves Pi's active native tree leaf via top-level RPC `navigate_tree` when supported, falling
   * back to Kettu's extension command (`ctx.navigateTree`) for official Pi builds whose RPC mode
   * exposes tree navigation only through extension command contexts.
   */
  private async navigateProc(session: Session, proc: Proc, targetId: string): Promise<void> {
    try {
      const result = await proc.rpc.request<{ cancelled?: boolean } | undefined>({
        type: 'navigate_tree',
        targetId,
        summarize: false,
      })
      if (result?.cancelled) {
        throw new AgentRequestError('agent_error', t('pi.branch.cancelled'))
      }
      return
    } catch (error) {
      if (
        !(error instanceof PiCommandError) ||
        !/unknown command|unsupported/i.test(error.message)
      ) {
        throw commandError(error)
      }
    }

    if (!proc.treeNavReady && this.extension) {
      const listed = await proc.rpc
        .request<{ commands?: PiCommandInfo[] }>({ type: 'get_commands' })
        .then((data) => (Array.isArray(data?.commands) ? data.commands : []))
        .catch(() => [] as PiCommandInfo[])
      if (listed.some((cmd) => cmd.name === NAVIGATE_COMMAND)) proc.treeNavReady = true
    }
    if (!proc.treeNavReady) {
      throw new AgentRequestError('agent_error', t('pi.branch.unsupported'))
    }

    const reqId = randomUUID()
    let settled: NavigationOutcome | null = null
    let resolveNav!: (outcome: NavigationOutcome) => void
    const outcomePromise = new Promise<NavigationOutcome>((resolve) => {
      resolveNav = (outcome) => {
        settled = outcome
        resolve(outcome)
      }
    })
    session.navigations.set(reqId, { proc, resolve: resolveNav })
    try {
      await proc.rpc.request({
        type: 'prompt',
        message: `/${NAVIGATE_COMMAND} ${JSON.stringify({ reqId, targetId })}`,
      })
      await session.events
      const outcome =
        settled ??
        (await Promise.race([
          outcomePromise,
          new Promise<NavigationOutcome>((resolve) =>
            setTimeout(
              () => resolve({ ok: false, error: t('pi.branch.unsupported') }),
              STATS_TIMEOUT_MS,
            ),
          ),
        ]))
      if (!outcome.ok) {
        throw new AgentRequestError('agent_error', outcome.error || t('pi.branch.unsupported'))
      }
      if (outcome.cancelled) {
        throw new AgentRequestError('agent_error', t('pi.branch.cancelled'))
      }
    } catch (error) {
      throw commandError(error)
    } finally {
      session.navigations.delete(reqId)
    }
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    this.assertOpen()
    options.signal?.throwIfAborted()
    const source = await this.fileOf(sessionId, this.sessions.get(sessionId)?.cwd ?? cwd)
    const session = this.blank(cwd, options)
    // A session pi wrote no file for holds nothing, so its fork is a new session.
    await this.open(
      session,
      source ? { kind: 'fork', file: source } : { kind: 'new' },
      options.signal,
    )
    if (source) {
      const preferred =
        'branchLeafId' in options && options.branchLeafId !== undefined
          ? options.branchLeafId
          : this.selectedLeaves.get(sessionId)
      try {
        let synced: { entries: PiEntry[]; leafId: string | null } | undefined
        if (typeof preferred === 'string' && preferred !== '') {
          options.signal?.throwIfAborted()
          synced = await this.syncPreferredLeaf(session, session.proc!, preferred)
          if (synced.leafId === preferred) this.selectedLeaves.set(session.id, synced.leafId)
        }
        if (point) {
          options.signal?.throwIfAborted()
          await this.cutAt(session, point, synced)
        }
      } catch (error) {
        await this.discard(session)
        throw options.signal?.aborted
          ? (options.signal.reason ?? new Error('Aborted'))
          : commandError(error)
      }
    }
    return { sessionId: session.id, ...this.setup(session) }
  }

  /**
   * Cuts a fresh fork to the reply `point` names: pi forks from a user message, keeping what came
   * before it, into a session of its own, so the whole copy the fork started as goes.
   */
  private async cutAt(
    session: Session,
    point: ForkPoint,
    initialHistory?: { entries: PiEntry[]; leafId: string | null },
  ): Promise<void> {
    const proc = session.proc!
    const history =
      initialHistory ??
      (await proc.rpc.request<{ entries: PiEntry[]; leafId: string | null }>({
        type: 'get_entries',
      }))
    const cut = forkEntry(activeBranch(history.entries ?? [], history.leafId ?? null), point)
    if (!cut.found) throw new AgentRequestError('agent_error', t('pi.fork.noReply'))
    if (cut.entryId === null) return
    const copy = { id: session.id, file: session.file }
    const forked = await proc.rpc.request<{ cancelled?: boolean }>({
      type: 'fork',
      entryId: cut.entryId,
    })
    if (forked?.cancelled) throw new AgentRequestError('agent_error', t('pi.fork.cancelled'))
    const state = await proc.rpc.request<PiState>({ type: 'get_state' })
    this.sessions.delete(copy.id)
    this.files.delete(copy.id)
    this.selectedLeaves.delete(copy.id)
    this.named(session, state)
    this.sessions.set(session.id, session)
    if (copy.file && (!session.file || !samePath(copy.file, session.file, this.platform))) {
      await removeSessionFile(copy.file).catch(() => {})
    }
  }

  /**
   * Cuts before the user message `point` names using Pi's native RPC `fork`, which copies only the
   * active branch prefix into a new session file while leaving the original untouched and keeping
   * disk files as they are. When nothing precedes the message, returns an empty id so the host
   * starts a fresh session on the next send.
   */
  async rewindSession(
    sessionId: string,
    cwd: string,
    point: RewindPoint,
    title: string | null,
  ): Promise<RewoundSession> {
    this.assertOpen()
    const existing = this.sessions.get(sessionId)
    if (existing?.turn || existing?.busy || existing?.switching || existing?.pendingPrompt) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const preferredLeaf = this.selectedLeaves.get(sessionId)
    const sourceCwd = existing?.cwd ?? cwd
    if (existing) await this.closeSession(sessionId)
    const source = await this.fileOf(sessionId, sourceCwd)
    if (!source) {
      throw new RewindPointMissingError(t('rewind.noPoint'))
    }
    const temp = this.blank(cwd, {})
    temp.id = sessionId
    const proc = await this.launch(temp, { kind: 'resume', file: source })
    temp.proc = proc
    try {
      await proc.ready
      const history = await proc.rpc.request<{ entries: PiEntry[]; leafId: string | null }>({
        type: 'get_entries',
      })
      const entries = history.entries ?? []
      const effectiveLeaf = resolveEffectiveLeaf(entries, history.leafId ?? null, preferredLeaf)
      const target = rewindEntry(activeBranch(entries, effectiveLeaf), point)
      if (!target) {
        throw new RewindPointMissingError(t('rewind.noPoint'))
      }
      if (!target.hasPriorHistory) return { sessionId: '' }
      const forked = await proc.rpc.request<{ cancelled?: boolean }>({
        type: 'fork',
        entryId: target.entry.id,
      })
      if (forked?.cancelled) {
        throw new AgentRequestError('agent_error', t('pi.fork.cancelled'))
      }
      const state = await proc.rpc.request<PiState>({ type: 'get_state' })
      this.named(temp, state)
      const name = title?.trim()
      if (name) {
        await proc.rpc.request({ type: 'set_session_name', name }).catch(() => {})
      }
      return { sessionId: temp.id }
    } catch (error) {
      throw this.startError(error, proc)
    } finally {
      await this.stop(temp, proc)
    }
  }

  /** Ends a session that never reached its caller, with the file pi wrote for it. */
  private async discard(session: Session): Promise<void> {
    session.closed = true
    session.starting = null
    this.sessions.delete(session.id)
    await this.stop(session)
    const file = session.file
    this.files.delete(session.id)
    this.selectedLeaves.delete(session.id)
    this.loopGuard.delete(session.id)
    if (file) await removeSessionFile(file).catch(() => {})
  }

  async closeSession(sessionId: string): Promise<void> {
    if (parsePiSubagentSessionId(sessionId) !== null) {
      this.stopSubagentWatcher(sessionId)
      return
    }
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.closed = true
    session.starting = null
    this.sessions.delete(sessionId)
    const turn = session.turn
    session.turn = null
    session.queued = 0
    session.pendingSteers = []
    turn?.resolve(this.result(turn, 'cancelled'))
    this.stopSubagentWatchersForParent(sessionId)
    this.endNavigations(session, 'Pi stopped')
    this.endInspectWaiters(session)
    this.clearSubagentEmptySettle(session)
    this.clearSubagentWakeupHandoff(session)
    this.releaseSubagentBackground(session)
    this.endDialogs(session)
    this.clearExtensionUi(session)
    this.loopGuard.delete(sessionId)
    await this.stop(session)
  }

  async deleteSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    await this.closeSession(sessionId)
    const file = session?.file ?? (await this.fileOf(sessionId, session?.cwd ?? null))
    this.files.delete(sessionId)
    this.selectedLeaves.delete(sessionId)
    this.sessionModes.delete(sessionId)
    this.subagentRegistries.delete(sessionId)
    if (!file) return
    try {
      await removeSessionFile(file)
    } catch (error) {
      throw new AgentRequestError('agent_error', (error as Error).message)
    }
  }

  async removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    const session = this.sessions.get(sessionId)
    this.unregistered.add(sessionId)
    this.dropPending(sessionId)
    try {
      // Only a fork has a file: a session opened for Kettu itself is never saved.
      if (session?.file || this.files.has(sessionId)) await this.deleteSession(sessionId)
      else await this.closeSession(sessionId)
    } catch (error) {
      if (!this.done) log((error as Error).message)
    }
  }

  async listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    if (cwd === null) return { sessions: [], nextCursor: null }
    const real = await realpath(cwd).catch(() => cwd)
    const all = await listSessionFiles(
      await this.piFolders(),
      real,
      this.dirOf(cwd, real),
      this.platform,
    )
    const offset = cursor ? Number.parseInt(cursor, 10) : 0
    const start = Number.isFinite(offset) && offset > 0 ? offset : 0
    return {
      sessions: all.slice(start, start + PAGE_SIZE),
      nextCursor: start + PAGE_SIZE < all.length ? String(start + PAGE_SIZE) : null,
    }
  }

  private piFolders(): Promise<PiFolders> {
    this.folders ??= piFolders({ ...this.context.env, ...this.context.spec.env }, this.platform)
    return this.folders
  }

  /** A session's file: the one pi named while it ran, else the one found for its id. */
  private async fileOf(sessionId: string, cwd: string | null): Promise<string | null> {
    const known = this.sessions.get(sessionId)?.file ?? this.files.get(sessionId)
    if (known && (await isFile(known))) return known
    const real = cwd === null ? null : await realpath(cwd).catch(() => cwd)
    const dir = cwd === null || real === null ? null : this.dirOf(cwd, real)
    const file = await findSessionFile(await this.piFolders(), real, sessionId, dir, this.platform)
    if (file) this.files.set(sessionId, file)
    return file
  }

  /** The folder pi named for the sessions of a working directory, under either of its paths. */
  private dirOf(cwd: string, real: string): string | null {
    return (
      this.sessionDirs.get(pathKey(real, this.platform)) ??
      this.sessionDirs.get(pathKey(cwd, this.platform)) ??
      null
    )
  }

  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    const early = this.pending.get(sessionId)
    if (early) {
      this.pending.delete(sessionId)
      this.pendingCount -= early.length
      for (const map of early) {
        const output = map(target.context())
        if (output) target.apply(output)
      }
    }
    const session = this.sessions.get(sessionId)
    if (session) this.syncExtensionUi(session, target)
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    this.stopSubagentWatcher(sessionId)
    if (options?.unload) return
    this.unregistered.add(sessionId)
  }

  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  rootOf(id: string): string {
    return parsePiSubagentSessionId(id)?.parentSessionId ?? id
  }

  /**
   * Loads and begins watching a live Pi subagent's detail transcript on demand: prefers reading
   * its local standard Pi `.jsonl` file incrementally (with fork prefix deduplication), and falls
   * back to `/subagents-inspect-rpc` when no local session file exists.
   */
  async ensureSubagentLoaded(childId: string, parentId: string): Promise<void> {
    const parsed = parsePiSubagentSessionId(childId)
    if (!parsed) return
    const effectiveParentId = parsed.parentSessionId || parentId
    const parent = this.sessions.get(effectiveParentId)
    const registry = this.subagentRegistries.get(effectiveParentId)
    const rec = registry?.get(childId)
    const cwd = parent?.cwd ?? ''

    let tail = this.subagentWatchers.get(childId)
    if (!tail) {
      tail = {
        sessionId: childId,
        parentSessionId: effectiveParentId,
        cwd,
        file: null,
        isFork: false,
        offset: 0,
        forkResolved: false,
        skippedParentCount: 0,
        mapper: new SessionMapper(cwd, undefined, {
          ignoreSessionInfo: true,
          fallbackModel: rec?.model ?? null,
        }),
        watcher: null,
        debounce: null,
        reading: false,
        pendingRead: false,
        lastInspectAt: 0,
        inspectPending: false,
      }
      this.subagentWatchers.set(childId, tail)
    }

    if (!tail.file) {
      const parentFile = (await this.fileOf(effectiveParentId, cwd || null)) ?? parent?.file ?? null
      const folders = await this.piFolders()
      const trustedRoots = [folders.sessions, ...(parentFile ? [path.dirname(parentFile)] : [])]
      const resolved = await resolveSubagentSessionFile({
        parentFile,
        trustedRoots,
        platform: this.platform,
        knownSessionFile: rec?.sessionFile,
        asyncId: parsed.asyncId,
        childId: parsed.childId,
        childRunId: rec?.childRunId,
        segments: parsed.segments,
      })
      if (resolved) {
        tail.file = resolved.realFile
        tail.isFork = resolved.isFork
      }
    }

    if (tail.file) {
      const isTerminal = rec !== undefined && !rec.isRunning
      await this.syncWatchedSubagent(tail, isTerminal)
      if (!isTerminal && this.targets.has(childId)) {
        this.attachSubagentFsWatcher(tail)
      } else {
        this.closeSubagentFsWatcher(tail)
      }
      return
    }

    // No local `.jsonl` found: fall back to `/subagents-inspect-rpc` when the parent is live.
    if (parent?.proc && !parent.proc.stopping) {
      await this.refreshSubagentViaInspect(parent, tail, parsed.asyncId, parsed.childId, true)
    }
  }

  /**
   * Lazily loads a historical Pi subagent offline straight from its local `.jsonl` file (with
   * fork prefix deduplication) without starting a parent Pi process; falls back to
   * `/subagents-inspect-rpc` only if no local `.jsonl` exists and the parent process is live.
   */
  async loadStandaloneSubagent(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.assertOpen()
    const parsed = parsePiSubagentSessionId(sessionId)
    if (!parsed) {
      throw new AgentRequestError(
        'agent_error',
        t('pi.session.notFound', { id: sessionId }),
        RESOURCE_NOT_FOUND,
      )
    }
    const parentFile = await this.fileOf(parsed.parentSessionId, cwd)
    const registryRec = this.subagentRegistries.get(parsed.parentSessionId)?.get(sessionId)
    const scanned = parentFile
      ? await scanParentFileForSubagentMeta(parentFile, parsed.asyncId, parsed.childId)
      : { parentEntryIds: new Set<string>() }

    const folders = await this.piFolders()
    const trustedRoots = [folders.sessions, ...(parentFile ? [path.dirname(parentFile)] : [])]
    const resolved = await resolveSubagentSessionFile({
      parentFile,
      trustedRoots,
      platform: this.platform,
      knownSessionFile: registryRec?.sessionFile ?? scanned.sessionFile,
      asyncId: parsed.asyncId,
      childId: parsed.childId,
      childRunId: registryRec?.childRunId ?? scanned.childRunId,
      segments: parsed.segments,
    })

    const cleanTitle = registryRec?.title ?? scanned.title ?? parsed.childId ?? parsed.asyncId

    if (resolved) {
      const stored = await readPiSessionEntries(resolved.realFile).catch(() => null)
      if (stored) {
        const prepared = prepareSubagentBranchEntries(
          stored.entries,
          stored.leafId,
          scanned.parentEntryIds,
          resolved.isFork,
        )
        const mapper = new SessionMapper(cwd, undefined, {
          ignoreSessionInfo: true,
          fallbackModel: prepared.model ?? registryRec?.model ?? scanned.model ?? null,
        })
        let emittedConversation = false
        await paced(
          prepared.entries,
          (entry) => {
            if (entry.type === 'session_info') return
            const shown = this.deliver(sessionId, (ctx) => mapper.entry(entry, ctx))
            if (shown) emittedConversation = true
          },
          { signal: options.signal, check: () => this.assertOpen() },
        )
        if (prepared.skippedParentCount > 0 && !emittedConversation) {
          this.deliver(sessionId, (ctx) =>
            subagentFallbackNoticeOutput(
              ctx,
              sessionId,
              cleanTitle,
              'Forked from parent session context.',
            ),
          )
        }
        this.deliver(sessionId, (ctx) => subagentTitleRepairPatch(ctx, cleanTitle))
        const model = prepared.model ?? registryRec?.model ?? scanned.model ?? null
        if (model) {
          this.deliver(sessionId, (ctx) => subagentModelPatch(ctx, model))
        }
        return { config: [], ...this.harness() }
      }
    }

    // Fallback: query `/subagents-inspect-rpc` if the parent session is currently live.
    const parent = this.sessions.get(parsed.parentSessionId)
    if (parent?.proc && !parent.proc.stopping) {
      const reply = await this.inspectSubagentViaRpc(parent, parsed.asyncId, parsed.childId)
      if (reply) {
        this.deliver(sessionId, (ctx) => mapInspectReplyToOutput(ctx, sessionId, reply).output)
        this.deliver(sessionId, (ctx) => subagentTitleRepairPatch(ctx, cleanTitle))
        return { config: [], ...this.harness() }
      }
    }

    // Graceful offline fallback when neither a local `.jsonl` nor a live parent exists.
    this.deliver(sessionId, (ctx) =>
      subagentFallbackNoticeOutput(
        ctx,
        sessionId,
        cleanTitle,
        'Subagent session details are unavailable offline.',
      ),
    )
    this.deliver(sessionId, (ctx) => subagentTitleRepairPatch(ctx, cleanTitle))
    return { config: [], ...this.harness() }
  }

  /**
   * Lightweight offline usage reader for an unopened terminal Pi subagent: locates its local
   * `.jsonl` session file, strips any forked parent prefix, and sums cumulative tokens and cost
   * without constructing thread entries in memory.
   */
  async readSubagentUsage(sessionId: string, cwd: string | null): Promise<SessionUsage | null> {
    if (this.done) return null
    const parsed = parsePiSubagentSessionId(sessionId)
    if (!parsed) return null
    const parent = this.sessions.get(parsed.parentSessionId)
    const effectiveCwd = cwd || parent?.cwd || null
    const parentFile =
      (await this.fileOf(parsed.parentSessionId, effectiveCwd)) ?? parent?.file ?? null
    const registryRec = this.subagentRegistries.get(parsed.parentSessionId)?.get(sessionId)
    const scanned = parentFile
      ? await scanParentFileForSubagentMeta(parentFile, parsed.asyncId, parsed.childId)
      : { parentEntryIds: new Set<string>() }
    const folders = await this.piFolders()
    const trustedRoots = [folders.sessions, ...(parentFile ? [path.dirname(parentFile)] : [])]
    const resolved = await resolveSubagentSessionFile({
      parentFile,
      trustedRoots,
      platform: this.platform,
      knownSessionFile: registryRec?.sessionFile ?? scanned.sessionFile,
      asyncId: parsed.asyncId,
      childId: parsed.childId,
      childRunId: registryRec?.childRunId ?? scanned.childRunId,
      segments: parsed.segments,
    })
    if (!resolved) return null
    const stored = await readPiSessionEntries(resolved.realFile).catch(() => null)
    if (!stored) return null
    const prepared = prepareSubagentBranchEntries(
      stored.entries,
      stored.leafId,
      scanned.parentEntryIds,
      resolved.isFork,
    )
    return summarizeSubagentUsage(
      prepared.entries,
      prepared.model ?? registryRec?.model ?? scanned.model ?? null,
    )
  }

  // The process.

  private cleanupSkillRootsFile(proc: Proc): void {
    const file = proc.skillRootsFile
    if (!file) return
    proc.skillRootsFile = null
    void rm(file, { force: true }).catch(() => {})
  }

  private async launch(session: Session, start: Start): Promise<Proc> {
    const { spec, env } = this.context
    const command = (await this.context.currentCli?.(this.cli)) ?? this.cli
    this.cli = command
    const args = [...spec.args, '--no-themes']
    const own = { ...env, ...spec.env }
    const extra: Record<string, string> = {}
    let permissionNonce: string | null = null
    const skillRoots = dedupeSkillRoots(session.options.skillRoots)
    let skillRootsFile: string | null = null
    const cleanupPendingSkillRootsFile = (): void => {
      if (!skillRootsFile) return
      const pending = skillRootsFile
      skillRootsFile = null
      void rm(pending, { force: true }).catch(() => {})
    }
    try {
      const piProvider = session.options.providerLaunch?.piProvider
      if (piProvider) {
        if (!this.since(EXTENSION_SINCE)) {
          this.hooks.log(
            'warn',
            `Pi custom provider requires extension support >= ${EXTENSION_SINCE} (${piProvider.providerKey}/${piProvider.model || piProvider.models[0]?.id || 'unset'})`,
          )
          throw new AgentRequestError(
            'agent_error',
            t('pi.provider.requiresExtension', { version: EXTENSION_SINCE }),
          )
        }
        if (!this.extension) {
          this.hooks.log(
            'warn',
            `Pi custom provider extension unavailable (${piProvider.providerKey}/${piProvider.model || piProvider.models[0]?.id || 'unset'})`,
          )
          throw new AgentRequestError('agent_error', t('pi.provider.extensionUnavailable'))
        }
      }
      if (skillRoots.length > 0 && this.extension) {
        try {
          skillRootsFile = await writePiSkillRootsFile(path.dirname(this.extension), skillRoots)
        } catch (error) {
          this.hooks.log(
            'warn',
            `Could not write Pi skill roots manifest; falling back to --skill args: ${(error as Error).message}`,
          )
        }
      }
      if (session.options.enforcePermissions) {
        if (!this.extension || !this.since(EXTENSION_SINCE)) {
          throw new AgentRequestError(
            'agent_error',
            t('pi.permissions.requiresExtension', { version: EXTENSION_SINCE }),
          )
        }
        if (this.since(PROJECT_TRUST_SINCE)) {
          // Pi >= 1.8.0 supports `--no-approve` and `project_trust`, which blocks untrusted
          // project-local `.pi/extensions` while keeping user-global extensions (such as custom
          // model providers) working under Kettu's permission gate.
          args.push('--no-approve', '-e', this.extension)
          extra[PROJECT_TRUST_VARIABLE] = 'no'
        } else {
          // Older Pi versions lack project-trust isolation; disable all external extensions and
          // omit `builtin:codemode`, keeping only Kettu's gate extension and safe built-ins.
          args.push(
            '--no-extensions',
            '-e',
            this.extension,
            '-e',
            'builtin:mcp',
            '-e',
            'builtin:tool-search',
            '-e',
            'builtin:llama.cpp',
          )
        }
        const nonce = randomBytes(32).toString('hex')
        permissionNonce = nonce
        extra[PERMISSION_GATE_VARIABLE] = '1'
        extra[PERMISSION_ENFORCED_VARIABLE] = '1'
        if (session.mode !== null) extra[PERMISSION_MODES_VARIABLE] = '1'
        extra[PERMISSION_NONCE_VARIABLE] = nonce
        if (this.watchesTools(session)) extra[TOOL_CHECK_VARIABLE] = '1'
        extra[PERMISSION_AUTO_ALLOW_VARIABLE] = JSON.stringify(
          piAutoAllowTools(session.options.mcpServers ?? []),
        )
        extra[SCOPE_VARIABLE] = '1'
        extra[NAVIGATE_VARIABLE] = '1'
        await handMcpServers(
          session.options.mcpServers,
          own,
          this.platform,
          args,
          extra,
          start.kind === 'fork' || (start.kind === 'resume' && Boolean(start.file)),
        )
        if (piProvider) {
          extra[PROVIDERS_VARIABLE] = JSON.stringify([piProvider])
        }
        if (skillRootsFile) {
          extra[SKILL_ROOTS_FILE_VARIABLE] = skillRootsFile
        }
      } else if (session.options.hidden === 'suggest' || session.options.hidden === 'titles') {
        // Ephemeral suggestion forks and lightweight title/summary sessions do not invoke tools or
        // user/project extensions; when bound to a custom provider or skill manifest, load only
        // Kettu's extension so requests keep custom providers and avoid `--skill` argv bloat.
        args.push('--no-extensions')
        if ((piProvider || skillRootsFile) && this.extension) {
          args.push('-e', this.extension)
          if (piProvider) extra[PROVIDERS_VARIABLE] = JSON.stringify([piProvider])
          if (skillRootsFile) extra[SKILL_ROOTS_FILE_VARIABLE] = skillRootsFile
        }
      } else {
        if (this.extension && session.options.hidden !== 'side') {
          args.push('-e', this.extension)
          extra[SCOPE_VARIABLE] = '1'
          extra[NAVIGATE_VARIABLE] = '1'
          if (!session.hidden && session.mode !== null && this.since(EXTENSION_SINCE)) {
            const nonce = randomBytes(32).toString('hex')
            permissionNonce = nonce
            extra[PERMISSION_GATE_VARIABLE] = '1'
            extra[PERMISSION_MODES_VARIABLE] = '1'
            extra[PERMISSION_NONCE_VARIABLE] = nonce
            extra[PERMISSION_AUTO_ALLOW_VARIABLE] = JSON.stringify(
              piAutoAllowTools(session.options.mcpServers ?? []),
            )
          }
          if (!session.hidden && this.since(EXTENSION_SINCE) && this.watchesTools(session)) {
            permissionNonce ??= randomBytes(32).toString('hex')
            extra[PERMISSION_NONCE_VARIABLE] = permissionNonce
            extra[TOOL_CHECK_VARIABLE] = '1'
          }
          if (session.options.projectTrusted === true) {
            extra[PROJECT_TRUST_VARIABLE] = 'yes'
          }
          await handMcpServers(
            session.options.mcpServers,
            own,
            this.platform,
            args,
            extra,
            start.kind === 'fork' || (start.kind === 'resume' && Boolean(start.file)),
          )
          if (piProvider) {
            extra[PROVIDERS_VARIABLE] = JSON.stringify([piProvider])
          }
          if (skillRootsFile) {
            extra[SKILL_ROOTS_FILE_VARIABLE] = skillRootsFile
          }
        } else if (
          this.extension &&
          session.options.hidden === 'side' &&
          (piProvider || skillRootsFile)
        ) {
          args.push('-e', this.extension)
          if (piProvider) extra[PROVIDERS_VARIABLE] = JSON.stringify([piProvider])
          if (skillRootsFile) extra[SKILL_ROOTS_FILE_VARIABLE] = skillRootsFile
        }
      }
      if (!skillRootsFile) {
        for (const root of skillRoots) args.push('--skill', root)
      }
      if (session.hidden && start.kind !== 'fork') args.push('--no-session')
      else {
        // Where the user's own settings keep them, never where the folder's `.pi` says.
        args.push('--session-dir', await piSessionDir(own, this.platform, session.cwd))
        if (start.kind === 'fork') args.push('--fork', start.file)
        else if (start.kind === 'resume') {
          // Without a file pi was never prompted in it, and takes the id for a session it starts.
          args.push(...(start.file ? ['--session', start.file] : ['--session-id', session.id]))
        }
      }
      session.options.signal?.throwIfAborted()
      const launchEnv = { ...env, ...spec.env, ...extra }
      const resolvedLaunch = await resolvePiWindowsCommand(
        command,
        args,
        launchEnv,
        this.platform,
        this.deps.shimDeps,
      )
      const budget = checkWindowsCommandLineBudget(
        resolvedLaunch.command,
        resolvedLaunch.args,
        this.platform,
      )
      if (!budget.ok) {
        this.hooks.log(
          'warn',
          `Pi launch command line (${budget.length} chars) exceeds Windows ${budget.shell ? 'cmd.exe' : 'CreateProcess'} safe limit (${budget.limit} chars)`,
        )
        throw new AgentRequestError(
          'agent_error',
          t('pi.start.commandTooLong', {
            length: String(budget.length),
            limit: String(budget.limit),
          }),
        )
      }
      session.options.signal?.throwIfAborted()
      const launchedAt = performance.now()
      const stop = new AbortController()
      const child = this.context.spawn({
        command: resolvedLaunch.command,
        args: resolvedLaunch.args,
        cwd: session.cwd,
        env: launchEnv,
        signal: stop.signal,
      })
      const stderrDecoder = new ChildOutputDecoder({
        platform: this.platform,
        env: launchEnv,
        ...(this.deps.windowsStderrEncoding
          ? { fallbackEncoding: this.deps.windowsStderrEncoding }
          : {}),
      })
      const proc: Proc = {
        child,
        rpc: null as unknown as PiRpc,
        stop,
        ready: Promise.resolve(),
        stopping: false,
        cancelling: false,
        treeNavReady: false,
        permissionNonce,
        befores: new Map(),
        coldStartMs: null,
        used: false,
        stderr: '',
        stderrDecoder,
        skillRootsFile,
        stdoutGarbage: null,
        lastNotifyError: null,
      }
      skillRootsFile = null
      const appendStderr = (text: string): void => {
        if (text !== '') proc.stderr = `${proc.stderr}${text}`.slice(-STDERR_TAIL)
      }
      child.stderr?.on('data', (chunk: Buffer | string) => {
        appendStderr(proc.stderrDecoder.push(chunk))
      })
      const flushStderr = (): void => {
        appendStderr(proc.stderrDecoder.flush())
      }
      child.stderr?.once('end', flushStderr)
      child.stderr?.once('close', flushStderr)
      proc.rpc = new PiRpc(child.stdin!, child.stdout!, {
        event: (event) => this.enqueue(session, proc, event),
        traffic: (direction, message) => this.hooks.traffic(direction, message),
        garbage: (line) => {
          const trimmed = line.trim()
          if (trimmed !== '' && proc.coldStartMs === null) {
            proc.stdoutGarbage = trimmed.slice(0, 300)
          }
          this.hooks.log('warn', `Pi wrote a line that is no record: ${line.slice(0, 200)}`)
        },
      })
      void proc.rpc.closed.then(() => this.exited(session, proc))
      proc.ready = this.handshake(session, proc, start).then(() => {
        proc.coldStartMs = Math.max(0, Math.round(performance.now() - launchedAt))
      })
      // A start that failed is reported by the caller that awaits it.
      proc.ready.catch(() => {})
      return proc
    } catch (error) {
      cleanupPendingSkillRootsFile()
      throw error
    }
  }

  private async handshake(session: Session, proc: Proc, start: Start): Promise<void> {
    const state = await proc.rpc.request<PiState>({ type: 'get_state' }, START_TIMEOUT_MS)
    if (proc.stopping) {
      if (
        start.kind === 'fork' &&
        state.sessionFile &&
        !samePath(state.sessionFile, start.file, this.platform)
      ) {
        void removeSessionFile(state.sessionFile).catch(() => {})
      }
      throw new PiClosed()
    }
    if (start.kind === 'resume' && state.sessionId !== session.id) {
      // Pi opened a file as a session of another id, so this is not the session asked for.
      throw new AgentRequestError(
        'agent_error',
        t('pi.session.notFound', { id: session.id }),
        RESOURCE_NOT_FOUND,
      )
    }
    if (start.kind === 'fork' && this.sessions.has(state.sessionId)) {
      if (state.sessionFile && !samePath(state.sessionFile, start.file, this.platform)) {
        void removeSessionFile(state.sessionFile).catch(() => {})
      }
      throw new AgentRequestError('agent_error', 'Pi fork reused an active session id')
    }
    this.named(session, state)
    const [models, levels] = await Promise.all([
      proc.rpc.request<{ models?: PiModel[] }>({ type: 'get_available_models' }, START_TIMEOUT_MS),
      proc.rpc
        .request<{ levels?: string[] }>({ type: 'get_available_thinking_levels' }, START_TIMEOUT_MS)
        .catch(() => ({ levels: [] as string[] })),
    ])
    session.models = Array.isArray(models?.models) ? models.models : []
    session.levels = Array.isArray(levels?.levels) ? levels.levels : []
    // 常规会话与专用于读取选项/登录态的 options 隐藏会话均需同步最新模型供应商，侧边分叉等其他隐藏会话保持静默。
    if (!session.hidden || session.options.hidden === 'options') {
      this.hooks.modelProviders?.(modelProviders(session.models))
    }
    this.took(session, state)
    const piProvider = session.options.providerLaunch?.piProvider
    if (piProvider) {
      const providerLabel = piProvider.name || piProvider.providerKey
      const wantedModelId = piProvider.model || piProvider.models[0]?.id
      if (!wantedModelId) {
        this.hooks.log(
          'warn',
          `Pi custom provider has no target model configured (${piProvider.providerKey})`,
        )
        throw new AgentRequestError(
          'agent_error',
          t('pi.provider.noModel', { provider: providerLabel }),
        )
      }
      const matchesTarget = (model: PiModel | null): boolean =>
        model !== null && model.provider === piProvider.providerKey && model.id === wantedModelId
      const target = session.models.find(
        (m) => m.provider === piProvider.providerKey && m.id === wantedModelId,
      )
      if (matchesTarget(session.model)) {
        if (
          session.model &&
          session.model.contextWindow === undefined &&
          target?.contextWindow !== undefined
        ) {
          session.model = { ...session.model, contextWindow: target.contextWindow }
          session.mapper.setContextWindow(target.contextWindow)
        }
      } else {
        if (!target) {
          this.hooks.log(
            'warn',
            `Pi custom provider model missing during handshake (${piProvider.providerKey}/${wantedModelId})`,
          )
          throw new AgentRequestError(
            'agent_error',
            t('pi.provider.modelUnavailable', {
              provider: providerLabel,
              model: wantedModelId,
            }),
          )
        }
        try {
          await proc.rpc.request(
            { type: 'set_model', provider: target.provider, modelId: target.id },
            START_TIMEOUT_MS,
          )
          await this.refresh(session, proc, START_TIMEOUT_MS)
        } catch (error) {
          if (error instanceof PiClosed) throw error
          const reason = error instanceof Error ? error.message : String(error)
          this.hooks.log(
            'warn',
            `Pi custom provider activation failed (${piProvider.providerKey}/${wantedModelId}): ${reason}`,
          )
          throw new AgentRequestError(
            'agent_error',
            t('pi.provider.activationFailed', {
              provider: providerLabel,
              model: wantedModelId,
              reason,
            }),
          )
        }
        if (!matchesTarget(session.model)) {
          const actual = session.model ? `${session.model.provider}/${session.model.id}` : 'none'
          this.hooks.log(
            'warn',
            `Pi custom provider model mismatch after handshake (wanted=${piProvider.providerKey}/${wantedModelId}, actual=${actual})`,
          )
          throw new AgentRequestError(
            'agent_error',
            t('pi.provider.mismatch', {
              provider: providerLabel,
              model: wantedModelId,
            }),
          )
        }
        if (
          session.model &&
          session.model.contextWindow === undefined &&
          target.contextWindow !== undefined
        ) {
          session.model = { ...session.model, contextWindow: target.contextWindow }
          session.mapper.setContextWindow(target.contextWindow)
        }
      }
    }
  }

  /** Takes the id and file pi named the session, which a fork changes. */
  private named(session: Session, state: PiState): void {
    session.id = state.sessionId
    session.file = state.sessionFile ?? null
    if (session.file && !session.hidden) {
      this.files.set(session.id, session.file)
      this.sessionDirs.set(pathKey(session.cwd, this.platform), path.dirname(session.file))
    }
  }

  private took(session: Session, state: PiState): void {
    session.model = hasModel(state.model) ? state.model : null
    session.level = state.thinkingLevel
    if (typeof state.autoCompactionEnabled === 'boolean')
      session.autoCompact.enabled = state.autoCompactionEnabled
    session.mapper.setContextWindow(session.model?.contextWindow)
    syncPiAutoCompact(session)
  }

  private harness(): { harnessVersion?: string } {
    return this.version ? { harnessVersion: this.version } : {}
  }

  private setup(session: Session): SessionSetup {
    const levels = modelLevels(session.models)
    return {
      config: this.config(session),
      ...this.harness(),
      ...(Object.keys(levels).length > 0 ? { modelLevels: levels } : {}),
    }
  }

  private config(session: Session): ConfigOption[] {
    const piProvider = session.options.providerLaunch?.piProvider
    const wantedModelId = piProvider?.model || piProvider?.models[0]?.id
    const isProviderModel = Boolean(
      piProvider &&
      wantedModelId &&
      session.model?.provider === piProvider.providerKey &&
      session.model?.id === wantedModelId,
    )
    const customLevels = isProviderModel ? session.options.providerLaunch?.effortLevels : undefined
    return configOptions({ ...session, customLevels })
  }

  private pushConfig(session: Session): void {
    if (session.hidden) return
    const config = this.config(session)
    this.deliver(session.id, () => ({
      patches: [{ op: 'session.update', changes: { config } }],
      effects: [],
    }))
  }

  /** The commands the session offers, once pi listed its own. */
  private announceCommands(session: Session, proc: Proc): void {
    void proc.rpc
      .request<{ commands?: PiCommandInfo[] }>({ type: 'get_commands' })
      .then((data) => (Array.isArray(data?.commands) ? data.commands : []))
      .catch(() => [] as PiCommandInfo[])
      .then((listed) => {
        if (session.proc !== proc) return
        if (listed.some((cmd) => cmd.name === NAVIGATE_COMMAND)) proc.treeNavReady = true
        const commands = commandList(listed)
        this.deliver(session.id, () => ({
          patches: [{ op: 'session.update', changes: { commands } }],
          effects: [],
        }))
      })
  }

  /** The session's process once it answered, starting one on the session's file if it has none. */
  private async ready(session: Session): Promise<Proc> {
    this.assertOpen()
    if (session.closed || this.sessions.get(session.id) !== session) {
      throw new AgentRequestError('closed', 'Pi stopped')
    }
    if (session.starting) return session.starting.promise
    const existing = session.proc
    if (existing && !existing.stopping) {
      await existing.ready
      if (this.done || session.closed || this.sessions.get(session.id) !== session) {
        throw new AgentRequestError('closed', 'Pi stopped')
      }
      if (session.proc === existing && !existing.stopping) return existing
    }

    const start: { promise: Promise<Proc> } = {
      promise: Promise.resolve() as unknown as Promise<Proc>,
    }
    session.starting = start
    start.promise = (async (): Promise<Proc> => {
      let proc: Proc | null = null
      let startMode: Start | undefined
      try {
        const file = session.hidden ? null : await this.fileOf(session.id, session.cwd)
        if (
          this.done ||
          session.closed ||
          this.sessions.get(session.id) !== session ||
          session.starting !== start
        ) {
          throw new AgentRequestError('closed', 'Pi stopped')
        }
        startMode = { kind: 'resume', file }
        proc = await this.launch(session, startMode)
        if (
          this.done ||
          session.closed ||
          this.sessions.get(session.id) !== session ||
          session.starting !== start
        ) {
          void this.stop(session, proc)
          throw new AgentRequestError('closed', 'Pi stopped')
        }
        session.proc = proc
        session.ownerProc = proc
        await proc.ready
        if (
          this.done ||
          session.closed ||
          this.sessions.get(session.id) !== session ||
          session.proc !== proc ||
          proc.stopping
        ) {
          if (session.proc === proc) session.proc = null
          void this.stop(session, proc)
          throw new AgentRequestError('closed', 'Pi stopped')
        }
        const preferred = this.selectedLeaves.get(session.id)
        if (!session.hidden && typeof preferred === 'string' && preferred !== '') {
          await this.syncPreferredLeaf(session, proc, preferred)
        }
        if (
          this.done ||
          session.closed ||
          this.sessions.get(session.id) !== session ||
          session.proc !== proc ||
          proc.stopping
        ) {
          if (session.proc === proc) session.proc = null
          void this.stop(session, proc)
          throw new AgentRequestError('closed', 'Pi stopped')
        }
        return proc
      } catch (error) {
        if (proc) {
          if (session.proc === proc) session.proc = null
          const failure = this.startError(error, proc, startMode)
          void this.stop(session, proc)
          if (!session.hidden && session.id && !session.closed && !this.done) {
            this.dropPending(session.id)
            if (
              error instanceof PiClosed ||
              (failure instanceof AgentRequestError && failure.code === RESOURCE_NOT_FOUND)
            ) {
              this.files.delete(session.id)
              this.selectedLeaves.delete(session.id)
            }
          }
          throw failure
        }
        throw error instanceof AgentRequestError ? error : commandError(error)
      } finally {
        if (session.starting === start) session.starting = null
      }
    })()

    return start.promise
  }

  /** Why a start failed, with what pi wrote about it when it went without answering. */
  private startError(error: unknown, proc: Proc, start?: Start): Error {
    if (error instanceof AgentRequestError) return error
    if (error instanceof PiClosed) {
      const tail = proc.stderrDecoder.flush()
      if (tail !== '') proc.stderr = `${proc.stderr}${tail}`.slice(-STDERR_TAIL)
      const said =
        proc.stderr.trim().split('\n').pop()?.trim() ||
        proc.lastNotifyError ||
        proc.stdoutGarbage ||
        ''
      const notFound = /no (?:\w+\s+)?session found/i.test(proc.stderr)
      const resumeExited = start?.kind === 'resume' && !this.done && !proc.stopping
      return new AgentRequestError(
        'agent_error',
        said ? t('pi.start.failedWith', { reason: said }) : t('pi.start.failed'),
        notFound ? RESOURCE_NOT_FOUND : null,
        resumeExited ? { piResumeExited: true } : undefined,
      )
    }
    return commandError(error)
  }

  /** Ends a session's process: a stop of its run, EOF, then the host's stop of its tree. */
  private async stop(session: Session, proc = session.proc): Promise<void> {
    if (!proc) return
    if (session.proc === proc) {
      session.proc = null
      this.clearExtensionUi(session)
    }
    if (proc.stopping) return
    proc.stopping = true
    proc.rpc.end()
    proc.stop.abort()
    await proc.rpc.closed
  }

  private exited(session: Session, proc: Proc): void {
    this.cleanupSkillRootsFile(proc)
    const isOwner = session.proc === proc || (session.proc === null && session.ownerProc === proc)
    if (session.proc === proc) {
      session.proc = null
    }
    proc.treeNavReady = false
    proc.befores.clear()
    this.endNavigations(session, 'Pi stopped', proc)
    this.endInspectWaiters(session, proc, isOwner)
    this.endDialogs(session, proc)
    if (isOwner) {
      session.queued = 0
      session.pendingSteers = []
      session.compacting = false
      this.clearExtensionUi(session)
      this.stopSubagentWatchersForParent(session.id)
      this.clearSubagentEmptySettle(session)
      this.clearSubagentWakeupHandoff(session)
      this.releaseSubagentBackground(session)
      if (session.id && !session.hidden) {
        const registry = this.subagentRegistries.get(session.id)
        if (registry) {
          const diffs = registry.settleAllRunning('cancelled')
          this.deliverSubagentDiffs(session, diffs, false)
        }
      }
    }
    const turn = session.turn
    if (!turn || turn.proc !== proc) return
    session.turn = null
    if (proc.cancelling || this.done || proc.stopping) {
      proc.cancelling = false
      turn.resolve(this.result(turn, 'cancelled'))
    } else {
      turn.reject(new AgentRequestError('closed', 'Pi exited mid-turn'))
    }
  }

  // Turns.

  private newTurn(
    session: Session,
    proc: Proc,
    own: boolean,
    resolve: Turn['resolve'],
    reject: Turn['reject'],
    sent?: (ref: string) => void,
  ): Turn {
    const turn: Turn = {
      proc,
      resolve,
      reject,
      tokens: null,
      models: new Map(),
      error: null,
      stop: null,
      started: false,
      own,
      ...(sent ? { sent } : {}),
    }
    session.turn = turn
    return turn
  }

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

  async prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
  ): Promise<PromptResult> {
    const session = this.requireSession(sessionId)
    if (session.turn || session.busy || session.switching || session.pendingPrompt) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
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
    if (session.turn || session.busy || session.switching) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const { message, images } = promptMessage(prompt)
    const command = images.length === 0 ? parseCommand(message) : null
    // Hand off synchronously to `runCommand` (sets `session.busy = true`) or `run` (sets `session.turn`)
    // with no await gap so `cancel()` always sees either `pendingPrompt`, `busy`, or `turn`.
    if (session.pendingPrompt === pending) session.pendingPrompt = null
    if (command) return this.runCommand(session, proc, command)
    const result = await this.run(session, proc, message, images, sent)
    if (result.stopReason !== 'cancelled') this.selectedLeaves.delete(session.id)
    return result
  }

  private async run(
    session: Session,
    proc: Proc,
    text: string,
    images: readonly PiImage[],
    sent?: (ref: string) => void,
  ): Promise<PromptResult> {
    proc.used = true
    proc.cancelling = false
    const done = new Promise<PromptResult>((resolve, reject) => {
      this.newTurn(session, proc, false, resolve, reject, sent)
    })
    // Avoid unhandled rejection if the connection closes before `prompt` returns.
    done.catch(() => {})
    const turn = session.turn!
    try {
      const answer = await proc.rpc.request<{ disposition?: PiDisposition } | undefined>({
        type: 'prompt',
        message: text,
        ...(images.length > 0 ? { images } : {}),
      })
      await session.events
      if (
        session.turn === turn &&
        !(await this.started(session, proc, turn, answer?.disposition))
      ) {
        // An extension's command took the prompt, so no run comes to settle it.
        session.turn = null
        turn.resolve(this.result(turn, 'end_turn'))
      }
    } catch (error) {
      if (session.turn === turn) session.turn = null
      throw commandError(error)
    }
    return done
  }

  /** Whether pi started a run for a prompt it accepted; before 0.99 only its state says. */
  private async started(
    session: Session,
    proc: Proc,
    turn: Turn,
    disposition: PiDisposition | undefined,
  ): Promise<boolean> {
    if (disposition !== undefined) return disposition !== 'handled'
    if (turn.started) return true
    const state = await proc.rpc.request<PiState>({ type: 'get_state' }).catch(() => null)
    await session.events
    return turn.started || session.turn !== turn || state?.isStreaming === true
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
    const session = this.requireSession(sessionId)
    if (session.turn || session.busy || session.switching || session.pendingPrompt) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const startedAt = performance.now()
    const hadWarmProc = Boolean(session.proc && !session.proc.stopping && session.proc.used)
    const { pending, cancelled } = this.beginPendingPrompt(session)
    let proc: Proc | null
    try {
      const ready = this.ready(session)
      ready.catch(() => {})
      proc = await Promise.race([ready, cancelled])
    } catch (error) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      if (pending.cancelled) {
        return {
          texts: [],
          tokens: null,
          model: session.model ? `${session.model.provider}/${session.model.id}` : null,
          models: [],
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          coldStartMs: 0,
        }
      }
      throw error
    }
    if (pending.cancelled || !proc) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      return {
        texts: [],
        tokens: null,
        model: session.model ? `${session.model.provider}/${session.model.id}` : null,
        models: [],
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        coldStartMs: 0,
      }
    }
    if (session.turn || session.busy || session.switching) {
      if (session.pendingPrompt === pending) session.pendingPrompt = null
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const coldStartMs = hadWarmProc ? 0 : (proc.coldStartMs ?? 0)
    const texts: string[] = []
    session.collected = texts
    session.collectActivity = options?.onActivity ?? null
    const { message, images } =
      typeof prompt === 'string' ? { message: prompt, images: [] } : promptMessage(prompt)
    if (session.pendingPrompt === pending) session.pendingPrompt = null
    let result: PromptResult
    try {
      result = await this.run(session, proc, message, images)
    } finally {
      session.collected = null
      session.collectActivity = null
    }
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    const model =
      result.models[0]?.model ??
      (session.model ? `${session.model.provider}/${session.model.id}` : null)
    return {
      texts,
      tokens: result.tokens,
      model,
      models: result.models,
      durationMs,
      coldStartMs,
    }
  }

  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
    options?: PromptOptions,
  ): Promise<'injected' | 'promptRequired'> {
    const session = this.sessions.get(sessionId)
    const proc = session?.proc
    if (!session?.turn || !proc || proc.stopping || proc.cancelling) return 'promptRequired'
    if (!this.since(STEERING_SINCE)) return 'promptRequired'
    const { message, images } = promptMessage(prompt)
    // Local commands run via their own RPC handlers rather than Pi's native steering queue.
    if (!options?.interSession && images.length === 0 && parseCommand(message)) {
      return 'promptRequired'
    }
    const content =
      options?.requeueContent && hasStructuredContent(options.requeueContent)
        ? options.requeueContent
        : undefined
    const pending: PendingSteer = {
      text: message,
      images,
      ...(content ? { content } : {}),
      acked: false,
    }
    session.pendingSteers.push(pending)
    try {
      await proc.rpc.request({
        type: 'steer',
        message,
        ...(images.length > 0 ? { images } : {}),
      })
    } catch (error) {
      const idx = session.pendingSteers.lastIndexOf(pending)
      if (idx !== -1) session.pendingSteers.splice(idx, 1)
      if (error instanceof PiCommandError) return 'promptRequired'
      throw commandError(error)
    }
    pending.acked = true
    session.queued++
    this.loopGuard.reset(sessionId)
    // The run may have settled while the message was on its way, and pi starts none for it.
    await session.events
    if (!session.turn && session.proc === proc) void this.flushQueue(session, proc)
    return 'injected'
  }

  async injectHistory(): Promise<boolean> {
    return false
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    if (session.pendingPrompt) {
      session.pendingPrompt.cancel()
      return
    }
    const proc = session.proc
    if (!proc || (!session.turn && !session.busy)) return
    proc.cancelling = true
    // Settle pending extension UI permission dialogs and clear UI state before clear_queue/abort
    // so Pi never tears down with dangling blocked extension UI handles (e.g. UV_HANDLE_CLOSING).
    this.endDialogs(session, proc)
    this.clearExtensionUi(session)
    try {
      // Pi runs what is left in its queue after a stop, so the queue is emptied first.
      if (session.turn?.proc === proc && this.since(STEERING_SINCE)) {
        const left = await proc.rpc
          .request<{ steering?: string[]; followUp?: string[] }>({ type: 'clear_queue' })
          .catch(() => null)
        if (session.proc === proc) {
          session.queued = 0
          this.requeue(session, this.takeClearedQueue(session, left))
        }
      }
      await proc.rpc.request({ type: 'abort' }, ABORT_TIMEOUT_MS)
    } catch (error) {
      if (error instanceof PiClosed) return
      // A run that does not stop ends with its process; the next prompt starts another.
      this.hooks.log('warn', `Pi did not stop its run: ${(error as Error).message}`)
      await this.stop(session, proc)
    }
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
    if (typeof value !== 'string' || value === '') {
      throw new AgentRequestError('agent_error', t('agentRun.takesChoice', { option: optionId }))
    }
    if (optionId === CONFIG.mode) {
      if (session.mode === null) {
        throw new AgentRequestError(
          'agent_error',
          !this.extension || !this.since(EXTENSION_SINCE)
            ? t('pi.permissions.requiresExtension', { version: EXTENSION_SINCE })
            : t('pi.permissions.disabled'),
        )
      }
      if (!isPiMode(value)) {
        throw new AgentRequestError('agent_error', t('agentRun.takesChoice', { option: optionId }))
      }
      if (
        value === 'plan' &&
        (session.mode === 'default' || session.mode === 'accept-edits' || session.mode === 'auto')
      ) {
        session.prePlanMode = session.mode
      } else if (value === 'default' || value === 'accept-edits' || value === 'auto') {
        session.prePlanMode = value
      }
      session.mode = value
      if (!session.hidden && session.id) this.sessionModes.set(session.id, value)
      this.recheckPendingGates(session)
      return this.config(session)
    }
    const proc = await this.ready(session)
    try {
      if (optionId === CONFIG.model) {
        const model = parseModelValue(value)
        if (!model) throw new AgentRequestError('agent_error', t('agentRun.noModel', { value }))
        await proc.rpc.request({ type: 'set_model', ...model })
      } else if (optionId === CONFIG.level) {
        await proc.rpc.request({ type: 'set_thinking_level', level: value })
      } else {
        throw new AgentRequestError('agent_error', t('agentRun.noOption', { option: optionId }))
      }
      await this.refresh(session, proc)
    } catch (error) {
      throw commandError(error)
    }
    if (optionId === CONFIG.model && !session.hidden) void this.readStats(session, proc)
    return this.config(session)
  }

  /** Reads the model, the level pi settled on and the levels the model takes. */
  private async refresh(session: Session, proc: Proc, timeoutMs?: number): Promise<void> {
    const previousModel = session.model
    const [state, levels] = await Promise.all([
      proc.rpc.request<PiState>({ type: 'get_state' }, timeoutMs),
      proc.rpc
        .request<{ levels?: string[] }>({ type: 'get_available_thinking_levels' }, timeoutMs)
        .catch(() => null),
    ])
    const nextModel = hasModel(state.model) ? state.model : null
    if (levels && Array.isArray(levels.levels)) {
      session.levels = levels.levels
    } else if (
      previousModel?.provider !== nextModel?.provider ||
      previousModel?.id !== nextModel?.id
    ) {
      session.levels = []
    }
    this.took(session, state)
  }

  /** Pi's own count of what the context holds, which a turn's end and a new model change. */
  private async readStats(session: Session, proc: Proc): Promise<void> {
    if (session.hidden) return
    try {
      const stats = await proc.rpc.request<PiStats>({ type: 'get_session_stats' }, STATS_TIMEOUT_MS)
      this.deliver(session.id, (ctx) => session.mapper.stats(stats ?? {}, ctx))
    } catch {
      // The usage stays as the replies' own counts left it.
    }
  }

  // What pi sends.

  private enqueue(session: Session, proc: Proc, event: PiEvent): void {
    session.events = session.events
      .then(async () => {
        const replayed = this.gate.released(session.id)
        if (replayed) await replayed
        return this.handle(session, proc, event)
      })
      .catch((error: unknown) => {
        this.hooks.log('warn', `Could not take pi's ${event.type}: ${(error as Error).message}`)
      })
  }

  private async handle(session: Session, proc: Proc, event: PiEvent): Promise<void> {
    if (event.type === 'extension_ui_request' && event.method === 'notify') {
      if (
        event.notifyType === 'error' &&
        typeof event.message === 'string' &&
        event.message.trim() !== ''
      ) {
        proc.lastNotifyError = event.message.trim().slice(0, 300)
      }
    }
    if (proc.stopping || (session.proc !== null && session.proc !== proc)) return
    let before: Before
    switch (event.type) {
      case 'agent_start':
        this.runStarted(session, proc)
        return
      case 'agent_settled':
        await this.settled(session, proc, event.aborted === true)
        return
      case 'agent_end':
      case 'turn_end':
        return
      case 'queue_update':
        session.queued = (event.steering?.length ?? 0) + (event.followUp?.length ?? 0)
        this.reconcilePendingSteers(session, event.steering ?? [])
        return
      case 'thinking_level_changed':
        if (event.level !== session.level) {
          session.level = event.level
          this.pushConfig(session)
        }
        return
      case 'extension_ui_request':
        if (this.uiRequest(session, proc, event)) return
        break
      case 'compaction_start':
        session.compacting = true
        this.clearSubagentEmptySettle(session)
        break
      case 'compaction_end':
        session.compacting = false
        break
      case 'message_start':
        this.noteUserRef(session, proc, event.message)
        if (event.message.role === 'assistant') session.collectActivity?.()
        break
      case 'message_update': {
        session.collectActivity?.()
        const call = event.assistantMessageEvent.toolCall
        if (event.assistantMessageEvent.type === 'toolcall_end' && call) {
          this.noteBefore(session, proc, call.id, call.name, call.arguments)
        }
        break
      }
      case 'message_end':
        this.noteUserRef(session, proc, event.message)
        if (event.message.role === 'assistant') session.collectActivity?.()
        if (this.replied(session, proc, event.message)) return
        break
      case 'tool_execution_start':
        before = await proc.befores.get(event.toolCallId)?.text
        if (!session.hidden && session.collected === null) {
          this.loopGuard.noteStart(session.id, event.toolCallId, event.args)
        }
        break
      case 'tool_execution_end': {
        const noted = proc.befores.get(event.toolCallId)
        before = await noted?.text
        proc.befores.delete(event.toolCallId)
        if (!event.isError) this.fileChanged(session, proc, event.toolCallId, event.toolName)
        if (
          !session.hidden &&
          session.collected === null &&
          session.turn &&
          !proc.cancelling &&
          !proc.stopping
        ) {
          this.loopGuard.noteEnd(
            session.id,
            event.toolCallId,
            event.toolName,
            event.result,
            event.isError,
            this.context.toolLoopAbortCap?.() ?? null,
            {
              canSteer: this.since(STEERING_SINCE),
              steer: (message) => proc.rpc.request({ type: 'steer', message }),
              abort: async (notice) => {
                this.deliver(session.id, () => ({
                  patches: [{ op: 'entry.add', entry: notice }],
                  effects: [],
                }))
                await this.cancel(session.id)
              },
              nextNoticeId: () =>
                this.targets.get(session.id)?.context().nextId() ?? `tool-loop-${Date.now()}`,
              log: (level, message) => this.hooks.log(level, message),
            },
          )
        }
        break
      }
    }
    if (session.hidden) return
    const shown = this.deliver(session.id, (ctx) => session.mapper.event(event, ctx, before))
    if (shown === false && !QUIET.has(event.type)) this.hooks.ignored(session.id, event.type)
  }

  private runStarted(session: Session, proc: Proc): void {
    if (session.proc !== proc || proc.stopping) return
    this.loopGuard.reset(session.id)
    this.flushSubagentWakeupHandoff(session)
    if (session.turn) {
      if (session.turn.proc === proc) session.turn.started = true
      return
    }
    if (session.hidden) return
    // A run pi starts by itself, as for a message an extension sent, is a turn of its own.
    const turn = this.newTurn(
      session,
      proc,
      true,
      (result) => this.deliver(session.id, () => agentTurn('ended', result)),
      (error) => this.deliver(session.id, () => agentTurn('failed', undefined, error)),
    )
    turn.started = true
    proc.cancelling = false
    this.deliver(session.id, () => agentTurn('started'))
  }

  /** Records the turn's prompt timestamp once pi echoes it, ignoring later steered prompts. */
  private noteUserRef(session: Session, proc: Proc, message: PiMessage): void {
    if (message.role !== 'user' || typeof message.timestamp !== 'number') return
    if (session.turn?.proc !== proc) return
    const report = session.turn.sent
    if (!report) return
    session.turn.sent = undefined
    report(`${TIMESTAMP_REF_PREFIX}${message.timestamp}`)
  }

  /** What a reply adds to its turn; true for a session whose replies are only collected. */
  private replied(session: Session, proc: Proc, message: PiMessage): boolean {
    if (message.role !== 'assistant') return session.collected !== null
    const turn = session.turn
    if (turn && turn.proc === proc) {
      const tokens = tokenTotals(message.usage)
      if (tokens) {
        turn.tokens = addTokenTotals(turn.tokens, tokens)
        const model =
          message.provider && message.model ? `${message.provider}/${message.model}` : null
        if (model) turn.models.set(model, addTokenTotals(turn.models.get(model) ?? null, tokens))
      }
      turn.error = message.stopReason === 'error' ? (message.errorMessage ?? '') : null
      turn.stop =
        message.stopReason === 'aborted' || message.stopReason === 'length'
          ? message.stopReason
          : null
    }
    if (session.collected === null) return false
    const text = blockText(message.content).trim()
    if (text) session.collected.push(text)
    return true
  }

  private async settled(session: Session, proc: Proc, aborted: boolean): Promise<void> {
    this.loopGuard.reset(session.id)
    this.endDialogs(session, proc)
    const registry = this.subagentRegistries.get(session.id)
    if (registry) this.deliverSubagentDiffs(session, registry.applyTurnEnd(), false)
    if (registry && !registry.hasActiveSnapshot()) this.updateSubagentBackground(session, false)
    const turn = session.turn
    if (!turn || turn.proc !== proc) return
    await this.readStats(session, proc)
    if (session.turn !== turn) return
    session.turn = null
    const cancelled = aborted || proc.cancelling || turn.stop === 'aborted'
    proc.cancelling = false
    if (cancelled) turn.resolve(this.result(turn, 'cancelled'))
    else if (turn.error !== null) turn.reject(turnError(turn.error || t('notice.turnFailed')))
    else turn.resolve(this.result(turn, turn.stop === 'length' ? 'max_tokens' : 'end_turn'))
    if (!cancelled && session.queued > 0 && session.proc === proc) {
      void this.flushQueue(session, proc)
    } else {
      session.pendingSteers = session.pendingSteers.filter((entry) => !entry.acked)
      if (session.proc === proc && session.pendingInspectRefresh.size > 0) {
        this.drainPendingInspectRefreshes(session)
      }
    }
  }

  /**
   * Drops acknowledged pending steer metadata once Pi's `queue_update` shows those items were
   * consumed from the front of Pi's FIFO steering queue, while keeping in-flight steers intact.
   */
  private reconcilePendingSteers(session: Session, steering: readonly string[]): void {
    if (session.pendingSteers.length === 0) return
    let cursor = steering.length - 1
    const kept: PendingSteer[] = []
    for (let i = session.pendingSteers.length - 1; i >= 0; i--) {
      const entry = session.pendingSteers[i]!
      if (!entry.acked) {
        kept.push(entry)
        continue
      }
      let found = -1
      for (let j = cursor; j >= 0; j--) {
        if (steering[j] === entry.text) {
          found = j
          break
        }
      }
      if (found !== -1) {
        kept.push(entry)
        cursor = found - 1
      }
    }
    kept.reverse()
    session.pendingSteers = kept
  }

  /**
   * Matches strings returned by Pi's `clear_queue` back to tracked steered payloads in FIFO order
   * (preferring newer entries on duplicate texts since Pi dequeues from the front).
   */
  private takeClearedQueue(
    session: Session,
    left: { steering?: string[]; followUp?: string[] } | null,
  ): PendingSteer[] {
    const steering = Array.isArray(left?.steering) ? left.steering : []
    const followUp = Array.isArray(left?.followUp) ? left.followUp : []
    const tracked = session.pendingSteers
    session.pendingSteers = []
    if (steering.length === 0 && followUp.length === 0) return []
    const matched = new Array<PendingSteer | undefined>(steering.length)
    let cursor = tracked.length - 1
    for (let i = steering.length - 1; i >= 0; i--) {
      const text = steering[i]!
      let found = -1
      for (let j = cursor; j >= 0; j--) {
        if (tracked[j]!.text === text) {
          found = j
          break
        }
      }
      if (found !== -1) {
        matched[i] = tracked[found]!
        cursor = found - 1
      }
    }
    const items: PendingSteer[] = steering.map(
      (text, index) => matched[index] ?? { text, images: [], acked: true },
    )
    for (const text of followUp) {
      items.push({ text, images: [], acked: true })
    }
    return items.filter((item) => !isAheadOnly(item.text))
  }

  /**
   * Sends what a settled run left in pi's queue as a prompt of its own, since pi starts no run for
   * it: a message that arrived as the run ended would otherwise wait for the user's next one.
   */
  private async flushQueue(session: Session, proc: Proc): Promise<void> {
    session.queued = 0
    const left = await proc.rpc
      .request<{ steering?: string[]; followUp?: string[] }>({ type: 'clear_queue' })
      .catch(() => null)
    const items = this.takeClearedQueue(session, left)
    if (
      items.length === 0 ||
      session.turn ||
      session.busy ||
      session.switching ||
      session.proc !== proc ||
      proc.cancelling
    ) {
      this.requeue(session, items)
      return
    }
    let index = 0
    while (index < items.length) {
      const current = items[index]!
      const command = current.images.length === 0 ? parseCommand(current.text) : null
      if (!command) break
      if (
        session.turn ||
        session.busy ||
        session.switching ||
        session.proc !== proc ||
        proc.cancelling
      ) {
        this.requeue(session, items.slice(index))
        return
      }
      try {
        const result = await this.runCommand(session, proc, command)
        if (result.stopReason === 'cancelled') {
          this.requeue(session, items.slice(index + 1))
          return
        }
      } catch (error) {
        this.requeue(session, items.slice(index))
        this.hooks.log('warn', `Pi did not run a queued command: ${(error as Error).message}`)
        return
      }
      index++
    }
    const rest = items.slice(index)
    if (rest.length === 0) return
    if (
      session.turn ||
      session.busy ||
      session.switching ||
      session.proc !== proc ||
      proc.cancelling
    ) {
      this.requeue(session, rest)
      return
    }
    // Never bundle a later local command into a raw model prompt; hand it and anything after it
    // back to Kettu's queue so normal prompt submission dispatches it after this turn settles.
    const nextCommandAt = rest.findIndex(
      (item) => item.images.length === 0 && parseCommand(item.text) !== null,
    )
    const toSend = nextCommandAt === -1 ? rest : rest.slice(0, nextCommandAt)
    const deferred = nextCommandAt === -1 ? [] : rest.slice(nextCommandAt)
    const images = toSend.flatMap((item) => item.images)
    try {
      // Pi's `agent_start` opens the turn, as for any run it starts by itself.
      await proc.rpc.request({
        type: 'prompt',
        message: toSend.map((item) => item.text).join('\n\n'),
        ...(images.length > 0 ? { images } : {}),
      })
      if (deferred.length > 0) this.requeue(session, deferred)
    } catch (error) {
      this.requeue(session, rest)
      this.hooks.log('warn', `Pi did not take a queued message: ${(error as Error).message}`)
    }
  }

  private toRequeued(item: PendingSteer): RequeuedMessage {
    if (item.images.length === 0 && !item.content) return item.text
    return {
      text: item.text,
      ...(item.images.length > 0
        ? {
            images: item.images.map((image) => ({
              type: 'image' as const,
              mimeType: image.mimeType,
              data: image.data,
            })),
          }
        : {}),
      ...(item.content ? { content: item.content } : {}),
    }
  }

  /**
   * Hands messages taken out of pi's queue unsent back to the session's own queue, paused, where
   * the user sees them and sends, edits or drops them.
   */
  private requeue(session: Session, items: readonly PendingSteer[]): void {
    if (items.length === 0 || session.hidden) return
    const target = this.targets.get(session.id)
    if (target?.requeue) target.requeue(items.map((item) => this.toRequeued(item)))
    else this.hooks.log('warn', `Pi's ${items.length} unsent messages had no queue to go back to`)
  }

  private result(turn: Turn, reason: StopReason): PromptResult {
    const models: ModelTokens[] = [...turn.models].map(([model, tokens]) => ({ model, tokens }))
    return { stopReason: reason, tokens: turn.tokens, models }
  }

  // Files a `write` replaces.

  /**
   * Reads what the file of a `write` call holds once the reply named the call, while the reply
   * still streams: pi runs the call only after the reply ended, and a read at the call's start
   * would find what the call wrote.
   */
  private noteBefore(
    session: Session,
    proc: Proc,
    callId: string,
    name: string,
    args: unknown,
  ): void {
    if (session.hidden || name !== 'write' || proc.befores.has(callId)) return
    const file = toolPath(args, session.cwd)
    if (!file) return
    // Another call still to run on the file changes it first, so what it holds now is not it.
    const stale = [...proc.befores.values()].some((noted) => noted.file === file)
    proc.befores.set(callId, {
      file,
      text: stale ? Promise.resolve(undefined) : readBefore(file),
    })
  }

  /**
   * A call that changed a file makes what was read of it for later calls out of date: after a
   * `write` the file holds what that call wrote, after any other change nobody knows.
   */
  private fileChanged(session: Session, proc: Proc, callId: string, name: string): void {
    if (!writesFile(name)) return
    const args = session.mapper.call(callId)?.args
    const file = toolPath(args, session.cwd)
    const content = (args as { content?: unknown } | undefined)?.content
    const text: Before = name === 'write' ? writtenBefore(content) : undefined
    for (const [id, noted] of proc.befores) {
      if (id !== callId && (file === null || noted.file === file)) {
        proc.befores.set(id, { file: noted.file, text: Promise.resolve(text) })
      }
    }
  }

  // Extensions' dialogs.

  /** Takes a request of an extension's UI; false for one the mapper shows. */
  private uiRequest(session: Session, proc: Proc, request: PiUiRequest): boolean {
    switch (request.method) {
      case 'setStatus':
        if (request.statusKey === SCOPE_STATUS) {
          const scope = parseScope(request.statusText)
          const changed = !sameScope(session.scope, scope)
          session.scope = scope
          // The first one comes before the session is known, and its options carry the scope.
          if (changed && this.sessions.get(session.id) === session) this.pushConfig(session)
        } else if (request.statusKey === NAVIGATE_READY_STATUS) {
          proc.treeNavReady = true
        } else if (request.statusKey === NAVIGATE_STATUS) {
          this.takeNavigationOutcome(session, proc, request.statusText)
        } else if (
          !session.hidden &&
          !proc.stopping &&
          (session.proc === null || session.proc === proc) &&
          session.extensionUi.apply(request)
        ) {
          this.pushExtensionUi(session)
        }
        return true
      case 'setWidget':
        if (this.handleSubagentWidget(session, proc, request)) return true
        if (
          !session.hidden &&
          !proc.stopping &&
          (session.proc === null || session.proc === proc) &&
          session.extensionUi.apply(request)
        ) {
          this.pushExtensionUi(session)
        }
        return true
      case 'notify':
        if (
          request.notifyType === 'error' &&
          typeof request.message === 'string' &&
          request.message.trim() !== ''
        ) {
          proc.lastNotifyError = request.message.trim().slice(0, 300)
        }
        return false
      case 'select':
      case 'confirm':
      case 'input':
      case 'editor':
        if (request.method === 'confirm' && request.title === PLAN_CHECK_TITLE) {
          const valid =
            proc.permissionNonce !== null &&
            !session.hidden &&
            session.proc === proc &&
            !proc.stopping &&
            typeof request.message === 'string' &&
            sameNonce(proc.permissionNonce, request.message)
          proc.rpc.answer(request.id, { confirmed: valid && session.mode === 'plan' })
          return true
        }
        if (request.method === 'input' && request.title === EXIT_PLAN_TITLE) {
          void this.handleExitPlan(session, proc, request)
          return true
        }
        if (request.method === 'input' && request.title === TOOL_CHECK_TITLE) {
          void this.showToPlugins(session, proc, request)
          return true
        }
        if (request.method === 'confirm' && request.title === PERMISSION_TITLE) {
          void this.handlePermissionGate(session, proc, request)
          return true
        }
        void this.ask(session, proc, request)
        return true
      default:
        // Titles, editor text and unsupported TUI hooks stay out of the transcript.
        return true
    }
  }

  private pushExtensionUi(session: Session): void {
    if (session.hidden || !session.id || this.sessions.get(session.id) !== session) return
    const target = this.targets.get(session.id)
    if (!target) return
    target.apply({
      patches: [{ op: 'session.update', changes: { extensionUi: session.extensionUi.snapshot() } }],
      effects: [],
    })
  }

  private syncExtensionUi(session: Session, target: SessionTarget): void {
    if (session.hidden) return
    const next = session.extensionUi.snapshot()
    const current = target.context().thread.session.extensionUi ?? null
    if (next === null && current === null) return
    target.apply({
      patches: [{ op: 'session.update', changes: { extensionUi: next } }],
      effects: [],
    })
  }

  private clearExtensionUi(session: Session): void {
    if (!session.extensionUi.clear()) return
    if (session.hidden || !session.id) return
    const target = this.targets.get(session.id)
    if (!target) return
    target.apply({
      patches: [{ op: 'session.update', changes: { extensionUi: null } }],
      effects: [],
    })
  }

  private async ask(session: Session, proc: Proc, request: PiUiRequest): Promise<void> {
    const dialog = dialogOf(request)
    const target = this.targets.get(session.id)
    if (!dialog || !target || session.hidden || session.collected !== null) {
      proc.rpc.answer(request.id, { cancelled: true })
      return
    }
    const callId = `pi-ui-${request.id}`
    const entryId = toolEntryId(target.context(), callId)
    const entry: ToolEntry = {
      kind: 'tool',
      id: entryId,
      title: dialog.question.split('\n')[0]!,
      toolKind: 'other',
      status: 'pending',
      content: [],
      locations: [],
      permission: null,
      permissionResult: null,
      question: dialog.question,
      ...(dialog.detail ? { rawInput: dialog.detail } : {}),
    }
    const abort = new AbortController()
    const dialogEntry = { abort, proc, answered: false }
    session.dialogs.set(request.id, dialogEntry)
    // Pi answers a dialog with a timeout by itself once the time is up, and the card goes with it.
    const stopTimer = dialogTimeout(request.timeout, () =>
      abort.abort(new Error('The dialog timed out')),
    )
    let answer: PermissionAnswer = 'cancelled'
    let withdrawn = false
    try {
      answer = await target.requestPermission(
        {
          toolCallId: callId,
          toolEntryId: entryId,
          output: { patches: [{ op: 'entry.add', entry }], effects: [] },
          options: dialog.options,
          reason: t('pi.extension.dialogReason'),
          ...(dialog.questions ? { questions: dialog.questions } : {}),
        },
        abort.signal,
      )
    } catch {
      withdrawn = true
    } finally {
      stopTimer?.()
      session.dialogs.delete(request.id)
    }
    // A dialog withdrawn with its run has no one left to answer.
    if (withdrawn && abort.signal.aborted) {
      if (!dialogEntry.answered) {
        dialogEntry.answered = true
        proc.rpc.answer(request.id, { cancelled: true })
      }
      return
    }
    const given = withdrawn ? { cancelled: true as const } : dialog.answer(answer)
    if (!dialogEntry.answered) {
      dialogEntry.answered = true
      proc.rpc.answer(request.id, given)
    }
    this.deliver(session.id, () => ({
      patches: [
        {
          op: 'entry.update',
          id: entryId,
          changes: { status: 'cancelled' in given ? 'cancelled' : 'completed' },
        },
      ],
      effects: [],
    }))
  }

  /**
   * Shows a tool Pi is about to run to the plugins that may stop it, and answers with why it must
   * not run, or with nothing. One the user was asked about and approved passes the permission gate
   * where the mode would ask about it again.
   */
  private async showToPlugins(session: Session, proc: Proc, request: PiUiRequest): Promise<void> {
    const payload = parsePermissionGatePayload(request.placeholder)
    const target = this.targets.get(session.id)
    const goesOn = (): void => proc.rpc.answer(request.id, { cancelled: true })
    if (
      proc.permissionNonce === null ||
      session.hidden ||
      session.collected !== null ||
      session.proc !== proc ||
      proc.stopping ||
      !payload ||
      !sameNonce(proc.permissionNonce, payload.nonce) ||
      !target?.beforeTool ||
      !target.hasToolPlugins?.()
    ) {
      goesOn()
      return
    }
    const abort = new AbortController()
    const dialog = { abort, proc, answered: false }
    session.dialogs.set(request.id, dialog)
    try {
      const permission = await buildPiPermission(payload, session.cwd, {
        homeDir: this.homeDir(),
        platform: this.platform,
      })
      const answer = await target.beforeTool(
        this.buildPiPermissionRequest(target, request.id, payload, permission, permission.options),
        abort.signal,
      )
      if (dialog.answered) return
      dialog.answered = true
      if (answer && 'stop' in answer) proc.rpc.answer(request.id, { value: answer.stop })
      else {
        if (answer && payload.toolCallId) session.approvedTools.add(payload.toolCallId)
        goesOn()
      }
    } catch {
      if (dialog.answered) return
      dialog.answered = true
      // A plugin that fails lets the tool go on; this is a check that was cut off.
      proc.rpc.answer(request.id, { value: 'Kettu could not finish checking this tool call' })
    } finally {
      session.dialogs.delete(request.id)
    }
  }

  /**
   * Handles a tool permission gate request from Kettu's Pi extension (`tool_call` hook).
   * Validates the per-process nonce, evaluates Kettu's active permission mode (`default`,
   * `accept-edits`, `auto`, `full-access`), resolves canonical tool locations, and routes any
   * promptable calls through `SessionTarget.requestPermission` (fail-closed on mismatch or error).
   */
  private async handlePermissionGate(
    session: Session,
    proc: Proc,
    request: PiUiRequest,
  ): Promise<void> {
    const payload = parsePermissionGatePayload(request.message)
    const target = this.targets.get(session.id)
    const policyMode: PiMode | null = session.mode ?? this.enforcedModeOf(session.options)
    if (
      proc.permissionNonce === null ||
      policyMode === null ||
      session.hidden ||
      session.collected !== null ||
      session.proc !== proc ||
      proc.stopping ||
      !payload ||
      !sameNonce(proc.permissionNonce, payload.nonce) ||
      !target
    ) {
      proc.rpc.answer(request.id, { confirmed: false })
      return
    }
    const hasPlugins = Boolean(target.hasPermissionPlugins?.() && target.checkPermissionPlugin)
    if (policyMode === 'full-access' && !hasPlugins) {
      proc.rpc.answer(request.id, { confirmed: true })
      return
    }
    const abort = new AbortController()
    const dialogEntry = { abort, proc, answered: false }
    session.dialogs.set(request.id, dialogEntry)
    let pendingGate: PendingGate | null = null
    let decisionSessionGrant: ReturnType<typeof evaluatePiPermission> extends infer D
      ? D extends { action: 'ask'; sessionGrant: infer G }
        ? G
        : never
      : never = null
    let answer: PermissionAnswer = 'cancelled'
    let withdrawn = false
    try {
      const homeDir = this.homeDir()
      const permission = await buildPiPermission(payload, session.cwd, {
        homeDir,
        platform: this.platform,
      })
      if (abort.signal.aborted || session.proc !== proc || proc.stopping) {
        withdrawn = true
      } else {
        let decision = evaluatePiPermission(
          payload,
          permission,
          this.policyContext(session, policyMode, homeDir),
        )
        const approved = session.approvedTools.delete(payload.toolCallId)
        if (decision.action === 'ask' && approved) {
          dialogEntry.answered = true
          proc.rpc.answer(request.id, { confirmed: true })
          return
        }
        if (decision.action === 'allow') {
          let confirmed = true
          if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
            const pluginRequest = this.buildPiPermissionRequest(
              target,
              request.id,
              payload,
              permission,
              permission.options,
            )
            const denied = await target.checkPermissionPlugin(pluginRequest, abort.signal)
            if (abort.signal.aborted || session.proc !== proc || proc.stopping) {
              withdrawn = true
            } else if (denied !== null) {
              confirmed = false
            }
          }
          if (!withdrawn) {
            if (!dialogEntry.answered) {
              dialogEntry.answered = true
              proc.rpc.answer(request.id, { confirmed })
            }
            return
          }
        } else if (decision.action === 'deny') {
          if (!dialogEntry.answered) {
            dialogEntry.answered = true
            proc.rpc.answer(request.id, { confirmed: false })
          }
          return
        } else {
          let pluginChecked = false
          if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
            const preflightOptions = optionsWithPiSessionGrant(
              permission.options,
              decision.sessionGrant,
            )
            const preflightRequest = this.buildPiPermissionRequest(
              target,
              request.id,
              payload,
              permission,
              preflightOptions,
              { risk: decision.risk, ...(decision.reason ? { reason: decision.reason } : {}) },
            )
            const denied = await target.checkPermissionPlugin(preflightRequest, abort.signal)
            if (abort.signal.aborted || session.proc !== proc || proc.stopping) {
              withdrawn = true
            } else if (denied !== null) {
              if (!dialogEntry.answered) {
                dialogEntry.answered = true
                proc.rpc.answer(request.id, { confirmed: false })
              }
              return
            } else {
              pluginChecked = true
              // Re-evaluate in case mode or session grants changed during async plugin preflight.
              const activeMode = session.mode ?? policyMode
              decision = evaluatePiPermission(
                payload,
                permission,
                this.policyContext(session, activeMode, homeDir),
              )
              if (decision.action === 'allow') {
                if (!dialogEntry.answered) {
                  dialogEntry.answered = true
                  proc.rpc.answer(request.id, { confirmed: true })
                }
                return
              }
              if (decision.action === 'deny') {
                if (!dialogEntry.answered) {
                  dialogEntry.answered = true
                  proc.rpc.answer(request.id, { confirmed: false })
                }
                return
              }
            }
          }
          if (!withdrawn) {
            decisionSessionGrant = decision.sessionGrant
            const options = optionsWithPiSessionGrant(permission.options, decision.sessionGrant)
            const permissionRequest = this.buildPiPermissionRequest(
              target,
              request.id,
              payload,
              permission,
              options,
              {
                risk: decision.risk,
                ...(decision.reason ? { reason: decision.reason } : {}),
                ...(pluginChecked ? { pluginChecked: true } : {}),
              },
            )
            pendingGate = {
              requestId: request.id,
              proc,
              dialog: dialogEntry,
              payload,
              details: permission,
              request: permissionRequest,
              abort,
              autoAllowed: false,
              pluginDenied: false,
              pluginChecked,
              rechecking: false,
            }
            session.pendingGates.set(request.id, pendingGate)
            answer = await target.requestPermission(permissionRequest, abort.signal)
          }
        }
      }
    } catch {
      withdrawn = true
    } finally {
      session.dialogs.delete(request.id)
      session.pendingGates.delete(request.id)
    }
    if (pendingGate?.pluginDenied) {
      if (!dialogEntry.answered) {
        dialogEntry.answered = true
        proc.rpc.answer(request.id, { confirmed: false })
      }
      return
    }
    if (pendingGate?.autoAllowed && session.proc === proc && !proc.stopping) {
      if (!dialogEntry.answered) {
        dialogEntry.answered = true
        proc.rpc.answer(request.id, { confirmed: true })
      }
      return
    }
    if (withdrawn && abort.signal.aborted) {
      if (!dialogEntry.answered) {
        dialogEntry.answered = true
        proc.rpc.answer(request.id, { cancelled: true })
      }
      return
    }
    const grantSelected =
      !withdrawn &&
      answer !== 'cancelled' &&
      'optionId' in answer &&
      answer.optionId === PI_SESSION_ALLOW_OPTION_ID &&
      decisionSessionGrant !== null
    if (grantSelected && decisionSessionGrant !== null) {
      session.grants.add(decisionSessionGrant)
      if (!dialogEntry.answered) {
        dialogEntry.answered = true
        proc.rpc.answer(request.id, { confirmed: true })
      }
      this.recheckPendingGates(session)
      return
    }
    const allowed =
      !withdrawn &&
      answer !== 'cancelled' &&
      'optionId' in answer &&
      answer.optionId === PI_PERMISSION_ALLOW
    if (!dialogEntry.answered) {
      dialogEntry.answered = true
      proc.rpc.answer(request.id, { confirmed: allowed })
    }
  }

  /**
   * Handles a Plan approval request submitted by Kettu's Pi extension (`exit_plan_mode` tool).
   * Validates the per-process nonce, presents Kettu's standard Plan approval card, and hot-switches
   * the session into the chosen build mode on approval or keeps Plan mode with optional feedback.
   */
  private async handleExitPlan(session: Session, proc: Proc, request: PiUiRequest): Promise<void> {
    const payload = parseExitPlanPayload(request.placeholder)
    const target = this.targets.get(session.id)
    if (
      proc.permissionNonce === null ||
      session.mode !== 'plan' ||
      session.hidden ||
      session.collected !== null ||
      session.proc !== proc ||
      proc.stopping ||
      !payload ||
      !sameNonce(proc.permissionNonce, payload.nonce) ||
      !target
    ) {
      proc.rpc.answer(request.id, { cancelled: true })
      return
    }
    const ctx = target.context()
    const toolCallId = payload.toolCallId || `pi-plan-${request.id}`
    const entryId = toolEntryId(ctx, toolCallId)
    const existing = ctx.thread.byId[entryId]
    const output: MapperOutput =
      existing?.kind === 'tool'
        ? existing.content.length === 0
          ? {
              patches: [
                {
                  op: 'entry.update',
                  id: entryId,
                  changes: { content: [{ type: 'markdown', markdown: payload.plan }] },
                },
              ],
              effects: [],
            }
          : { patches: [], effects: [] }
        : {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: entryId,
                  title: t('pi.plan.title'),
                  toolKind: 'switch_mode',
                  status: 'pending',
                  content: [{ type: 'markdown', markdown: payload.plan }],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          }
    const options = buildPiPlanOptions(session.prePlanMode)
    const abort = new AbortController()
    const dialogEntry = { abort, proc, answered: false }
    session.dialogs.set(request.id, dialogEntry)
    let answer: PermissionAnswer = 'cancelled'
    let withdrawn = false
    try {
      answer = await target.requestPermission(
        {
          toolCallId,
          toolEntryId: entryId,
          output,
          options,
          plan: payload.plan,
        },
        abort.signal,
      )
    } catch {
      withdrawn = true
    } finally {
      session.dialogs.delete(request.id)
    }
    if (withdrawn || answer === 'cancelled' || !('optionId' in answer)) {
      if (!dialogEntry.answered) {
        dialogEntry.answered = true
        proc.rpc.answer(request.id, { cancelled: true })
      }
      return
    }
    const nextMode = EXIT_PLAN_BUILD_MODES[answer.optionId]
    if (nextMode) {
      session.mode = nextMode
      session.prePlanMode = nextMode
      if (session.id) this.sessionModes.set(session.id, nextMode)
      this.pushConfig(session)
      if (!dialogEntry.answered) {
        dialogEntry.answered = true
        proc.rpc.answer(request.id, {
          value: JSON.stringify({ approved: true, mode: nextMode }),
        })
      }
      return
    }
    const note = answer.note?.trim() || undefined
    if (!dialogEntry.answered) {
      dialogEntry.answered = true
      proc.rpc.answer(request.id, {
        value: JSON.stringify({ approved: false, ...(note ? { note } : {}) }),
      })
    }
  }

  private buildPiPermissionRequest(
    target: SessionTarget,
    requestId: string,
    payload: PiPermissionGatePayload,
    permission: PiPermissionRequestDetails,
    options: PermissionRequest['options'],
    meta?: {
      risk?: 'safe' | 'risky' | 'destructive'
      reason?: string
      pluginChecked?: true
    },
  ): PermissionRequest {
    const ctx = target.context()
    const toolCallId = payload.toolCallId || `pi-gate-${requestId}`
    const entryId = toolEntryId(ctx, toolCallId)
    const existing = ctx.thread.byId[entryId]
    const output: MapperOutput =
      existing?.kind === 'tool'
        ? {
            patches: [
              {
                op: 'entry.update',
                id: entryId,
                changes: {
                  title: permission.title,
                  toolKind: permission.toolKind,
                  locations: permission.locations,
                  ...(existing.content.length === 0 && permission.content.length > 0
                    ? { content: permission.content }
                    : {}),
                  ...(permission.rawInput !== undefined ? { rawInput: permission.rawInput } : {}),
                  ...(permission.description !== undefined
                    ? { description: permission.description }
                    : {}),
                },
              },
            ],
            effects: [],
          }
        : {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: entryId,
                  status: 'pending',
                  permission: null,
                  permissionResult: null,
                  title: permission.title,
                  toolKind: permission.toolKind,
                  locations: permission.locations,
                  content: permission.content,
                  ...(permission.rawInput !== undefined ? { rawInput: permission.rawInput } : {}),
                  ...(permission.description !== undefined
                    ? { description: permission.description }
                    : {}),
                },
              },
            ],
            effects: [],
          }
    const mcpOrigin = mcpTool(payload.toolName)
    return {
      toolCallId,
      toolEntryId: entryId,
      output,
      options,
      ...(meta?.risk ? { risk: meta.risk } : {}),
      ...(meta?.reason ? { reason: meta.reason } : {}),
      ...(meta?.pluginChecked ? { pluginChecked: true } : {}),
      ...(permission.shell ? { shell: permission.shell } : {}),
      ...(mcpOrigin
        ? {
            mcpTool: {
              server: mcpOrigin.server,
              tool: mcpOrigin.tool,
              rawInput: payload.input,
            },
          }
        : {}),
    }
  }

  /**
   * Re-evaluates queued permission gate cards after a live mode change or fine-grained session
   * grant so newly permitted non-destructive calls resolve without making the user click twice.
   * Respects PLUG-7: gates that have not passed permission plugins yet run `checkPermissionPlugin`
   * before auto-allowing.
   */
  private recheckPendingGates(session: Session): void {
    const activeMode = session.mode ?? this.enforcedModeOf(session.options)
    if (activeMode === null || session.pendingGates.size === 0) return
    const target = this.targets.get(session.id)
    const ctx = this.policyContext(session, activeMode, this.homeDir())
    for (const gate of [...session.pendingGates.values()]) {
      if (gate.autoAllowed || gate.pluginDenied || gate.rechecking) continue
      const decision = evaluatePiPermission(gate.payload, gate.details, ctx)
      if (decision.action !== 'allow') continue
      if (!gate.pluginChecked && target?.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
        gate.rechecking = true
        void this.recheckGateWithPlugins(session, target, gate)
        continue
      }
      gate.autoAllowed = true
      gate.abort.abort(new Error('Allowed by updated permission policy'))
    }
  }

  private async recheckGateWithPlugins(
    session: Session,
    target: SessionTarget,
    gate: PendingGate,
  ): Promise<void> {
    try {
      const denied = await target.checkPermissionPlugin!(gate.request, gate.abort.signal)
      if (
        gate.abort.signal.aborted ||
        gate.dialog.answered ||
        session.pendingGates.get(gate.requestId) !== gate ||
        session.proc !== gate.proc ||
        gate.proc.stopping
      ) {
        return
      }
      if (denied !== null) {
        gate.pluginDenied = true
        gate.abort.abort(new Error('Denied by permission plugin'))
        return
      }
      gate.pluginChecked = true
      const activeMode = session.mode ?? this.enforcedModeOf(session.options)
      if (activeMode === null) return
      const decision = evaluatePiPermission(
        gate.payload,
        gate.details,
        this.policyContext(session, activeMode, this.homeDir()),
      )
      if (decision.action === 'allow') {
        gate.autoAllowed = true
        gate.abort.abort(new Error('Allowed by updated permission policy'))
      }
    } catch {
      // Fail closed: leave the permission card open or let cancellation settle it.
    } finally {
      gate.rechecking = false
    }
  }

  private policyContext(session: Session, mode: PiMode, homeDir?: string): PiPolicyContext {
    const merged = { ...this.context.env, ...this.context.spec.env }
    const effectiveHome = homeDir ?? os.homedir()
    const enforced = session.options.enforcePermissions === true
    const outerScope = enforced && session.options.enforcedPermissionMode === undefined
    const allowSessionGrants = !enforced || session.options.enforcedSessionGrants === true
    return {
      mode,
      cwd: session.cwd,
      enforced,
      outerScope,
      allowSessionGrants,
      grants: session.grants,
      additionalDirectories: session.options.additionalDirectories,
      skillRoots: session.options.skillRoots,
      localPlugins: session.options.localPlugins,
      piAgentDir: piAgentDir(merged, effectiveHome, this.platform),
      autoAllow: new Set(piAutoAllowTools(session.options.mcpServers ?? [])),
      platform: this.platform,
      homeDir,
    }
  }

  private homeDir(): string | undefined {
    const merged = { ...this.context.env, ...this.context.spec.env }
    const home = this.platform === 'win32' ? (merged.USERPROFILE ?? merged.HOME) : merged.HOME
    return typeof home === 'string' && home !== '' ? home : undefined
  }

  private endDialogs(session: Session, proc?: Proc): void {
    for (const [id, dialog] of [...session.dialogs.entries()]) {
      if (proc && dialog.proc !== proc) continue
      session.dialogs.delete(id)
      if (!dialog.answered && !dialog.proc.stopping) {
        dialog.answered = true
        dialog.proc.rpc.answer(id, { cancelled: true })
      }
      dialog.abort.abort(new Error('The run ended'))
    }
    for (const [id, gate] of [...session.pendingGates.entries()]) {
      if (proc && gate.proc !== proc) continue
      session.pendingGates.delete(id)
    }
  }

  private takeNavigationOutcome(session: Session, proc: Proc, raw: string | undefined): void {
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as {
        reqId?: unknown
        ok?: unknown
        cancelled?: unknown
        error?: unknown
      }
      if (typeof parsed.reqId !== 'string') return
      const nav = session.navigations.get(parsed.reqId)
      if (!nav || nav.proc !== proc) return
      session.navigations.delete(parsed.reqId)
      nav.resolve({
        ok: parsed.ok === true,
        ...(parsed.cancelled === true ? { cancelled: true } : {}),
        ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
      })
    } catch {
      // Malformed status payload is ignored; the caller times out cleanly.
    }
  }

  private endNavigations(session: Session, reason: string, proc?: Proc): void {
    for (const [id, nav] of [...session.navigations.entries()]) {
      if (proc && nav.proc !== proc) continue
      session.navigations.delete(id)
      nav.resolve({ ok: false, error: reason })
    }
  }

  // `pi-subagents` integration (machine-protocol widgets, local `.jsonl` tailing, inspect RPC,
  // and background keep-alive with wakeup handoff protection).

  private subagentRegistry(parentSessionId: string): PiSubagentRegistry {
    let registry = this.subagentRegistries.get(parentSessionId)
    if (!registry) {
      registry = new PiSubagentRegistry(parentSessionId)
      this.subagentRegistries.set(parentSessionId, registry)
    }
    return registry
  }

  /**
   * Consumes `pi-subagents` machine-protocol `setWidget` frames (`subagent-async` and
   * `subagent-inspect`, including emit-then-retract clears and malformed payloads) so raw JSON
   * never leaks into `PiExtensionUi`. Returns true when consumed.
   */
  private handleSubagentWidget(session: Session, proc: Proc, request: PiUiRequest): boolean {
    const kind = classifySubagentWidget(request)
    if (kind === null) return false

    if (kind === 'inspect') {
      if (Array.isArray(request.widgetLines) && request.widgetLines.length > 0) {
        const reply = parseInspectReply(request.widgetLines)
        if (reply) {
          const waiter = session.inspectWaiters.get(reply.requestId)
          if (waiter && waiter.proc === proc) {
            clearTimeout(waiter.timer)
            session.inspectWaiters.delete(reply.requestId)
            waiter.resolve(reply)
          }
        }
      }
      return true
    }

    // `subagent-async` snapshot or clear frame.
    if (
      session.hidden ||
      proc.stopping ||
      (session.proc !== null && session.proc !== proc) ||
      !session.id
    ) {
      return true
    }
    const empty =
      request.widgetLines === undefined ||
      request.widgetLines === null ||
      (Array.isArray(request.widgetLines) && request.widgetLines.length === 0)
    if (empty) {
      // `pi-subagents` temporarily hides its widget while the parent session compacts; treat an
      // empty widget during compaction as a suspension so running async subagents stay active.
      if (session.compacting || session.mapper.isCompacting) {
        this.clearSubagentEmptySettle(session)
        return true
      }
      this.scheduleSubagentEmptySettle(session)
      return true
    }
    const snapshot = parseAsyncStatusSnapshot(request.widgetLines)
    if (!snapshot) return true
    this.clearSubagentEmptySettle(session)
    const registry = this.subagentRegistry(session.id)
    const { diffs, hasActive } = registry.applySnapshot(snapshot)
    this.deliverSubagentDiffs(session, diffs, false)
    this.updateSubagentBackground(session, hasActive)

    // Trigger incremental detail sync for any currently viewed subagents of this parent.
    for (const tail of this.subagentWatchers.values()) {
      if (tail.parentSessionId !== session.id) continue
      const rec = registry.get(tail.sessionId)
      const isTerminal = rec !== undefined && !rec.isRunning
      if (tail.file) {
        if (!isTerminal && !tail.watcher && this.targets.has(tail.sessionId)) {
          this.attachSubagentFsWatcher(tail)
        }
        void this.syncWatchedSubagent(tail, isTerminal).then(() => {
          if (isTerminal) this.closeSubagentFsWatcher(tail)
        })
      } else {
        void this.ensureSubagentLoaded(tail.sessionId, session.id)
      }
    }
    return true
  }

  private deliverSubagentDiffs(
    session: Session,
    diffs: readonly SubagentDiffItem[],
    replaying: boolean,
  ): void {
    if (session.hidden || diffs.length === 0) return
    for (const diff of diffs) {
      if (diff.effect) {
        const effect = diff.effect
        this.deliver(diff.parentSessionId, () => ({ patches: [], effects: [effect] }))
      }
      if (diff.modelChanged) {
        const model = diff.modelChanged
        this.deliver(diff.sessionId, (ctx) => subagentModelPatch(ctx, model))
      }
      if (!replaying && diff.transitionedToTerminal) {
        const tail = this.subagentWatchers.get(diff.sessionId)
        if (tail) {
          void this.finalizeWatchedSubagent(session, tail)
        }
      }
    }
  }

  private async finalizeWatchedSubagent(session: Session, tail: LiveSubagentTail): Promise<void> {
    if (!tail.file) {
      const parsed = parsePiSubagentSessionId(tail.sessionId)
      if (parsed) {
        const rec = this.subagentRegistries.get(tail.parentSessionId)?.get(tail.sessionId)
        const parentFile =
          (await this.fileOf(tail.parentSessionId, tail.cwd || null)) ?? session.file ?? null
        const folders = await this.piFolders()
        const trustedRoots = [folders.sessions, ...(parentFile ? [path.dirname(parentFile)] : [])]
        const resolved = await resolveSubagentSessionFile({
          parentFile,
          trustedRoots,
          platform: this.platform,
          knownSessionFile: rec?.sessionFile,
          asyncId: parsed.asyncId,
          childId: parsed.childId,
          childRunId: rec?.childRunId,
          segments: parsed.segments,
        })
        if (resolved) {
          tail.file = resolved.realFile
          tail.isFork = resolved.isFork
        }
      }
    }
    if (tail.file) {
      await this.syncWatchedSubagent(tail, true)
      this.closeSubagentFsWatcher(tail)
      return
    }
    const parsed = parsePiSubagentSessionId(tail.sessionId)
    if (parsed && session.proc && !session.proc.stopping) {
      await this.refreshSubagentViaInspect(session, tail, parsed.asyncId, parsed.childId, true)
    }
  }

  private updateSubagentBackground(session: Session, hasActive: boolean): void {
    if (session.hidden || !session.id) return
    if (hasActive) {
      this.clearSubagentWakeupHandoff(session)
      if (!session.subagentBackgroundActive) {
        session.subagentBackgroundActive = true
        this.deliver(session.id, () => ({
          patches: [],
          effects: [{ kind: 'backgroundRunning', running: true, listed: false }],
        }))
      }
      return
    }
    if (!session.subagentBackgroundActive) return
    if (!session.turn && !this.done) {
      if (!session.subagentWakeupHandoff) {
        const timer = setTimeout(() => {
          if (session.subagentWakeupHandoff !== timer) return
          session.subagentWakeupHandoff = null
          if (!session.subagentBackgroundActive || this.done) return
          session.subagentBackgroundActive = false
          if (this.sessions.get(session.id) !== session) return
          this.deliver(session.id, () => ({
            patches: [],
            effects: [{ kind: 'backgroundRunning', running: false, listed: false }],
          }))
        }, SUBAGENT_WAKEUP_HANDOFF_MS)
        timer.unref?.()
        session.subagentWakeupHandoff = timer
      }
      return
    }
    this.clearSubagentWakeupHandoff(session)
    this.releaseSubagentBackground(session)
  }

  private scheduleSubagentEmptySettle(session: Session): void {
    if (session.subagentEmptySettle || this.done || !session.id) return
    const timer = setTimeout(() => {
      if (session.subagentEmptySettle !== timer) return
      session.subagentEmptySettle = null
      if (
        this.done ||
        session.hidden ||
        !session.id ||
        session.compacting ||
        session.mapper.isCompacting ||
        this.sessions.get(session.id) !== session
      ) {
        return
      }
      const registry = this.subagentRegistries.get(session.id)
      if (registry) {
        const diffs = registry.settleAllRunning('end_turn', { asyncOnly: true })
        this.deliverSubagentDiffs(session, diffs, false)
      }
      this.updateSubagentBackground(session, false)
    }, SUBAGENT_EMPTY_SETTLE_MS)
    timer.unref?.()
    session.subagentEmptySettle = timer
  }

  private clearSubagentEmptySettle(session: Session): void {
    if (session.subagentEmptySettle) {
      clearTimeout(session.subagentEmptySettle)
      session.subagentEmptySettle = null
    }
  }

  private clearSubagentWakeupHandoff(session: Session): void {
    if (session.subagentWakeupHandoff) {
      clearTimeout(session.subagentWakeupHandoff)
      session.subagentWakeupHandoff = null
    }
  }

  private flushSubagentWakeupHandoff(session: Session): void {
    if (!session.subagentWakeupHandoff) return
    this.clearSubagentWakeupHandoff(session)
    this.releaseSubagentBackground(session)
  }

  private releaseSubagentBackground(session: Session): void {
    if (!session.subagentBackgroundActive) return
    session.subagentBackgroundActive = false
    if (this.done || session.hidden || !session.id) return
    this.deliver(session.id, () => ({
      patches: [],
      effects: [{ kind: 'backgroundRunning', running: false, listed: false }],
    }))
  }

  private async readParentEntryIds(parentFile: string): Promise<Set<string>> {
    const info = await stat(parentFile).catch(() => null)
    if (!info?.isFile()) return new Set()
    const cached = this.parentEntryIdCache.get(parentFile)
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      return cached.ids
    }
    const stored = await readPiSessionEntries(parentFile).catch(() => null)
    const ids = new Set<string>(stored ? stored.entries.map((entry) => entry.id) : [])
    this.parentEntryIdCache.set(parentFile, { size: info.size, mtimeMs: info.mtimeMs, ids })
    while (this.parentEntryIdCache.size > 32) {
      const oldest = this.parentEntryIdCache.keys().next().value
      if (oldest === undefined) break
      this.parentEntryIdCache.delete(oldest)
    }
    return ids
  }

  private async syncWatchedSubagent(tail: LiveSubagentTail, eof: boolean): Promise<void> {
    if (!tail.file || !this.subagentWatchers.has(tail.sessionId)) return
    if (tail.reading) {
      tail.pendingRead = true
      return
    }
    tail.reading = true
    try {
      const result = await readPiSessionEntriesFrom(tail.file, tail.offset, eof)
      tail.offset = result.nextOffset
      if (result.entries.length === 0) return

      let toEmit = result.entries
      if (!tail.forkResolved) {
        const parent = this.sessions.get(tail.parentSessionId)
        const parentFile =
          (await this.fileOf(tail.parentSessionId, tail.cwd || null)) ?? parent?.file ?? null
        const parentIds = parentFile ? await this.readParentEntryIds(parentFile) : new Set<string>()
        const filtered = filterForkedSubagentEntries(result.entries, parentIds, tail.isFork)
        tail.skippedParentCount += filtered.skippedParentCount
        toEmit = filtered.entries
        if (
          toEmit.length > 0 ||
          result.entries.length > filtered.skippedParentCount ||
          (!tail.isFork && filtered.skippedParentCount === 0)
        ) {
          tail.forkResolved = true
        }
      } else {
        toEmit = result.entries.filter((entry) => entry.type !== 'session_info')
      }

      for (const entry of toEmit) {
        if (entry.type === 'session_info') continue
        this.deliver(tail.sessionId, (ctx) => tail.mapper.entry(entry, ctx))
      }
      const model = extractModelFromEntries(toEmit)
      if (model) {
        this.deliver(tail.sessionId, (ctx) => subagentModelPatch(ctx, model))
      }
    } finally {
      tail.reading = false
      if (tail.pendingRead && this.subagentWatchers.has(tail.sessionId)) {
        tail.pendingRead = false
        void this.syncWatchedSubagent(tail, eof)
      }
    }
  }

  private attachSubagentFsWatcher(tail: LiveSubagentTail): void {
    if (!tail.file || tail.watcher) return
    try {
      const watcher = watchUntilGone(tail.file, {}, () => {
        if (tail.debounce) clearTimeout(tail.debounce)
        tail.debounce = setTimeout(() => {
          tail.debounce = null
          const rec = this.subagentRegistries.get(tail.parentSessionId)?.get(tail.sessionId)
          const isTerminal = rec !== undefined && !rec.isRunning
          void this.syncWatchedSubagent(tail, isTerminal).then(() => {
            if (isTerminal) this.closeSubagentFsWatcher(tail)
          })
        }, SUBAGENT_WATCH_DEBOUNCE_MS)
        tail.debounce.unref?.()
      })
      watcher.on('error', () => {
        this.closeSubagentFsWatcher(tail)
      })
      tail.watcher = watcher
    } catch {
      // Fall back to snapshot-driven incremental sync if fs.watch cannot attach.
    }
  }

  private closeSubagentFsWatcher(tail: LiveSubagentTail): void {
    if (tail.debounce) {
      clearTimeout(tail.debounce)
      tail.debounce = null
    }
    if (tail.watcher) {
      try {
        tail.watcher.close()
      } catch {
        // Ignore close errors on already-closed handles.
      }
      tail.watcher = null
    }
  }

  private stopSubagentWatcher(sessionId: string): void {
    const tail = this.subagentWatchers.get(sessionId)
    if (!tail) return
    this.subagentWatchers.delete(sessionId)
    this.closeSubagentFsWatcher(tail)
  }

  private stopSubagentWatchersForParent(parentSessionId: string): void {
    if (!parentSessionId) return
    for (const [id, tail] of [...this.subagentWatchers]) {
      if (tail.parentSessionId === parentSessionId) {
        this.stopSubagentWatcher(id)
      }
    }
  }

  private async refreshSubagentViaInspect(
    session: Session,
    tail: LiveSubagentTail,
    asyncId: string,
    childId: string | undefined,
    force: boolean,
  ): Promise<void> {
    if (tail.inspectPending) return
    const now = Date.now()
    if (!force && now - tail.lastInspectAt < SUBAGENT_INSPECT_THROTTLE_MS) return
    // Avoid issuing a `/subagents-inspect-rpc` prompt while the parent turn is streaming.
    if (session.turn !== null || session.busy || session.switching) {
      session.pendingInspectRefresh.add(tail.sessionId)
      return
    }
    tail.inspectPending = true
    tail.lastInspectAt = now
    try {
      const reply = await this.inspectSubagentViaRpc(session, asyncId, childId)
      if (reply && this.targets.has(tail.sessionId)) {
        this.deliver(
          tail.sessionId,
          (ctx) => mapInspectReplyToOutput(ctx, tail.sessionId, reply).output,
        )
      }
    } finally {
      tail.inspectPending = false
    }
  }

  private drainPendingInspectRefreshes(session: Session): void {
    if (session.pendingInspectRefresh.size === 0) return
    const ids = [...session.pendingInspectRefresh]
    session.pendingInspectRefresh.clear()
    for (const id of ids) {
      const tail = this.subagentWatchers.get(id)
      if (!tail || tail.file || !this.targets.has(id)) continue
      const parsed = parsePiSubagentSessionId(id)
      if (!parsed) continue
      void this.refreshSubagentViaInspect(session, tail, parsed.asyncId, parsed.childId, true)
    }
  }

  /**
   * Sends `/subagents-inspect-rpc` through Pi's RPC prompt channel (serialized per parent session,
   * 5s timeout) and awaits the matching `PI_SUBAGENT_INSPECT_JSON` widget reply.
   */
  private inspectSubagentViaRpc(
    session: Session,
    asyncId: string,
    childId?: string,
  ): Promise<InspectReply | null> {
    const requestId = `req_${randomBytes(6).toString('hex')}`
    const command = buildInspectRpcCommand(requestId, asyncId, childId, 200)
    if (!command) return Promise.resolve(null)

    const run = async (): Promise<InspectReply | null> => {
      const proc = session.proc
      if (
        this.done ||
        !proc ||
        proc.stopping ||
        session.turn !== null ||
        session.busy ||
        session.switching
      ) {
        return null
      }
      let settled = false
      let resolveWaiter!: (reply: InspectReply | null) => void
      const replyPromise = new Promise<InspectReply | null>((resolve) => {
        resolveWaiter = (reply) => {
          if (settled) return
          settled = true
          resolve(reply)
        }
      })
      const timer = setTimeout(() => {
        session.inspectWaiters.delete(requestId)
        resolveWaiter(null)
      }, SUBAGENT_INSPECT_TIMEOUT_MS)
      timer.unref?.()
      session.inspectWaiters.set(requestId, { proc, resolve: resolveWaiter, timer })
      try {
        await proc.rpc.request({ type: 'prompt', message: command }, SUBAGENT_INSPECT_TIMEOUT_MS)
        await session.events
        return await replyPromise
      } catch {
        clearTimeout(timer)
        session.inspectWaiters.delete(requestId)
        return null
      }
    }

    const next = session.inspectQueue.then(run, run)
    session.inspectQueue = next.then(
      () => {},
      () => {},
    )
    return next
  }

  private endInspectWaiters(session: Session, proc?: Proc, clearRefresh = true): void {
    for (const [id, waiter] of [...session.inspectWaiters.entries()]) {
      if (proc && waiter.proc !== proc) continue
      session.inspectWaiters.delete(id)
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    if (clearRefresh) session.pendingInspectRefresh.clear()
  }

  // Kettu's own commands for pi.

  private say(session: Session, markdown: string, link?: { uri: string; name: string }): void {
    this.deliver(session.id, (ctx) => ({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: ctx.nextId(),
            markdown,
            attachments: link ? [{ kind: 'link', uri: link.uri, name: link.name }] : [],
            streaming: false,
            at: ctx.now,
          },
        },
      ],
      effects: [],
    }))
  }

  private async runCommand(
    session: Session,
    proc: Proc,
    command: ParsedCommand,
  ): Promise<PromptResult> {
    const { rpc } = proc
    proc.cancelling = false
    session.busy = true
    try {
      switch (command.name) {
        case 'compact':
          // Its start and end arrive as events, which draw the divider with the summary.
          session.compacting = true
          this.clearSubagentEmptySettle(session)
          try {
            await rpc
              .request({
                type: 'compact',
                ...(command.rest ? { customInstructions: command.rest } : {}),
              })
              .catch((error: unknown) => {
                if (!(error instanceof PiCommandError)) throw error
              })
            await session.events
            await this.readStats(session, proc)
          } finally {
            session.compacting = false
          }
          break
        case 'autocompact':
          this.say(
            session,
            await runPiAutoCompactCommand(
              rpc,
              command.rest,
              session.autoCompact,
              () => syncPiAutoCompact(session),
              (fn) => this.deliver(session.id, fn),
            ),
          )
          break
        case 'export': {
          const state = await rpc.request<PiState>({ type: 'get_state' })
          if (!state.sessionFile || !state.messageCount || !(await isFile(state.sessionFile))) {
            this.say(session, t('pi.export.nothing'))
            break
          }
          const name = `pi-session-${session.id.replace(/[^a-zA-Z0-9_-]/g, '_')}.html`
          const exported = await rpc.request<{ path?: string }>({
            type: 'export_html',
            outputPath: path.join(session.cwd, name),
          })
          if (!exported?.path) throw new AgentRequestError('agent_error', t('pi.export.noPath'))
          this.say(session, t('pi.export.done'), {
            uri: `file://${exported.path}`,
            name: path.basename(exported.path),
          })
          break
        }
        case 'session':
          this.say(session, statsMessage(await rpc.request<PiStats>({ type: 'get_session_stats' })))
          break
        case 'name':
          if (!command.rest) {
            this.say(session, t('pi.name.usage'))
            break
          }
          await rpc.request({ type: 'set_session_name', name: command.rest })
          await session.events
          this.say(session, t('pi.name.done', { name: command.rest }))
          break
        case 'steering':
        case 'follow-up': {
          const steering = command.name === 'steering'
          const label = t(steering ? 'pi.queue.steering' : 'pi.queue.followUp')
          if (!command.rest) {
            const state = await rpc.request<PiState>({ type: 'get_state' })
            const mode = (steering ? state.steeringMode : state.followUpMode) ?? '?'
            this.say(session, t('pi.queue.mode', { label, mode }))
            break
          }
          const mode = queueMode(command.rest)
          if (!mode) {
            this.say(session, t('pi.queue.usage', { name: command.name }))
            break
          }
          await rpc.request({ type: steering ? 'set_steering_mode' : 'set_follow_up_mode', mode })
          this.say(session, t('pi.queue.set', { label, mode }))
          break
        }
        case 'changelog': {
          const text = await readChangelog(this.cli)
          this.say(
            session,
            text === null
              ? t('pi.changelog.missing')
              : text.length > CHANGELOG_CHARS
                ? `${text.slice(0, CHANGELOG_CHARS)}\n\n…`
                : text,
          )
          break
        }
      }
    } catch (error) {
      // A command the user stopped ends as a stopped turn does.
      if (!proc.cancelling) throw commandError(error)
    } finally {
      session.busy = false
    }
    const stopped = proc.cancelling
    proc.cancelling = false
    return { stopReason: stopped ? 'cancelled' : 'end_turn', tokens: null, models: [] }
  }

  // Helpers.

  /**
   * Maps for the session's target and applies it; false when the mapper shows nothing of it.
   * Without a target yet, the mapping waits for one.
   */
  private deliver(sessionId: string, map: Deferred): boolean | null {
    if (this.sessions.get(sessionId)?.hidden) return null
    const target = this.targets.get(sessionId)
    if (!target) {
      this.hold(sessionId, map)
      return null
    }
    const output = map(target.context())
    if (!output) return false
    if (output.patches.length > 0 || output.effects.length > 0) target.apply(output)
    return true
  }

  private hold(sessionId: string, map: Deferred): void {
    if (this.unregistered.has(sessionId) || this.pendingCount >= PENDING_EVENTS) return
    const list = this.pending.get(sessionId) ?? []
    list.push(map)
    this.pending.set(sessionId, list)
    this.pendingCount++
  }

  private dropPending(sessionId: string): void {
    const held = this.pending.get(sessionId)
    if (!held) return
    this.pending.delete(sessionId)
    this.pendingCount -= held.length
  }

  private requireSession(sessionId: string): Session {
    this.assertOpen()
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.noSession', { id: sessionId }),
        RESOURCE_NOT_FOUND,
      )
    }
    return session
  }

  private assertOpen(): void {
    if (this.done) throw new AgentRequestError('closed', 'Pi stopped')
  }
}

/** Events the mapper takes no part of and nobody needs to hear about. */
const QUIET: ReadonlySet<string> = new Set([
  'turn_start',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_update',
  'auto_retry_end',
  'summarization_retry_scheduled',
  'summarization_retry_attempt_start',
  'summarization_retry_finished',
  'entry_appended',
  'bash_execution_update',
])

async function isFile(file: string): Promise<boolean> {
  return (await stat(file).catch(() => null))?.isFile() ?? false
}

function sameNonce(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Pi's changelog, in the package the program belongs to; null when it is not found there. */
async function readChangelog(cli: string): Promise<string | null> {
  let dir = path.dirname(await realpath(cli).catch(() => cli))
  for (let up = 0; up < 5; up++) {
    try {
      const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as {
        name?: unknown
      }
      if (typeof manifest.name === 'string' && manifest.name.endsWith('pi-coding-agent')) {
        return await readFile(path.join(dir, 'CHANGELOG.md'), 'utf8')
      }
    } catch {
      // Not the package's folder.
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}
