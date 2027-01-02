// The host's JSON files: versioned, migrated at load, written atomically and debounced.

import { copyFile, link, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { readSessionHome, type SessionHome } from '@shared/at-limit'
import { parseStoredSessionGoal, type SessionGoal } from '@shared/session-goal'
import { parseBotToolSet, type BotToolSet } from '@shared/bot-tools'
import {
  isPinnedProjectSortMode,
  isPinnedSessionSortMode,
  isSessionSortMode,
  MAX_PINNED_BOT_ORDER,
  MAX_PINNED_PROJECT_ORDER,
  MAX_SESSION_ORDER,
  sanitizeContinuePaused,
  type AgentAccount,
  type AgentUpdate,
  type LastTurn,
  type PinnedProjectSortMode,
  type PinnedSessionSortMode,
  type PlanLimit,
  type ProviderBalance,
  type SessionPinScope,
  type SessionSortMode,
  type VersionMoveReason,
} from '@shared/agent-host'
import {
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  isSetupMinutes,
  type ProjectWorktreeSettings,
  type WorktreeRepositoryRecord,
} from '@shared/git'
import { parseBotDelivery, type BotDelivery } from '@shared/bot-delivery'
import { parsePendingIdleReports, type PendingIdleReport } from './sessions/idle-reports'
import { parseStoredArchiveFields, type SessionAutoArchived } from './sessions/auto-archive'
import { BOT_ROLE_ID } from '@shared/bot-channel-roles'
import { storedDelivery } from '@shared/routine-delivery'
import { isRoutineHold } from '@shared/routine-hold'
import { routineWaitOf } from '@shared/routine-wait'
import {
  isBotGrantLevel,
  isBotRequestSourceKind,
  isBotWorkVisibility,
  type BotGrantLevel,
  type BotSessionRef,
} from '@shared/bots'
import { isSessionImportTier, type SessionImportInfo } from '@shared/session-import'
import { isHarnessId } from '@shared/agents'
import type { RemoteStarterRef } from '@shared/host-dispatch'
import {
  isTaskPermissionPolicy,
  isWorkflowPermissionMode,
  type ModeRank,
  type TaskPermissionPolicy,
} from '@shared/permission-modes'
import {
  mergeProviderBindings,
  type AgentDefaultProviderChoice,
  type AgentProviderBinding,
  type AgentProvidersConfig,
  type AgentProviderTerminalConfig,
} from '@shared/agent-providers'
import { isProviderProtocol } from '@shared/providers'
import {
  parseProjectGroups,
  sanitizeProjectGroupId,
  type ProjectGroup,
} from '@shared/project-groups'
import { parseProjectIcon, type ProjectIcon } from '@shared/project-icon'
import { parseProjectScripts, type ProjectScript } from '@shared/project-scripts'
import { isSessionFailureReason, sanitizeRetryAt } from '@shared/session-failure'
import { isStepMode, parseStepAllowedPaths, type SessionTaskRef } from '@shared/workflow'
import { parseCommentBatchMessage } from '@shared/artifact-comments'
import {
  isAgentId,
  isQueuedComments,
  isUserContent,
  parseFromChannel,
  isWebhookCallId,
  parseFromSession,
  type AgentId,
  type FromSession,
  type InterSessionKind,
  type PromptCache,
  type QueuedPrompt,
  type SessionInterrupted,
  type SessionInterruptedReason,
  type SessionProviderView,
  type UserContent,
} from '@shared/thread'
import {
  isPermissionScope,
  isRoutineReportPolicy,
  isRunTrigger,
  isSchedule,
  isTimeLimit,
  isKeptRunSessions,
  DEFAULT_KEPT_RUN_SESSIONS,
  DEFAULT_ROUTINE_REPORT_POLICY,
  ROUTINE_ID,
  ROUTINE_NAME_CHARS,
  ROUTINE_OPTION_CHARS,
  ROUTINE_OPTION_LIMIT,
  ROUTINE_PATH_CHARS,
  ROUTINE_READ_ROOTS_LIMIT,
  PROMPT_CHARS,
  type Routine,
  type RoutineRef,
} from '@shared/routines'
import { repairCutText } from '@shared/whole-text'
import {
  inWriteTurn,
  replaceFile,
  replaceFileIfChanged,
  writeTemporary,
} from '../main/atomic-write'
import type { LimitsOwner } from './agent-manager/limits-owner'
import type { AgentInit, ForkPoint, RewindPoint } from './connection'
import type { StorageWriteOutcome } from './disk-full'
import { LAST_TURN_REASONS } from './sessions/last-turn-reasons'
import { movedChatFields, type MovedBotChat } from './sessions/moved-chat-record'
import { withoutCommands } from './sessions/prompt-sender'
import { earlierOf, sideRecordOf, type EarlierAgent, type SideRecord } from './sessions/side-record'
export type { EarlierAgent }
import { isTurnOrigin, type TurnOrigin } from './turn-origin'
import { UnreadableEntries, type UnreadableEntry } from './unreadable'
import { isVersion } from './versions'
import { isPathBases, type PathBase } from './workflow/model'
import { agentCopiesOf, type AgentDirCopy } from './worktrees/agent-copies'

export type LogFn = (level: 'info' | 'warn' | 'error', message: string) => void

/** Upgrades data of version `n` to version `n + 1`. Pure, so it can be unit-tested. */
export type Migration = (data: Record<string, unknown>) => Record<string, unknown>

export type MigrationResult =
  | { kind: 'ok'; data: Record<string, unknown>; from: number }
  | { kind: 'newer'; version: number }
  | { kind: 'invalid'; reason: string }

/** Runs the migrations from the file's version up to `current`. */
export function migrate(
  raw: unknown,
  current: number,
  migrations: Readonly<Record<number, Migration>>,
): MigrationResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { kind: 'invalid', reason: 'not a JSON object' }
  }
  const version = (raw as { version?: unknown }).version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { kind: 'invalid', reason: 'missing or invalid version' }
  }
  if (version > current) return { kind: 'newer', version }
  let data = raw as Record<string, unknown>
  for (let v = version; v < current; v++) {
    const step = migrations[v]
    if (!step) return { kind: 'invalid', reason: `no migration from version ${v}` }
    data = { ...step(data), version: v + 1 }
  }
  return { kind: 'ok', data, from: version }
}

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY'])
const HARDLINK_UNSUPPORTED = new Set([
  'EPERM',
  'EOPNOTSUPP',
  'ENOTSUP',
  'ENOSYS',
  'EXDEV',
  'EINVAL',
])

interface StorageWriteObserver {
  root: string
  listener: (outcome: StorageWriteOutcome) => void
}

const storageWriteObservers = new Set<StorageWriteObserver>()

function isWithinRoot(file: string, root: string): boolean {
  const resolved = path.resolve(file)
  const rel = path.relative(root, resolved)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * Observes atomic and state-file writes under `rootDir` (typically a host's `userDataPath`),
 * returning an unsubscribe callback. Scoped by root so concurrent test hosts never cross-talk.
 */
export function observeStorageWrites(
  rootDir: string,
  listener: (outcome: StorageWriteOutcome) => void,
): () => void {
  const observer: StorageWriteObserver = { root: path.resolve(rootDir), listener }
  storageWriteObservers.add(observer)
  return () => {
    storageWriteObservers.delete(observer)
  }
}

/** Reports a state-file write outcome to observers registered for its root folder. */
export function notifyStorageWrite(file: string, ok: boolean, error?: unknown): void {
  if (storageWriteObservers.size === 0) return
  const outcome: StorageWriteOutcome = ok ? { file, ok: true } : { file, ok: false, error }
  for (const observer of [...storageWriteObservers]) {
    if (isWithinRoot(file, observer.root)) observer.listener(outcome)
  }
}

/** Renames `from` to `to`, retrying briefly when Windows scanners or indexers hold a handle. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  // On Windows a scanner or indexer can hold the target open for a moment.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 4 || !RETRYABLE.has(code)) throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
}

/** Replaces `file` through a temporary file of its own, after the writes of it asked for before. */
export async function writeFileAtomic(
  file: string,
  contents: string,
  replace: typeof replaceFileIfChanged = replaceFile,
): Promise<void> {
  try {
    await replace(file, contents, renameWithRetry)
    notifyStorageWrite(file, true)
  } catch (error) {
    notifyStorageWrite(file, false, error)
    throw error
  }
}

/**
 * Atomically creates `file` with `contents`, refusing to overwrite any existing target (throwing
 * `EEXIST` when `file` already exists as a file, symlink, or directory).
 *
 * Writes and syncs a unique sibling temp file first, then publishes it with `link(tmp, file)` so
 * the target appears complete without replacing an existing entry. On filesystems that disallow
 * hard links, falls back to `open(file, 'wx')` (`O_CREAT | O_EXCL`), which still prevents
 * replacing an existing target at the kernel level.
 */
export async function writeFileAtomicExclusive(file: string, contents: string): Promise<void> {
  try {
    await inWriteTurn(file, () => createFile(file, contents))
    notifyStorageWrite(file, true)
  } catch (error) {
    notifyStorageWrite(file, false, error)
    throw error
  }
}

async function createFile(file: string, contents: string): Promise<void> {
  const tmp = await writeTemporary(file, contents)
  try {
    await link(tmp, file)
    return
  } catch (linkError) {
    const code = (linkError as NodeJS.ErrnoException).code ?? ''
    if (!HARDLINK_UNSUPPORTED.has(code)) throw linkError
  } finally {
    await rm(tmp, { force: true }).catch(() => {})
  }

  // Fallback for filesystems without hard-link support: O_CREAT | O_EXCL never overwrites.
  const handle = await open(file, 'wx')
  try {
    try {
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await rm(file, { force: true }).catch(() => {})
    throw error
  }
}

/** A save that changes nothing leaves the file alone, and counts as one that reached the disk. */
const writeStateFile = (file: string, contents: string): Promise<void> =>
  writeFileAtomic(file, contents, replaceFileIfChanged)

export type LoadStatus = 'missing' | 'ok' | 'migrated' | 'corrupt' | 'newer'

export interface JsonFileOptions<T> {
  file: string
  version: number
  migrations: Readonly<Record<number, Migration>>
  /**
   * Returns the parsed data, or an error message when the data is not valid. Entries it leaves out
   * go into `left`, for a file with `unreadable`.
   */
  parse(data: Record<string, unknown>, left: UnreadableEntry[]): T | string
  /** Keeps the original and what did not read of it before the file is written again. */
  unreadable?: UnreadableEntries
  empty(): T
  log: LogFn
  debounceMs?: number
  /** Written without indentation, for a large file that is rewritten often. */
  compact?: boolean
  /** What is written for the data, when the file keeps it in another shape than `parse` gives. */
  serialize?(data: T): unknown
  /** 直接返回完整 JSON 文本（跳过 `JSON.stringify`），用于局部增量序列化；仍由原子写盘补齐末尾换行。 */
  serializeRaw?(data: T): string
  /** The first wait before a failed write is tried again; each failure after it doubles it. */
  retryMs?: number
  now?: () => number
  /** Overrides `writeStateFile` for tests that inject filesystem failures such as ENOSPC. */
  writeFile?: (file: string, contents: string) => Promise<void>
  /** Called after every write attempt with whether it reached disk or failed. */
  onWrite?: (outcome: StorageWriteOutcome) => void
}

/** The longest a failed write waits before it is tried again. */
const MAX_RETRY_MS = 60_000

/** The file name a corrupt file is moved to, safe on every platform. */
export function corruptName(file: string, at: number): string {
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-')
  return `${file}.corrupt-${stamp}.json`
}

export interface JsonFileSaveOptions {
  /** 本次保存的自定义防抖延时（毫秒）；省略时沿用构造参数 `debounceMs`。 */
  delayMs?: number
}

export class JsonFile<T> {
  private pending: T | null = null
  /** Monotonic generation incremented on every `save()` call to reject stale retries. */
  private generation = 0
  /** Generation of the snapshot currently waiting in `pending`. */
  private pendingGeneration = 0
  /** Highest generation confirmed written to disk. */
  private persistedGeneration = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  /** 当前已调度防抖定时器的预计触发时间戳，用于支持按更短延时动态提前落盘。 */
  private timerDueAt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /** Writes that failed in a row. */
  private failures = 0
  /** The writes in turn; each settles to whether it reached the disk. */
  private writing: Promise<boolean> = Promise.resolve(true)
  private readonly writeListeners = new Set<(outcome: StorageWriteOutcome) => void>()
  /** 动态注入的原始 JSON 序列化器，优先级高于构造参数 `options.serializeRaw`。 */
  private serializeRawFn?: (data: T) => string
  /** A file from a newer version of the app is never overwritten. */
  readOnly = false
  status: LoadStatus = 'missing'
  backupPath: string | null = null

  constructor(private readonly options: JsonFileOptions<T>) {
    if (options.onWrite) this.writeListeners.add(options.onWrite)
  }

  get file(): string {
    return this.options.file
  }

  get unreadable(): UnreadableEntries | undefined {
    return this.options.unreadable
  }

  /** 动态设置或清除原始 JSON 序列化回调，用于局部增量序列化缓存。 */
  setSerializeRaw(fn: ((data: T) => string) | undefined): void {
    this.serializeRawFn = fn
  }

  /** Subscribes to write completions and failures for this file. */
  onWrite(listener: (outcome: StorageWriteOutcome) => void): () => void {
    this.writeListeners.add(listener)
    return () => {
      this.writeListeners.delete(listener)
    }
  }

  private emitWrite(outcome: StorageWriteOutcome): void {
    for (const listener of [...this.writeListeners]) listener(outcome)
  }

  async load(): Promise<T> {
    const { file, log, unreadable } = this.options
    await unreadable?.load()
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.status = 'missing'
        return this.options.empty()
      }
      throw error
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return this.recover('it is not valid JSON')
    }
    const migrated = migrate(raw, this.options.version, this.options.migrations)
    if (migrated.kind === 'newer') {
      this.readOnly = true
      this.status = 'newer'
      log(
        'warn',
        `${path.basename(file)} has version ${migrated.version}, newer than this app understands (${this.options.version}); it is left untouched and changes are not saved this run`,
      )
      return this.options.empty()
    }
    if (migrated.kind === 'invalid') return this.recover(migrated.reason)
    const left: UnreadableEntry[] = []
    const parsed = this.options.parse(unreadable?.join(migrated.data) ?? migrated.data, left)
    if (typeof parsed === 'string') return this.recover(parsed)
    this.status = migrated.from === this.options.version ? 'ok' : 'migrated'
    if (this.status === 'migrated') {
      log('info', `Migrated ${path.basename(file)} from version ${migrated.from}`)
      this.save(parsed)
    }
    const write = (): Promise<boolean> => {
      this.save(parsed)
      return this.flushWritten()
    }
    if (unreadable && !(await unreadable.settleWith(left, write))) this.readOnly = true
    return parsed
  }

  /** Keeps the file as it is on disk beside it, before `what` changes it; whether it could. */
  async keepCopy(what: string): Promise<boolean> {
    const { file, log } = this.options
    const stamp = new Date((this.options.now ?? Date.now)()).toISOString().replace(/[:.]/g, '-')
    // Not named as a JSON file, so nothing that goes over those changes the copy.
    const copy = `${file}.before-${what}-${stamp}`
    try {
      await copyFile(file, copy)
    } catch (error) {
      log('warn', `Could not keep a copy of ${path.basename(file)}: ${(error as Error).message}`)
      return false
    }
    log('info', `Kept ${path.basename(file)} as ${path.basename(copy)}`)
    return true
  }

  private async recover(reason: string): Promise<T> {
    const { file, log, unreadable } = this.options
    const backup = (await unreadable?.lose()) ?? corruptName(file, (this.options.now ?? Date.now)())
    if (!unreadable) await rename(file, backup)
    this.status = 'corrupt'
    this.backupPath = backup
    log(
      'error',
      `${path.basename(file)} could not be read (${reason}); it is kept as ${path.basename(backup)} and Kettu started from an empty state`,
    )
    return this.options.empty()
  }

  /**
   * 调度一次防抖落盘；同一窗口内的多次变更合并为一次写入。
   * 支持通过 `options.delayMs` 指定分级防抖延时：若已有更长延时的定时器在等待，会缩短为更短的新延时。
   */
  save(data: T, options?: JsonFileSaveOptions): void {
    if (this.readOnly) return
    this.generation += 1
    this.pending = data
    this.pendingGeneration = this.generation
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const delay = Math.max(0, options?.delayMs ?? this.options.debounceMs ?? 500)
    const dueAt = Date.now() + delay
    if (this.timer !== null) {
      if (dueAt >= this.timerDueAt) return
      clearTimeout(this.timer)
      this.timer = null
    }
    this.timerDueAt = dueAt
    this.timer = setTimeout(() => {
      this.timer = null
      this.timerDueAt = 0
      void this.writePending()
    }, delay)
  }

  private writePending(): Promise<boolean> {
    const data = this.pending
    if (data === null) return this.writing
    const writeGen = this.pendingGeneration
    this.pending = null
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const { serialize, compact } = this.options
    const serializeRaw = this.serializeRawFn ?? this.options.serializeRaw
    const json = serializeRaw
      ? serializeRaw(data)
      : JSON.stringify(serialize ? serialize(data) : data, null, compact ? undefined : 2)
    const contents = `${json}\n`
    const writer = this.options.writeFile ?? writeStateFile
    const customWriter = this.options.writeFile !== undefined
    this.writing = this.writing
      .then(() => writer(this.options.file, contents))
      .then(
        () => {
          if (writeGen > this.persistedGeneration) {
            this.persistedGeneration = writeGen
          }
          this.failures = 0
          if (this.pending !== null && this.pendingGeneration <= this.persistedGeneration) {
            this.pending = null
          }
          if (this.retryTimer && this.pending === null) {
            clearTimeout(this.retryTimer)
            this.retryTimer = null
          }
          if (customWriter) notifyStorageWrite(this.options.file, true)
          this.emitWrite({ file: this.options.file, ok: true })
          return true
        },
        (error: unknown) => {
          this.options.log(
            'error',
            `Could not write ${this.options.file}: ${(error as Error).message}`,
          )
          if (customWriter) notifyStorageWrite(this.options.file, false, error)
          this.emitWrite({ file: this.options.file, ok: false, error })
          // Only retry if this failed write is still the latest snapshot and has not been
          // superseded by a newer queued or persisted save.
          if (writeGen === this.generation && writeGen > this.persistedGeneration) {
            this.pending = data
            this.pendingGeneration = writeGen
            this.retryLater()
          }
          return false
        },
      )
    return this.writing
  }

  private retryLater(): void {
    if (this.timer || this.retryTimer) return
    const delay = Math.min((this.options.retryMs ?? 5_000) * 2 ** this.failures, MAX_RETRY_MS)
    this.failures++
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.writePending()
    }, delay)
    this.retryTimer.unref?.()
  }

  /** Writes what is pending now, and waits for writes in flight. */
  async flush(): Promise<void> {
    await this.flushWritten()
  }

  /** `flush`, resolving to whether the last write reached the disk. */
  flushWritten(): Promise<boolean> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
      this.timerDueAt = 0
    }
    return this.writePending()
  }
}

// The files and their validators.

export interface ProjectRecord {
  path: string
  drivePath?: string
  name: string
  /** Set when `name` was chosen by the user rather than derived from the folder basename. */
  customName?: true
  /** Custom sidebar icon (built-in icon with optional color, or emoji). */
  icon?: ProjectIcon
  /** Additional local source folders associated with this project (excluding `path`). */
  folders?: string[]
  /** Found repositories to leave out, relative to `path` with `/` separators. */
  ignoreRepositories?: string[]
  /**
   * Deep-discovered or manually selected Git repositories persisted for this project:
   * `/`-separated relative paths inside `path`, or canonical absolute paths inside `folders`.
   */
  rememberedRepositories?: string[]
  addedAt: number
  lastOpenedAt: number
  pinnedAt?: number
  pinScope?: 'sidebar'
  archivedAt?: number // when the user archived it; hidden from the sidebar while set
  order?: number // its place once the user moved a project on this host; earlier ones come first
  /** Optional sidebar project group ID on this host (omitted when ungrouped). */
  groupId?: string
  sessionSort?: SessionSortMode
  sessionOrder?: string[]
  worktree?: Partial<ProjectWorktreeSettings> // only what differs from the defaults
  /** 项目级自定义一键脚本列表（未配置时省略）。 */
  scripts?: ProjectScript[]
}

/**
 * The worktree Kettu made for a session. `removed`: Kettu removed the folder and kept the branch,
 * or removed both; a record that does not read keeps the session read-only as `branch`.
 */
export interface WorktreeRecord {
  path: string
  /** Working directory inside a task folder matching projectPath; omitted when equal to `path`. */
  cwd?: string
  branch: string
  base: string
  baseOid: string
  /** Linked repository worktrees inside a task folder; omitted for single-repository records. */
  repositories?: WorktreeRepositoryRecord[]
  /** The project's agent config folders that were copied into the task folder. */
  agentCopies?: AgentDirCopy[]
  removed?: 'worktree' | 'branch'
  pending?: true // its preparation has not finished, so a restart shows it as failed
  /**
   * True when this worktree was imported from an external CLI session rather than created by Kettu.
   * External worktrees are strictly read-only to Kettu's lifecycle and must never be auto-cleaned.
   */
  externalWorktree?: true
}

export interface ProjectsFile {
  version: 1
  projects: ProjectRecord[]
  projectGroups?: ProjectGroup[]
  noProjectPinnedAt?: number // when the user pinned the No project group
  noProjectPinScope?: 'sidebar'
  noProjectSessionSort?: SessionSortMode
  noProjectSessionOrder?: string[]
  pinnedSessionSort?: PinnedSessionSortMode
  pinnedSessionOrder?: string[]
  pinnedProjectSort?: PinnedProjectSortMode
  pinnedProjectOrder?: string[]
  pinnedBotOrder?: string[]
  /** The moves on other hosts that `pinnedProjectOrder` has followed, by id. */
  followedMoves?: string[]
  /** The Bots' own folders that were listed by mistake have been taken out. */
  botWorkspacesSorted?: true
}

/** How many opened pull requests a session keeps; the oldest go first. */
export const MAX_SESSION_PULL_REQUESTS = 20
export const MAX_DISMISSED_REFERENCES = 200

/** Enforced Bot work permission ceiling persisted on `bot_work` sessions. */
export interface BotWorkPermissionRecord {
  level: BotGrantLevel
  requestedMode?: string
}

/** A role a session started as; `name` is the role's own name, `title` what the user sees. */
export interface SessionRole {
  name: string
  title: string
  instructions: string
}

export interface SessionRecord {
  id: string
  agentId: AgentId
  acpSessionId: string
  projectPath: string
  drivePath?: string
  /** 标记该会话属于无项目（Scratch）会话，便于自定义根目录变更或重启后持续兼容识别。 */
  scratch?: true
  /** Primary path of the owning project when `projectPath` is an additional source folder. */
  projectOwner?: string
  /** Authorized directory snapshot captured when the session was created (omitted for single-folder sessions). */
  folders?: string[]
  title: string | null
  titleSource?: 'agent' | 'written' | 'given' // absent: the cut first line (or none); 'given': set explicitly by an agent, plugin or workflow
  /** The naming constraints had their one try at the agent's own title, or the user gave it. */
  titleConstrained?: true
  /** `titleConstrained` was set by a version that tells the user's title from the agent's own. */
  titleOriginKnown?: true
  createdAt: number
  updatedAt: number
  lastViewedAt: number | null
  /** The user marked it unread, which only opening it, or writing in it, takes back. */
  manualUnread?: true
  parentId: string | null
  origin: 'user' | 'subagent' | 'routine' | 'task' | 'bot_main' | 'bot_work'
  routine?: RoutineRef // a routine's run, when origin is 'routine'
  task?: SessionTaskRef // a workflow step's session, when origin is 'task'
  /** Persisted session-scoped auto-allow for Kettu-gated Pi workflow step sessions across revivals. */
  sessionAlwaysAllow?: true
  /** 标记用户在个人 Bot 对话中已自由选用原生权限模式，恢复会话时不再被旧作用域覆盖。 */
  botModeChosen?: true
  /** A webhook's work session until the owner widens it: its later calls may go on in it. */
  botOutsideOnly?: true
  /** Webhook calls the session took but never ran, by delivery id, the latest last. */
  botDroppedCalls?: string[]
  /** The user's mode a Bot's turn lowered, put back once that turn ends. */
  botTurnRestore?: BotTurnRestore
  /**
   * Persisted task/routine/owner-bot permission policy ceiling so sub-sessions started from this
   * session inherit the right ceiling even after an idle release or host restart.
   */
  permissionPolicy?: TaskPermissionPolicy
  /** The user picked the mode of an unranked session with a `permissionPolicy`, which yields to it. */
  modeChosen?: true
  /** Persisted relative file/folder allowlist constraining auto-approved edits in a workflow step session. */
  stepAllowedPaths?: string[]
  /** The files before a paired computer's step began here, which its changes are found against. */
  stepPathBase?: PathBase[]
  /** Who set off the session's last turn, which the turns that carry it on keep. */
  turnOrigin?: TurnOrigin
  /** When the user last wrote in it, which starts a turn or joins the running one. */
  userTurnAt?: number
  /** The level its last turn ran at, once someone outside wrote in it; `own` for the owner's. */
  turnLevel?: BotGrantLevel | 'own'
  /** The role of whom that turn answered, by which what carries it on is measured again. */
  turnRole?: string
  /**
   * It began in an `outside` turn or came through a channel, kept once nothing else tells: its later
   * turns do not, and neither do links to its starter that are dropped or were never kept.
   */
  startedOutside?: true
  /** The user or another session wrote in a one-off session again after the message it began with. */
  continued?: true
  /** Whether a routine session is allowed to spawn sub-sessions via `start_session`. */
  routineAllowSubsessions?: boolean
  bot?: BotSessionRef // Owning Bot metadata for bot_main and bot_work sessions
  movedChat?: MovedBotChat // a chat whose Bot lives on another computer now
  /** Effective Bot work permission ceiling captured at dispatch time; cleared if user switches native mode. */
  botWorkPermission?: BotWorkPermissionRecord
  /** A Bot work session from another computer: what its home told it about delivering. */
  botContext?: string
  /** The skills and servers of the Bot on another computer that sent the work. */
  botTools?: BotToolSet
  /** The titles of those this computer does not have. */
  missingBotTools?: string[]
  /** That session's change as last reported, with the user's answers its home sent back. */
  botDelivery?: BotDelivery
  /** When the user last sent that session on, which its home counts as the work starting again. */
  botResumedAt?: number
  side?: SideRecord // set on a side chat of the session `parentId` names, which is in no list
  /** Kept from a side chat after its agent saw side instructions; cleared on the next message. */
  sideKept?: true
  description: string | null
  branch: string | null
  queue?: QueuedPrompt[] // prompts that were waiting when it was saved
  /** Inter-session reports and tool messages waiting outside the user-visible composer queue. */
  pendingInterSession?: QueuedPrompt[]
  /** Callers that got a "not idle" report and await one final idle or terminal notification. */
  pendingIdleReports?: PendingIdleReport[]
  ultracode?: boolean // legacy override, read only when migrating an old thread
  customTitle?: string // the user's own title, which wins over the agent's
  cache?: PromptCache // the main thread's prompt cache as its last turn left it, for the sidebar
  model?: string // the model option as its last turn left it, which an estimate of the cache needs
  /** Confirmed active reasoning effort (`thought_level`) from the agent's session config. */
  effort?: string
  /** 本会话显式选用的第三方模型服务商；缺省表示不注入服务商覆盖。 */
  provider?: SessionProviderView
  /** Options picked while the agent was not open, which it has not taken yet. */
  keptChoices?: string[]
  /** 仅当用户显式从第三方服务商切回官方订阅时置为 true，此时允许隔离终端第三方配置。 */
  explicitOfficial?: true
  /**
   * Codex model pinned on the thread when compaction failed or was cancelled. Switching to a
   * different model renews the Codex thread with carried history so pre-turn compaction runs on
   * the new model instead of retrying the failing previous model.
   */
  codexStuckCompactionModel?: string
  /** Last known config option values (mode, model, effort, etc.), kept across wakes without a stored thread. */
  config?: Record<string, string | boolean>
  pinnedAt?: number // when the user pinned it, which orders pinned sessions
  pinScope?: SessionPinScope // 'project' keeps it at top of its project; omitted means global Pinned group
  archivedAt?: number // when the user archived it; off the sidebar while set
  autoArchived?: SessionAutoArchived
  /** When it was last restored or imported, from which its time without activity counts anew. */
  unarchivedAt?: number
  /** Who holds an unsent draft for it: paired devices by id, `local` for this computer's windows. */
  draftedOn?: string[]
  /** Archived alone: the sub-sessions it left in the list, which restoring it puts back under it. */
  leftSubSessions?: string[]
  startedBy?: string // the session whose agent started it through start_session, or `plugin:<id>`
  /** 跨主机派生来源标识；存在时表示该会话是远端主机派生的叶子节点，禁止再跨机套娃。 */
  remoteStartedBy?: RemoteStarterRef
  configDir?: string // the configuration folder picked for its agent when it was created
  pullRequests?: string[] // the pull requests it opened, oldest first, by their github.com URL
  dismissedReferences?: string[] // GitHub PR/issue/stack URLs the user detached from this session
  /** The agents that had the session before its current one took over, oldest first. */
  earlier?: EarlierAgent[]
  /** A takeover whose first turn has not gone to its agent yet. */
  carry?: PendingCarry
  /** The worktree it works in; absent when it works in its project's folder. */
  worktree?: WorktreeRecord
  /** A worktree its agent made for a subagent, which Kettu shows and never removes. */
  agentWorktree?: { path: string; branch: string | null }
  /** Its project was given another folder, and its agent has not taken the session up there yet. */
  folderMoved?: true
  /**
   * The agent's own session that got Kettu's guide and memory ahead of a prompt, for an agent that
   * takes them no other way; cleared when that session's context is compacted, so the next prompt
   * carries them.
   */
  memorySentTo?: string
  /**
   * The agent's own session whose creation carried Kettu's guide and memory in its system prompt,
   * which that session keeps: nothing of theirs goes ahead of its prompts.
   */
  systemPromptSentTo?: string
  /**
   * Compact pointer to an externalized, content-addressed static prompt prefix payload keyed by
   * `acpSessionId`, keeping prompt caches intact across idle releases and restarts without
   * bloating `sessions.json`.
   */
  promptPrefixRef?: PromptPrefixRef
  /**
   * Legacy inline prompt prefix snapshot kept only for backward-compatible migration when loading
   * older `sessions.json` files; migrated to `promptPrefixRef` or dropped on startup.
   */
  promptPrefixSnapshot?: PromptPrefixSnapshot
  /**
   * The next-message suggestion route pinned when this session received its prompt instructions
   * (Antigravity / Codex), so resumed sessions stay aligned with what the agent was told at start.
   */
  suggestRoute?: 'marker' | 'tool' | 'fork' | 'off'
  replyCardsState?: { acpSessionId: string; state: 'never' | 'on' | 'auto' | 'ask' | 'off' }
  /**
   * How its agent's own session last ran outside Kettu, as in a terminal: its first attach here
   * takes the same values, so the prompt cache that run left still matches; cleared once taken.
   */
  outside?: OutsideValues
  /**
   * The last message of its agent's own session that a program outside Kettu wrote and its thread
   * already holds, so a thread is rebuilt only when that program wrote more.
   */
  outsideTail?: string
  /**
   * Its agent's own session recorded its instructions outside Kettu, which it then keeps: Kettu's
   * guide and memory go ahead of its prompts instead.
   */
  instructionsAhead?: true
  /** How its last turn ended; cleared when a turn starts. */
  lastTurn?: LastTurn
  /** Home agent and options before an automatic relay; cleared on manual switch or return home. */
  home?: SessionHome
  /** True when the user explicitly clicked "continue at the reset" on a stopped session. */
  manualContinue?: true
  /** 用户主动点击「不自动继续」取消自动续跑的限额窗口签名；仅在用户主动发起新回合/重试或限额窗口变更时清除。 */
  cancelledLimit?: CancelledLimitWindow
  heldMcpNotices?: Record<string, string>
  /** An edit from a message set the turns from it aside; its agent's session is cut at the next send. */
  rewound?: RewoundRecord
  /** The latest takeover's carry and the prompt it went with, for an edit from that prompt. */
  carried?: { entryId: string; carry: PendingCarry }
  /**
   * The skills and MCP servers commands of Kettu's named that its agent is not handed anyway, by
   * the names the Marketplace keeps them under: every attach of the session gets them.
   */
  commandTools?: { skills: string[]; mcp: string[] }
  /**
   * The role the session started as: its instructions go to every agent that runs it, the way
   * Kettu's guide does, so they are kept whole, whatever becomes of the role's file.
   */
  role?: SessionRole
  /** The prompt Kettu's guide and memory last went ahead of, by its entry id. */
  memorySentAt?: string
  /** Its agent said the conversation cannot be cut, as for an older Codex thread. */
  noRewind?: true
  /** Its agent cannot fork this conversation to rewind past its first prompt (e.g. agy subagents). */
  noForkRewind?: true
  /** Native branch leaf id selected inside the session (Pi), kept across reopen/reconnect. */
  branchLeafId?: string | null
  /** Brought into Kettu via `sessions.import`, so its history comes from the agent on first open. */
  imported?: true
  /** Its time is its source's: no load counted as activity, or that was put right. */
  importTimeKept?: true
  /** Its source was asked for a title already: no later start reads it for one again. */
  importTitleChecked?: true
  /** Explicit marker persisted on imported external worktree sessions; never auto-cleaned. */
  externalWorktree?: true
  /** Session Import 2.0 metadata (tier, original tool history flag, source harness/id). */
  importInfo?: SessionImportInfo
  /** Active or paused native harness goal (e.g. Kimi Code); absent when none. */
  goal?: SessionGoal
  /** Entry ids of non-blocking decision cards still waiting for an answer while not live. */
  waitingDecisions?: string[]
  /** True once the session has recorded at least one conversation message or dispatch card. */
  hasMessages?: true
  /** Set when an actively running turn was interrupted by a host restart, update, or crash. */
  interrupted?: SessionInterrupted
  /** True when the interrupted turn was started by a report or had already handed reporting work out. */
  interruptedQuietWhileWaiting?: true
  /** The interrupted turn's message when nothing tells whether the agent got it. */
  unsureMessage?: UserContent[]
  /** Who the last message that may not have got to the agent came from; kept while it goes on. */
  unsureFrom?: FromSession
  /** The last message of a shared app the session took, by the ID its channel gave it. */
  channelMessage?: string
  /** Original effort kept while a provider model refresh temporarily drops that level. */
  providerWantedEffort?: string
}

/** 用户主动取消自动继续时对应的限额窗口签名（窗口标识 + 重置时间）。 */
export interface CancelledLimitWindow {
  window: PlanLimit['window']
  resetsAt: number
}

/** An edit from a message, until the next send cuts the agent's own session or Put back undoes it. */
export interface RewoundRecord {
  /** The edited message, the first of the entries set aside. */
  entryId: string
  turns: number
  /** What the composer held before, which Put back gives back. */
  draft: UserContent[]
  /** The context in tokens before, which Put back restores. */
  used: number | null
  /** Where the agent's own session is cut. */
  point: RewindPoint
  /** The takeover's carry the edited prompt took, which goes again with the next one. */
  carry?: PendingCarry
  /** How the last turn set aside ended, which Put back restores. */
  lastTurn?: LastTurn
}

export const PROMPT_PREFIX_HASH_RE = /^[0-9a-f]{64}$/

/** Content-addressed static prompt prefix payload stored outside `sessions.json`. */
export interface PromptPrefixPayload {
  memory: { text: string } | null
  botContext: string | null
  systemPromptAppend?: string | null
}

/** Compact reference stored in `sessions.json` pointing to a deduplicated prefix payload on disk. */
export interface PromptPrefixRef {
  acpSessionId: string
  hash: string
}

/** Legacy inline prompt prefix snapshot (migrated to `PromptPrefixRef` at load time). */
export interface PromptPrefixSnapshot extends PromptPrefixPayload {
  acpSessionId: string
}

/** The values of the last request a session made outside Kettu, as its agent recorded them. */
export interface OutsideValues {
  /** The model id, with a context suffix such as `[1m]`. */
  model?: string
  effort?: string
  fast?: boolean
  mode?: string
}

/** What a session's new agent is to be given with its first turn, kept until that turn goes. */
export interface PendingCarry {
  /** The takeover entry; the conversation carried is the one before it. */
  entryId: string
  /** The first turn the agent has not seen: 1 for one that never had the session. */
  fromTurn: number
  summarize?: boolean
  /** The values chosen for it, set once its session opens. */
  values?: Record<string, string | boolean>
  /**
   * Keys inside `values` carried over from the prior session (e.g. displayed permission mode on
   * provider handoff) that must not overwrite the agent's remembered defaults when applied.
   */
  skipRemember?: string[]
  /**
   * Lowest-precedence takeover fallbacks (below remembered options and startMode), such as
   * same-harness mode/thought_level carryover or Bot chat level defaults.
   */
  fallbackValues?: Record<string, string | boolean>
  /** Server-authoritative permission ceiling enforced when the takeover opens (from tool switches). */
  maxRank?: ModeRank
}

export interface SessionsFile {
  version: 1
  sessions: SessionRecord[]
  emptySessionsRemovedAt?: number // when the one-time removal of sessions with no message ran
}

/**
 * What each agent last reported about its account and plan, shown until it reports again, and the
 * capabilities its last `initialize` gave with the version that gave them.
 */
export interface AgentsFile {
  version: 1
  /**
   * `apiKey`: Kettu handed the agent's harness an API key, which only it keeps. `signIn`: the
   * sign-in method the agent's last answer showed, for one that names it only that way.
   * `acceptedEmail`: the account the user knows a sign-in shared with the vendor's apps is on.
   * `limitsOwner`: hashes of the account the limits are for.
   */
  agents: Partial<
    Record<
      AgentId,
      {
        account: AgentAccount | null
        limits: PlanLimit[]
        balances?: ProviderBalance[]
        init?: RememberedInit
        apiKey?: true
        signIn?: string
        acceptedEmail?: string
        limitsOwner?: LimitsOwner
      }
    >
  >
}

export interface RememberedInit {
  version: string
  capabilities: Partial<AgentInit['capabilities']>
}

/**
 * What the last update check found for each harness: the newest package adapter (and the CLI it
 * carries) and/or the newest version of the user's own program. Whether that is an update follows
 * from what is installed, so it is not stored. Beside it, which version of Kettu's own install
 * runs, and what moved it.
 */
export interface AgentUpdatesFile {
  version: 1
  /**
   * `attemptedAt`: when a check last ran, found or failed, null before any; `checkedAt`, `latest`
   * and `cli`: the last check that found a package or program version, or null. Files written
   * before `attemptedAt` take `checkedAt` for it.
   */
  agents: Partial<
    Record<
      AgentId,
      {
        checkedAt: number | null
        attemptedAt: number | null
        latest: AgentUpdate | null
        /** The newest version of the user's own CLI (from npm, Homebrew or an official endpoint). */
        cli?: string
        /** The update whose notice the user dismissed, until a newer one is found. */
        skipped?: AgentUpdate
        /** The version of the user's CLI whose notice the user dismissed. */
        skippedCli?: string
        /** The version of Kettu's own install that last started and answered. */
        ran?: string
        /** With automatic updates off, the version the user last moved to. */
        stay?: string
        /** A new version that failed to start in place of the one before it, and why. */
        failed?: { version: string; reason: string }
        /**
         * The last move automatic updates made, when and why; `withdrawn` when it went to an older
         * version than the one it had. Files written before `reason` moved only for the Registry.
         */
        moved?: {
          from: string
          to: string
          at: number
          withdrawn: boolean
          reason?: VersionMoveReason
        }
      }
    >
  >
}

/**
 * Kettu's harness compatibility manifest as last read, in the envelope it came in, so it is
 * verified again before it is used; empty while none was.
 */
export interface HarnessManifestFile {
  version: 1
  /** When it was last read; 0 while none was. */
  readAt: number
  payload: string
  signature: string
}

/** The ACP Registry's listing as last read, cut to what Kettu reads, for a start offline. */
export interface RegistryListingFile {
  version: 1
  /** When it was read; 0 while none was. */
  readAt: number
  agents: unknown[]
}

export interface RoutinesFile {
  version: 1
  routines: Routine[]
}

/** Reads a routine, or null when a field is missing or out of range. */
function routineOf(value: unknown): Routine | null {
  if (!isRecord(value)) return null
  const id = value.id
  const name = value.name
  const prompt = value.prompt
  const agentId = value.agentId
  const keptRunSessions =
    value.keptRunSessions === undefined ? DEFAULT_KEPT_RUN_SESSIONS : value.keptRunSessions
  if (
    typeof id !== 'string' ||
    !ROUTINE_ID.test(id) ||
    typeof name !== 'string' ||
    name.length > ROUTINE_NAME_CHARS ||
    typeof prompt !== 'string' ||
    prompt.length === 0 ||
    prompt.length > PROMPT_CHARS ||
    !isAgentId(agentId) ||
    !(value.projectPath === null || typeof value.projectPath === 'string') ||
    !Array.isArray(value.options) ||
    value.options.length > ROUTINE_OPTION_LIMIT ||
    !isRecord(value.trigger) ||
    value.trigger.kind !== 'schedule' ||
    !isSchedule(value.trigger.schedule) ||
    !isPermissionScope(value.scope) ||
    !isTimeLimit(value.timeLimitMinutes) ||
    !isKeptRunSessions(keptRunSessions) ||
    typeof value.enabled !== 'boolean' ||
    !isTime(value.createdAt) ||
    !isTime(value.updatedAt) ||
    !isTime(value.checkedThrough)
  ) {
    return null
  }
  const options: Routine['options'] = []
  for (const option of value.options) {
    if (
      !isRecord(option) ||
      typeof option.id !== 'string' ||
      option.id.length === 0 ||
      option.id.length > ROUTINE_OPTION_CHARS ||
      !(
        typeof option.value === 'boolean' ||
        (typeof option.value === 'string' && option.value.length <= ROUTINE_OPTION_CHARS)
      )
    ) {
      return null
    }
    options.push({ id: option.id, value: option.value })
  }
  if (
    value.permissionMode !== undefined &&
    value.permissionMode !== null &&
    !isWorkflowPermissionMode(value.permissionMode)
  ) {
    return null
  }
  if (value.allowSubsessions !== undefined && typeof value.allowSubsessions !== 'boolean') {
    return null
  }
  if (value.reportPolicy !== undefined && !isRoutineReportPolicy(value.reportPolicy)) {
    return null
  }
  let readRoots: string[] | undefined
  if (value.readRoots !== undefined) {
    if (
      !Array.isArray(value.readRoots) ||
      value.readRoots.length > ROUTINE_READ_ROOTS_LIMIT ||
      !value.readRoots.every(
        (item): item is string =>
          typeof item === 'string' &&
          item.length > 0 &&
          item.length <= ROUTINE_PATH_CHARS &&
          !item.includes('\0'),
      )
    ) {
      return null
    }
    if (value.readRoots.length > 0) readRoots = [...value.readRoots]
  }
  if (value.inheritBotAgent !== undefined && typeof value.inheritBotAgent !== 'boolean') {
    return null
  }
  // Only a one-time routine that is on owes a run.
  const waiting =
    value.enabled && value.trigger.schedule.kind === 'once' ? routineWaitOf(value.waiting) : null
  return {
    id,
    name,
    prompt,
    agentId: agentId as Routine['agentId'],
    projectPath: value.projectPath as string | null,
    ...(readRoots ? { readRoots } : {}),
    ...(typeof value.botId === 'string' && value.botId.length > 0 ? { botId: value.botId } : {}),
    ...(typeof value.botId === 'string' && value.botId.length > 0 && value.inheritBotAgent === true
      ? { inheritBotAgent: true }
      : {}),
    options,
    trigger: { kind: 'schedule', schedule: value.trigger.schedule },
    scope: value.scope,
    ...(value.permissionMode !== undefined ? { permissionMode: value.permissionMode } : {}),
    ...(value.allowSubsessions !== undefined ? { allowSubsessions: value.allowSubsessions } : {}),
    ...(value.reportPolicy !== undefined && value.reportPolicy !== DEFAULT_ROUTINE_REPORT_POLICY
      ? { reportPolicy: value.reportPolicy }
      : {}),
    timeLimitMinutes: value.timeLimitMinutes,
    keptRunSessions,
    ...(value.keepAllRunSessions === true ? { keepAllRunSessions: true } : {}),
    ...(isKeptRunSessions(value.waitingKeptRunSessions)
      ? { waitingKeptRunSessions: value.waitingKeptRunSessions }
      : {}),
    enabled: value.enabled,
    ...(value.startedOutside === true ? { startedOutside: true as const } : {}),
    ...(isRoutineHold(value.hold) ? { hold: value.hold } : {}),
    ...storedDelivery(value.deliverTo),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    checkedThrough: value.checkedThrough,
    ...(waiting ? { waiting } : {}),
  }
}

/** A routine that does not parse fails the file, which is then moved aside. */
export function parseRoutinesFile(data: Record<string, unknown>): RoutinesFile | string {
  if (!Array.isArray(data.routines)) return 'routines is not a list'
  const routines: Routine[] = []
  for (const [index, item] of data.routines.entries()) {
    const routine = routineOf(item)
    if (!routine) return `routine ${index} is malformed`
    routines.push(routine)
  }
  return { version: 1, routines }
}

/** Messages no session took, kept for a window to take back; `sessionId` is null for New session. */
export interface ReturnedFile {
  version: 1
  messages: { sessionId: string | null; content: UserContent[]; at: number }[]
}

/** Agent processes, and what they left behind, not yet seen gone; the next host stops them. */
export interface AgentProcessesFile {
  version: 1
  /** `seenAt`: when each was last known to run; `pgid`: POSIX process group when noted. */
  processes: { pid: number; startedAt: number; seenAt?: number; pgid?: number }[]
}

/**
 * The user's answers about the MCP servers each folder declares itself, by the folder's path key:
 * by each server's content digest, whether it may start (`all`: every one, later ones too).
 * `earlier` holds answers an older version kept by a digest of the server's names alone, and
 * `named` those kept by server name; the server they stand for takes them over the next time it is
 * seen.
 */
export interface ProjectMcpFile {
  version: 3
  folders: Record<string, ProjectMcpFolder>
}

export interface ProjectMcpFolder {
  all?: true
  servers: Record<string, boolean>
  earlier?: Record<string, boolean>
  named?: { use: string[]; skip: string[] }
}

/**
 * The user's answers about what each folder's own settings make an agent run or change (hooks,
 * plugins, commands, environment), by the folder's path key and then the harness: those settings,
 * by their digest (`use`, or `skip` to refuse them), every one, later ones too (`all`), or, as an
 * older version kept it, every one refused (`skip` without a digest).
 */
export interface ProjectHooksFile {
  version: 2
  folders: Record<string, Record<string, ProjectHooksAnswer>>
}

export type ProjectHooksAnswer =
  { decision: 'use' | 'skip'; digest: string } | { decision: 'all' | 'skip' }

export const PROJECTS_VERSION = 1
export const SESSIONS_VERSION = 1
export const AGENTS_VERSION = 1
export const RETURNED_VERSION = 1
export const PROJECT_MCP_VERSION = 3
export const PROJECT_HOOKS_VERSION = 2
export const AGENT_PROCESSES_VERSION = 1
export const AGENT_UPDATES_VERSION = 1
export const REGISTRY_LISTING_VERSION = 1
export const HARNESS_MANIFEST_VERSION = 1
export const ROUTINES_VERSION = 1
// No older formats exist yet; each future version adds its step here, with a test.
export const ROUTINES_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const PROJECTS_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const SESSIONS_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const AGENTS_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const RETURNED_MIGRATIONS: Readonly<Record<number, Migration>> = {}
// Answers were kept by server name, which a repository could keep while changing the command.
export const PROJECT_MCP_MIGRATIONS: Readonly<Record<number, Migration>> = {
  1: (data) => {
    const folders: Record<string, unknown> = {}
    for (const [folder, value] of Object.entries(isRecord(data.folders) ? data.folders : {})) {
      if (!isRecord(value)) continue
      const names = (list: unknown) => (Array.isArray(list) ? list.filter(isString) : [])
      const use = names(value.use)
      const skip = names(value.skip)
      folders[folder] = {
        ...(value.all === true ? { all: true } : {}),
        servers: {},
        ...(use.length > 0 || skip.length > 0 ? { named: { use, skip } } : {}),
      }
    }
    return { folders }
  },
  // Digests left out the values of a server's variables and headers, which can change what runs.
  2: (data) => {
    const folders: Record<string, unknown> = {}
    for (const [folder, value] of Object.entries(isRecord(data.folders) ? data.folders : {})) {
      if (!isRecord(value)) continue
      const { servers, ...rest } = value
      folders[folder] = {
        ...rest,
        servers: {},
        ...(isRecord(servers) && Object.keys(servers).length > 0 ? { earlier: servers } : {}),
      }
    }
    return { folders }
  },
}
// Answers were Claude Code's alone; every harness now keeps its own under the folder.
export const PROJECT_HOOKS_MIGRATIONS: Readonly<Record<number, Migration>> = {
  1: (data) => {
    const folders: Record<string, unknown> = {}
    for (const [folder, value] of Object.entries(isRecord(data.folders) ? data.folders : {})) {
      folders[folder] = { 'claude-code': value }
    }
    return { folders }
  },
}
export const AGENT_PROCESSES_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const AGENT_UPDATES_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const REGISTRY_LISTING_MIGRATIONS: Readonly<Record<number, Migration>> = {}
export const HARNESS_MANIFEST_MIGRATIONS: Readonly<Record<number, Migration>> = {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isString = (value: unknown): value is string => typeof value === 'string'
const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
const isNullable =
  <V>(guard: (value: unknown) => value is V) =>
  (value: unknown): value is V | null =>
    value === null || guard(value)

function projectPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((entry): entry is string => isString(entry) && entry !== ''))]
}

export function parseProjectsFile(data: Record<string, unknown>): ProjectsFile | string {
  if (!Array.isArray(data.projects)) return 'projects is not a list'
  const projectGroups = parseProjectGroups(data.projectGroups)
  const validGroupIds = new Set(projectGroups.map((group) => group.id))
  const projects: ProjectRecord[] = []
  for (const [index, item] of data.projects.entries()) {
    if (
      !isRecord(item) ||
      !isString(item.path) ||
      !isString(item.name) ||
      !isTime(item.addedAt) ||
      !isTime(item.lastOpenedAt)
    ) {
      return `project ${index} is malformed`
    }
    const folders = projectPaths(item.folders).filter((folder) => folder !== item.path)
    const ignoreRepositories = projectPaths(item.ignoreRepositories)
    const rememberedRepositories = projectPaths(item.rememberedRepositories)
    const icon = parseProjectIcon(item.icon)
    const scripts = parseProjectScripts(item.scripts)
    const sessionOrder = parseSessionOrder(item.sessionOrder)
    const groupId = sanitizeProjectGroupId(item.groupId, validGroupIds)
    projects.push({
      path: item.path,
      ...(isString(item.drivePath) ? { drivePath: item.drivePath } : {}),
      name: item.name,
      ...(item.customName === true ? { customName: true as const } : {}),
      ...(icon ? { icon } : {}),
      ...(scripts.length > 0 ? { scripts } : {}),
      ...(folders.length > 0 ? { folders } : {}),
      ...(ignoreRepositories.length > 0 ? { ignoreRepositories } : {}),
      ...(rememberedRepositories.length > 0 ? { rememberedRepositories } : {}),
      addedAt: item.addedAt,
      lastOpenedAt: item.lastOpenedAt,
      ...(isTime(item.pinnedAt) ? { pinnedAt: item.pinnedAt } : {}),
      ...(isTime(item.pinnedAt) && item.pinScope === 'sidebar'
        ? { pinScope: 'sidebar' as const }
        : {}),
      ...(isTime(item.archivedAt) ? { archivedAt: item.archivedAt } : {}),
      ...(Number.isSafeInteger(item.order) && (item.order as number) >= 0
        ? { order: item.order as number }
        : {}),
      ...(groupId ? { groupId } : {}),
      ...(isSessionSortMode(item.sessionSort) && item.sessionSort !== 'activity'
        ? { sessionSort: item.sessionSort }
        : {}),
      ...(sessionOrder.length > 0 ? { sessionOrder } : {}),
      ...projectWorktreeOf(item.worktree),
    })
  }
  const noProjectSessionOrder = parseSessionOrder(data.noProjectSessionOrder)
  const pinnedSessionOrder = parseSessionOrder(data.pinnedSessionOrder)
  const pinnedProjectOrder = parsePinnedProjectOrder(data.pinnedProjectOrder)
  const pinnedBotOrder = parsePinnedBotOrder(data.pinnedBotOrder)
  const followedMoves = Array.isArray(data.followedMoves) ? data.followedMoves.filter(isString) : []
  return {
    version: 1,
    projects,
    ...(projectGroups.length > 0 ? { projectGroups } : {}),
    ...(isTime(data.noProjectPinnedAt) ? { noProjectPinnedAt: data.noProjectPinnedAt } : {}),
    ...(isTime(data.noProjectPinnedAt) && data.noProjectPinScope === 'sidebar'
      ? { noProjectPinScope: 'sidebar' as const }
      : {}),
    ...(isSessionSortMode(data.noProjectSessionSort) && data.noProjectSessionSort !== 'activity'
      ? { noProjectSessionSort: data.noProjectSessionSort }
      : {}),
    ...(noProjectSessionOrder.length > 0 ? { noProjectSessionOrder } : {}),
    ...(isPinnedSessionSortMode(data.pinnedSessionSort) && data.pinnedSessionSort !== 'pin'
      ? { pinnedSessionSort: data.pinnedSessionSort }
      : {}),
    ...(pinnedSessionOrder.length > 0 ? { pinnedSessionOrder } : {}),
    ...(isPinnedProjectSortMode(data.pinnedProjectSort) && data.pinnedProjectSort !== 'custom'
      ? { pinnedProjectSort: data.pinnedProjectSort }
      : {}),
    ...(pinnedProjectOrder.length > 0 ? { pinnedProjectOrder } : {}),
    ...(pinnedBotOrder.length > 0 ? { pinnedBotOrder } : {}),
    ...(followedMoves.length > 0 ? { followedMoves } : {}),
    ...(data.botWorkspacesSorted === true ? { botWorkspacesSorted: true } : {}),
  }
}

function parsePinnedBotOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of value) {
    if (
      !isString(entry) ||
      entry === '' ||
      entry.length > 256 ||
      entry.includes('\0') ||
      seen.has(entry)
    ) {
      continue
    }
    seen.add(entry)
    out.push(entry)
    if (out.length >= MAX_PINNED_BOT_ORDER) break
  }
  return out
}

function parsePinnedProjectOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of value) {
    if (
      !isString(entry) ||
      entry === '' ||
      entry.length > MAX_WORKTREE_REPO_PATH_CHARS ||
      entry.includes('\0') ||
      seen.has(entry)
    ) {
      continue
    }
    seen.add(entry)
    out.push(entry)
    if (out.length >= MAX_PINNED_PROJECT_ORDER) break
  }
  return out
}

function parseSessionOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of value) {
    if (!isString(entry) || entry === '' || seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
    if (out.length >= MAX_SESSION_ORDER) break
  }
  return out
}

// A queue that does not parse is dropped rather than failing the whole index.
export function queuedItemsOf(value: unknown): QueuedPrompt[] {
  if (!Array.isArray(value)) return []
  return value
    .filter(
      (item): item is QueuedPrompt =>
        isRecord(item) && isString(item.id) && isTime(item.at) && isMessageContent(item.content),
    )
    .flatMap(withFrom)
}

export function isMessageContent(value: unknown): value is UserContent[] {
  return (
    Array.isArray(value) &&
    value.every(
      (c) =>
        isRecord(c) &&
        ((c.type === 'text' && isString(c.text)) || (c.type === 'ref' && isRecord(c.ref))),
    )
  )
}

function unsureFromOf(value: unknown): { unsureFrom?: FromSession } {
  const unsureFrom = parseFromSession(value)
  return unsureFrom ? { unsureFrom } : {}
}

function queueOf(value: unknown): { queue?: QueuedPrompt[] } {
  const queue = queuedItemsOf(value)
  return queue.length > 0 ? { queue } : {}
}

function pendingInterSessionOf(value: unknown): { pendingInterSession?: QueuedPrompt[] } {
  const pendingInterSession = queuedItemsOf(value)
  return pendingInterSession.length > 0 ? { pendingInterSession } : {}
}

/**
 * A queued prompt another session's agent sent keeps whose it is, for its label, and one built
 * from comments keeps their summary, for its row.
 */
function withFrom(item: QueuedPrompt): QueuedPrompt[] {
  const { from, comments, commentBatch, channel, interSessionKind, ...kept } =
    item as QueuedPrompt & {
      from?: unknown
      comments?: unknown
      commentBatch?: unknown
      channel?: unknown
      interSessionKind?: unknown
    }
  const withComments = isQueuedComments(comments) ? { ...kept, comments } : kept
  const parsedBatch = parseCommentBatchMessage(commentBatch)
  const withBatch = parsedBatch ? { ...withComments, commentBatch: parsedBatch } : withComments
  const parsedChannel = parseFromChannel(channel)
  // One kept by an older version may still hold what a command of the owner's expanded to.
  const withChannel = parsedChannel
    ? { ...withBatch, content: withoutCommands(kept.content), channel: parsedChannel }
    : withBatch
  const rest: QueuedPrompt =
    interSessionKind === 'notification' || interSessionKind === 'directive'
      ? { ...withChannel, interSessionKind: interSessionKind as InterSessionKind }
      : withChannel
  const parsedFrom = parseFromSession(from)
  // A Bot's message that lost its level would run without it; it is dropped instead.
  if (!parsedFrom && isRecord(from) && from.bot !== undefined) return []
  return [parsedFrom ? { ...rest, from: parsedFrom } : rest]
}

/** The mode option a Bot's turn set (`applied`) and the user's value it replaced. */
export interface BotTurnRestore {
  optionId: string
  value: string
  applied: string
}

function botTurnRestoreOf(value: unknown): { botTurnRestore?: BotTurnRestore } {
  if (!isRecord(value)) return {}
  const { optionId, value: restored, applied } = value
  if (!isString(optionId) || !isString(restored) || !isString(applied)) return {}
  return { botTurnRestore: { optionId, value: restored, applied } }
}

function roleOf(value: unknown): { role?: SessionRole } {
  if (!isRecord(value)) return {}
  const { name, title, instructions } = value
  if (!isString(name) || !isString(title) || !isString(instructions)) return {}
  return name !== '' && instructions.trim() !== '' ? { role: { name, title, instructions } } : {}
}

function heldMcpNoticesOf(value: unknown): Pick<SessionRecord, 'heldMcpNotices'> {
  if (!isRecord(value) || Array.isArray(value)) return {}
  const valid = Object.entries(value).filter(
    (pair): pair is [string, string] =>
      pair[0] !== '' && isString(pair[1]) && /^[a-f0-9]{64}$/.test(pair[1]),
  )
  return valid.length ? { heldMcpNotices: Object.fromEntries(valid) } : {}
}

function commandToolsOf(value: unknown): { commandTools?: SessionRecord['commandTools'] } {
  if (!isRecord(value)) return {}
  const names = (list: unknown): string[] =>
    Array.isArray(list) ? list.filter((name): name is string => isString(name) && name !== '') : []
  const skills = names(value.skills)
  const mcp = names(value.mcp)
  return skills.length + mcp.length > 0 ? { commandTools: { skills, mcp } } : {}
}

function cacheOf(value: unknown): { cache?: PromptCache } {
  if (!isRecord(value) || !isTime(value.lastRequestAt) || !isNullable(isTime)(value.ttl)) return {}
  return { cache: { lastRequestAt: value.lastRequestAt, ttl: value.ttl } }
}

function lastTurnOf(value: unknown): { lastTurn?: LastTurn } {
  if (!isRecord(value) || !LAST_TURN_REASONS.has(value.reason) || !isTime(value.endedAt)) return {}
  const limit = value.limit
  const isFailure = value.reason === 'failed' || value.reason === 'limit'
  const failureReason =
    isFailure && isSessionFailureReason(value.failureReason) ? value.failureReason : undefined
  const retryAt =
    failureReason !== undefined ? sanitizeRetryAt(value.retryAt, value.endedAt) : undefined
  const continuesAt = isNullable(isTime)(value.continuesAt) ? value.continuesAt : undefined
  const continuesBy = isAgentId(value.continuesBy) ? value.continuesBy : undefined
  const continuePaused =
    value.reason === 'limit' && typeof continuesAt !== 'number'
      ? sanitizeContinuePaused(value.continuePaused)
      : undefined
  return {
    lastTurn: {
      reason: value.reason as LastTurn['reason'],
      ...(value.reason === 'cancelled' && value.cancelledByUser === true
        ? { cancelledByUser: true as const }
        : {}),
      endedAt: value.endedAt,
      ...(typeof value.workedMs === 'number' &&
      Number.isFinite(value.workedMs) &&
      value.workedMs >= 0
        ? { workedMs: value.workedMs }
        : {}),
      ...(typeof value.changedFiles === 'number' &&
      Number.isInteger(value.changedFiles) &&
      value.changedFiles > 0
        ? { changedFiles: value.changedFiles }
        : {}),
      ...(isString(value.summary) ? { summary: repairCutText(value.summary) } : {}),
      ...(typeof value.exitCode === 'number' && Number.isInteger(value.exitCode)
        ? { exitCode: value.exitCode }
        : {}),
      ...(isString(value.error) ? { error: value.error } : {}),
      ...(failureReason !== undefined ? { failureReason } : {}),
      ...(retryAt !== undefined ? { retryAt } : {}),
      ...(continuesAt !== undefined ? { continuesAt } : {}),
      ...(continuesBy !== undefined ? { continuesBy } : {}),
      ...(continuePaused !== undefined ? { continuePaused } : {}),
      ...(isRecord(limit) &&
      isString(limit.window) &&
      isString(limit.label) &&
      isString(limit.account) &&
      isNullable(isTime)(limit.resetsAt)
        ? {
            limit: {
              window: limit.window,
              label: limit.label,
              account: limit.account,
              resetsAt: limit.resetsAt,
            },
          }
        : {}),
    },
  }
}

function cancelledLimitOf(value: unknown): { cancelledLimit?: CancelledLimitWindow } {
  if (
    !isRecord(value) ||
    !isString(value.window) ||
    value.window === '' ||
    !isTime(value.resetsAt)
  ) {
    return {}
  }
  return { cancelledLimit: { window: value.window, resetsAt: value.resetsAt } }
}

function taskRefOf(value: unknown): { task?: SessionTaskRef } {
  if (
    !isRecord(value) ||
    !isString(value.taskId) ||
    !isString(value.stepId) ||
    !isString(value.roundId)
  ) {
    return {}
  }
  const ref: SessionTaskRef = {
    taskId: value.taskId,
    stepId: value.stepId,
    roundId: value.roundId,
    ...(typeof value.stepIndex === 'number' &&
    Number.isSafeInteger(value.stepIndex) &&
    value.stepIndex >= 1
      ? { stepIndex: value.stepIndex }
      : {}),
    ...(isString(value.stepName) && value.stepName.trim() ? { stepName: value.stepName } : {}),
    ...(isString(value.stepPrefix) && value.stepPrefix.trim()
      ? { stepPrefix: value.stepPrefix }
      : {}),
    ...(typeof value.round === 'number' && Number.isSafeInteger(value.round) && value.round >= 1
      ? { round: value.round }
      : {}),
    ...(isString(value.workflowShortName) && value.workflowShortName.trim()
      ? { workflowShortName: value.workflowShortName }
      : {}),
    ...(isString(value.taskTitle) && value.taskTitle.trim() ? { taskTitle: value.taskTitle } : {}),
    ...(isStepMode(value.stepMode) ? { stepMode: value.stepMode } : {}),
    ...(value.generatedTitle === null || isString(value.generatedTitle)
      ? { generatedTitle: value.generatedTitle }
      : {}),
    ...(typeof value.titleLocked === 'boolean' ? { titleLocked: value.titleLocked } : {}),
    ...(value.outside === true ? { outside: true as const } : {}),
  }
  return { task: ref }
}

function routineRefOf(value: unknown): { routine?: RoutineRef } {
  if (!isRecord(value)) return {}
  const { routineId, runId, trigger, scheduledFor, outside } = value
  if (!isString(routineId) || !isString(runId) || !isRunTrigger(trigger)) return {}
  if (!isNullable(isTime)(scheduledFor)) return {}
  const level = isBotGrantLevel(outside) ? { outside } : {}
  return { routine: { routineId, runId, trigger, scheduledFor, ...level } }
}

function botWorkPermissionOf(value: unknown): { botWorkPermission?: BotWorkPermissionRecord } {
  if (!isRecord(value) || !isBotGrantLevel(value.level)) return {}
  const requestedMode =
    isString(value.requestedMode) && value.requestedMode.trim() !== ''
      ? value.requestedMode.trim()
      : undefined
  return {
    botWorkPermission: {
      level: value.level,
      ...(requestedMode ? { requestedMode } : {}),
    },
  }
}

function botRefOf(value: unknown): { bot?: BotSessionRef } {
  if (
    !isRecord(value) ||
    !isString(value.botId) ||
    (value.role !== 'main' && value.role !== 'work')
  ) {
    return {}
  }
  return {
    bot: {
      botId: value.botId,
      role: value.role,
      ...(isString(value.requestId) ? { requestId: value.requestId } : {}),
      ...(value.homeHostId === null || isString(value.homeHostId)
        ? { homeHostId: value.homeHostId }
        : {}),
      ...(isString(value.botName) ? { botName: value.botName } : {}),
      ...(isString(value.botHandle) ? { botHandle: value.botHandle } : {}),
      ...(isBotRequestSourceKind(value.sourceKind) ? { sourceKind: value.sourceKind } : {}),
      ...(isBotWorkVisibility(value.visibility) ? { visibility: value.visibility } : {}),
    },
  }
}

function configValuesOf(value: unknown): { config?: Record<string, string | boolean> } {
  if (!isRecord(value)) return {}
  const config = Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string | boolean] =>
        entry[0] !== '' && (typeof entry[1] === 'string' || typeof entry[1] === 'boolean'),
    ),
  )
  return Object.keys(config).length > 0 ? { config } : {}
}

export function isPromptPrefixHash(value: unknown): value is string {
  return isString(value) && PROMPT_PREFIX_HASH_RE.test(value)
}

export function parsePromptPrefixPayload(value: unknown): PromptPrefixPayload | null {
  if (!isRecord(value)) return null
  let memory: { text: string } | null
  if (value.memory === null) {
    memory = null
  } else if (isRecord(value.memory) && isString(value.memory.text)) {
    memory = { text: value.memory.text }
  } else {
    return null
  }
  let botContext: string | null
  if (value.botContext === null || isString(value.botContext)) {
    botContext = value.botContext
  } else {
    return null
  }
  const hasAppend = 'systemPromptAppend' in value && value.systemPromptAppend !== undefined
  if (hasAppend && value.systemPromptAppend !== null && !isString(value.systemPromptAppend)) {
    return null
  }
  return {
    memory,
    botContext,
    ...(hasAppend ? { systemPromptAppend: value.systemPromptAppend as string | null } : {}),
  }
}

function promptPrefixRefOf(value: unknown): {
  promptPrefixRef?: PromptPrefixRef
} {
  if (!isRecord(value) || !isString(value.acpSessionId) || value.acpSessionId === '') return {}
  if (!isPromptPrefixHash(value.hash)) return {}
  return {
    promptPrefixRef: {
      acpSessionId: value.acpSessionId,
      hash: value.hash,
    },
  }
}

function replyCardsStateOf(v: unknown): Pick<SessionRecord, 'replyCardsState'> {
  if (!isRecord(v) || !isString(v.acpSessionId) || !v.acpSessionId) return {}
  const s = v.state
  return s === 'never' || s === 'on' || s === 'auto' || s === 'ask' || s === 'off'
    ? { replyCardsState: { acpSessionId: v.acpSessionId, state: s } }
    : {}
}

function promptPrefixSnapshotOf(value: unknown): {
  promptPrefixSnapshot?: PromptPrefixSnapshot
} {
  if (!isRecord(value) || !isString(value.acpSessionId) || value.acpSessionId === '') return {}
  const payload = parsePromptPrefixPayload(value)
  if (!payload) return {}
  return {
    promptPrefixSnapshot: {
      acpSessionId: value.acpSessionId,
      ...payload,
    },
  }
}

function outsideOf(value: unknown): { outside?: OutsideValues } {
  if (!isRecord(value)) return {}
  const text = (field: unknown): field is string => isString(field) && field !== ''
  const outside: OutsideValues = {
    ...(text(value.model) ? { model: value.model } : {}),
    ...(text(value.effort) ? { effort: value.effort } : {}),
    ...(typeof value.fast === 'boolean' ? { fast: value.fast } : {}),
    ...(text(value.mode) ? { mode: value.mode } : {}),
  }
  return Object.keys(outside).length > 0 ? { outside } : {}
}

const isContentList = (value: unknown): value is UserContent[] =>
  Array.isArray(value) && value.every(isUserContent)

function forkPointOf(value: unknown): ForkPoint | null | undefined {
  if (value === null) return null
  if (
    !isRecord(value) ||
    !isString(value.messageId) ||
    value.messageId === '' ||
    !isString(value.text) ||
    typeof value.occurrence !== 'number' ||
    !Number.isInteger(value.occurrence) ||
    value.occurrence < 1
  ) {
    return undefined
  }
  return {
    messageId: value.messageId,
    text: value.text,
    occurrence: value.occurrence,
  }
}

function rewoundOf(value: unknown): { rewound?: RewoundRecord } {
  if (
    !isRecord(value) ||
    !isString(value.entryId) ||
    value.entryId === '' ||
    typeof value.turns !== 'number' ||
    !Number.isInteger(value.turns) ||
    value.turns < 1 ||
    !isContentList(value.draft) ||
    !(value.used === null || typeof value.used === 'number') ||
    !isRecord(value.point) ||
    !(value.point.ref === null || isString(value.point.ref)) ||
    !isString(value.point.text) ||
    typeof value.point.occurrence !== 'number' ||
    !Number.isInteger(value.point.occurrence) ||
    value.point.occurrence < 1
  ) {
    return {}
  }
  const previousForkPoint = forkPointOf(value.point.previousForkPoint)
  const { carry } = carryOf(value.carry)
  return {
    rewound: {
      entryId: value.entryId,
      turns: value.turns,
      draft: value.draft,
      used: value.used,
      point: {
        ref: value.point.ref,
        text: value.point.text,
        occurrence: value.point.occurrence,
        ...(typeof value.point.isFirst === 'boolean' ? { isFirst: value.point.isFirst } : {}),
        ...(previousForkPoint !== undefined ? { previousForkPoint } : {}),
      },
      ...(carry ? { carry } : {}),
      ...lastTurnOf(value.lastTurn),
    },
  }
}

function carriedOf(value: unknown): { carried?: SessionRecord['carried'] } {
  if (!isRecord(value) || !isString(value.entryId) || value.entryId === '') return {}
  const { carry } = carryOf(value.carry)
  return carry ? { carried: { entryId: value.entryId, carry } } : {}
}

function carryOf(value: unknown): { carry?: PendingCarry } {
  if (
    !isRecord(value) ||
    !isString(value.entryId) ||
    value.entryId === '' ||
    typeof value.fromTurn !== 'number' ||
    !Number.isInteger(value.fromTurn) ||
    value.fromTurn < 1
  ) {
    return {}
  }
  const values = isRecord(value.values)
    ? Object.fromEntries(
        Object.entries(value.values).filter(
          (entry): entry is [string, string | boolean] =>
            typeof entry[1] === 'string' || typeof entry[1] === 'boolean',
        ),
      )
    : null
  const fallbackValues = isRecord(value.fallbackValues)
    ? Object.fromEntries(
        Object.entries(value.fallbackValues).filter(
          (entry): entry is [string, string | boolean] =>
            typeof entry[1] === 'string' || typeof entry[1] === 'boolean',
        ),
      )
    : null
  const skipRemember = Array.isArray(value.skipRemember)
    ? value.skipRemember.filter((item): item is string => isString(item) && item !== '')
    : null
  const maxRank =
    value.maxRank === 1 || value.maxRank === 2 || value.maxRank === 3 || value.maxRank === 4
      ? (value.maxRank as ModeRank)
      : undefined
  return {
    carry: {
      entryId: value.entryId,
      fromTurn: value.fromTurn,
      ...(value.summarize === true ? { summarize: true } : {}),
      ...(values && Object.keys(values).length > 0 ? { values } : {}),
      ...(skipRemember && skipRemember.length > 0 ? { skipRemember } : {}),
      ...(fallbackValues && Object.keys(fallbackValues).length > 0 ? { fallbackValues } : {}),
      ...(maxRank !== undefined ? { maxRank } : {}),
    },
  }
}

export const MAX_WORKTREE_COPY_PATHS = 100
export const MAX_WORKTREE_REPOSITORIES = 128
const MAX_BRANCH_TEMPLATE = 200
const MAX_SETUP_COMMAND = 8192
const MAX_WORKTREE_REPO_PATH_CHARS = 32_767
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** A project's worktree settings, key by key; one that does not read is dropped alone. */
function projectWorktreeOf(value: unknown): { worktree?: Partial<ProjectWorktreeSettings> } {
  if (!isRecord(value)) return {}
  const worktree: Partial<ProjectWorktreeSettings> = {}
  const { branchTemplate, copy, setup, waitForSetup, repositories, defaultWorkspace } = value
  if (isString(branchTemplate) && branchTemplate.length <= MAX_BRANCH_TEMPLATE) {
    worktree.branchTemplate = branchTemplate
  }
  if (Array.isArray(copy)) {
    worktree.copy = copy
      .filter((item): item is string => isString(item) && item !== '' && item.length <= 1024)
      .slice(0, MAX_WORKTREE_COPY_PATHS)
  }
  if (setup === null || (isString(setup) && setup.length <= MAX_SETUP_COMMAND)) {
    worktree.setup = setup
  }
  if (typeof waitForSetup === 'boolean') worktree.waitForSetup = waitForSetup
  if (repositories === 'all') {
    worktree.repositories = 'all'
  } else if (Array.isArray(repositories)) {
    worktree.repositories = [
      ...new Set(
        repositories.filter(
          (item): item is string =>
            isString(item) && item !== '' && item.length <= MAX_WORKTREE_REPO_PATH_CHARS,
        ),
      ),
    ].slice(0, MAX_WORKTREE_REPOSITORIES)
  }
  if (defaultWorkspace === 'local' || defaultWorkspace === 'worktree') {
    worktree.defaultWorkspace = defaultWorkspace
  }
  if (value.botsOnCurrentBranch === true) worktree.botsOnCurrentBranch = true
  if (isSetupMinutes(value.setupMinutes)) worktree.setupMinutes = value.setupMinutes
  return Object.keys(worktree).length > 0 ? { worktree } : {}
}

// A worktree that does not read must never let the session fall back to its project's folder.
const UNREADABLE_WORKTREE: WorktreeRecord = {
  path: '',
  branch: '',
  base: '',
  baseOid: '',
  removed: 'branch',
}

function worktreeRepositoriesOf(value: unknown): WorktreeRepositoryRecord[] | null {
  if (!Array.isArray(value)) return null
  const out: WorktreeRepositoryRecord[] = []
  for (const item of value) {
    if (
      !isRecord(item) ||
      !isString(item.repo) ||
      item.repo === '' ||
      !isString(item.path) ||
      item.path === '' ||
      !isString(item.base) ||
      !isString(item.baseOid) ||
      !OBJECT_ID.test(item.baseOid)
    ) {
      return null
    }
    out.push({ repo: item.repo, path: item.path, base: item.base, baseOid: item.baseOid })
  }
  return out
}

function worktreeOf(value: unknown): { worktree?: WorktreeRecord } {
  if (value === undefined) return {}
  const isExternal = isRecord(value) && value.externalWorktree === true
  if (
    !isRecord(value) ||
    !isString(value.path) ||
    value.path === '' ||
    !isString(value.branch) ||
    value.branch === '' ||
    !isString(value.base) ||
    !isString(value.baseOid) ||
    (!isExternal && !OBJECT_ID.test(value.baseOid)) ||
    (isExternal && value.baseOid !== '' && !OBJECT_ID.test(value.baseOid)) ||
    (value.cwd !== undefined && (!isString(value.cwd) || value.cwd === '')) ||
    (value.removed !== undefined && value.removed !== 'worktree' && value.removed !== 'branch')
  ) {
    return { worktree: { ...UNREADABLE_WORKTREE } }
  }
  let repositories: WorktreeRepositoryRecord[] | undefined
  if (value.repositories !== undefined) {
    const parsed = worktreeRepositoriesOf(value.repositories)
    if (parsed === null || (parsed.length === 0 && value.removed === undefined)) {
      return { worktree: { ...UNREADABLE_WORKTREE } }
    }
    if (parsed.length > 0) repositories = parsed
  }
  return {
    worktree: {
      path: value.path,
      ...(isString(value.cwd) && value.cwd !== '' ? { cwd: value.cwd } : {}),
      branch: value.branch,
      base: value.base,
      baseOid: value.baseOid,
      ...(repositories ? { repositories } : {}),
      ...agentCopiesOf(value.agentCopies),
      ...(value.removed === undefined ? {} : { removed: value.removed }),
      ...(value.pending === true ? { pending: true as const } : {}),
      ...(isExternal ? { externalWorktree: true as const } : {}),
    },
  }
}

function importInfoOf(value: unknown): { importInfo?: SessionImportInfo } {
  if (!isRecord(value) || !isSessionImportTier(value.tier)) return {}
  return {
    importInfo: {
      tier: value.tier,
      ...(isHarnessId(value.sourceHarness) ? { sourceHarness: value.sourceHarness } : {}),
      ...(isString(value.sourceSessionId) && value.sourceSessionId !== ''
        ? { sourceSessionId: value.sourceSessionId }
        : {}),
      ...(value.forked === true ? { forked: true as const } : {}),
      ...(isString(value.sourceConfigDir) && value.sourceConfigDir !== ''
        ? { sourceConfigDir: value.sourceConfigDir }
        : {}),
      ...(value.historyInOriginalTool === true ? { historyInOriginalTool: true as const } : {}),
      ...(value.externalWorktree === true ? { externalWorktree: true as const } : {}),
    },
  }
}

function agentWorktreeOf(value: unknown): { agentWorktree?: SessionRecord['agentWorktree'] } {
  if (!isRecord(value) || !isString(value.path) || value.path === '') return {}
  return {
    agentWorktree: {
      path: value.path,
      branch: isString(value.branch) && value.branch !== '' ? value.branch : null,
    },
  }
}

function sessionFoldersOf(value: unknown): { folders?: string[] } {
  if (!Array.isArray(value)) return {}
  const folders = [
    ...new Set(value.filter((folder): folder is string => isString(folder) && folder !== '')),
  ]
  return folders.length > 1 ? { folders } : {}
}

function parseRemoteStarter(value: unknown): RemoteStarterRef | null {
  if (!isRecord(value)) return null
  if (!isString(value.hostId) || value.hostId === '') return null
  if (!isString(value.sessionId) || value.sessionId === '') return null
  const hostName = isString(value.hostName) && value.hostName !== '' ? value.hostName : undefined
  return {
    hostId: value.hostId,
    sessionId: value.sessionId,
    ...(hostName !== undefined ? { hostName } : {}),
    ...(parseBotToolSet(value.tools) ? { tools: parseBotToolSet(value.tools)! } : {}),
  }
}

export function isSessionOrigin(value: unknown): value is SessionRecord['origin'] {
  return (
    value === 'user' ||
    value === 'subagent' ||
    value === 'routine' ||
    value === 'task' ||
    value === 'bot_main' ||
    value === 'bot_work'
  )
}

export function parseSessionsFile(
  data: Record<string, unknown>,
  left?: UnreadableEntry[],
): SessionsFile | string {
  if (!Array.isArray(data.sessions)) return 'sessions is not a list'
  const sessions: SessionRecord[] = []
  const nullableString = isNullable(isString)
  for (const item of data.sessions as unknown[]) {
    if (
      !isRecord(item) ||
      !isString(item.id) ||
      !isAgentId(item.agentId) ||
      !isString(item.acpSessionId) ||
      !isString(item.projectPath) ||
      !nullableString(item.title) ||
      !isTime(item.createdAt) ||
      !isTime(item.updatedAt) ||
      !isNullable(isTime)(item.lastViewedAt) ||
      !nullableString(item.parentId) ||
      !isSessionOrigin(item.origin) ||
      !nullableString(item.description) ||
      !nullableString(item.branch)
    ) {
      left?.push({ list: 'sessions', value: item })
      continue
    }
    const taskField = taskRefOf(item.task)
    // A persisted session carrying workflow task metadata must retain `origin: 'task'` so step
    // tool exposure (`report_step`) and task reconciliation never drift back to `'user'`.
    const origin = item.origin === 'user' && taskField.task !== undefined ? 'task' : item.origin
    sessions.push({
      id: item.id,
      agentId: item.agentId as AgentId,
      acpSessionId: item.acpSessionId,
      projectPath: item.projectPath,
      ...(isString(item.drivePath) ? { drivePath: item.drivePath } : {}),
      ...(item.scratch === true ? { scratch: true as const } : {}),
      ...(isString(item.projectOwner) && item.projectOwner !== ''
        ? { projectOwner: item.projectOwner }
        : {}),
      ...sessionFoldersOf(item.folders),
      title: item.title,
      ...(item.titleSource === 'agent' ||
      item.titleSource === 'written' ||
      item.titleSource === 'given'
        ? { titleSource: item.titleSource }
        : {}),
      ...(item.titleConstrained === true ? { titleConstrained: true as const } : {}),
      ...(item.titleOriginKnown === true ? { titleOriginKnown: true as const } : {}),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      lastViewedAt: item.lastViewedAt,
      ...(item.manualUnread === true ? { manualUnread: true as const } : {}),
      parentId: item.parentId,
      origin,
      ...routineRefOf(item.routine),
      ...taskField,
      ...(item.sessionAlwaysAllow === true ? { sessionAlwaysAllow: true as const } : {}),
      ...(item.botModeChosen === true ? { botModeChosen: true as const } : {}),
      ...(item.botOutsideOnly === true ? { botOutsideOnly: true as const } : {}),
      ...(Array.isArray(item.botDroppedCalls) && item.botDroppedCalls.some(isWebhookCallId)
        ? { botDroppedCalls: item.botDroppedCalls.filter(isWebhookCallId) }
        : {}),
      ...botTurnRestoreOf(item.botTurnRestore),
      ...(isTaskPermissionPolicy(item.permissionPolicy)
        ? { permissionPolicy: item.permissionPolicy }
        : {}),
      ...(item.modeChosen === true ? { modeChosen: true as const } : {}),
      ...(parseStepAllowedPaths(item.stepAllowedPaths)
        ? { stepAllowedPaths: parseStepAllowedPaths(item.stepAllowedPaths)! }
        : {}),
      ...(isPathBases(item.stepPathBase) ? { stepPathBase: item.stepPathBase } : {}),
      ...(isTurnOrigin(item.turnOrigin) ? { turnOrigin: item.turnOrigin } : {}),
      ...(isTime(item.userTurnAt) ? { userTurnAt: item.userTurnAt } : {}),
      ...(item.turnLevel === 'own' || isBotGrantLevel(item.turnLevel)
        ? { turnLevel: item.turnLevel }
        : {}),
      ...(typeof item.turnRole === 'string' && BOT_ROLE_ID.test(item.turnRole)
        ? { turnRole: item.turnRole }
        : {}),
      ...(item.startedOutside === true ? { startedOutside: true as const } : {}),
      ...(item.continued === true ? { continued: true as const } : {}),
      ...(typeof item.routineAllowSubsessions === 'boolean'
        ? { routineAllowSubsessions: item.routineAllowSubsessions }
        : {}),
      ...botRefOf(item.bot),
      ...botWorkPermissionOf(item.botWorkPermission),
      ...(isString(item.botContext) ? { botContext: item.botContext } : {}),
      ...(parseBotToolSet(item.botTools) ? { botTools: parseBotToolSet(item.botTools)! } : {}),
      ...(Array.isArray(item.missingBotTools)
        ? { missingBotTools: item.missingBotTools.filter(isString) }
        : {}),
      ...(parseBotDelivery(item.botDelivery)
        ? { botDelivery: parseBotDelivery(item.botDelivery)! }
        : {}),
      ...(isTime(item.botResumedAt) ? { botResumedAt: item.botResumedAt } : {}),
      description: item.description,
      branch: item.branch,
      ...queueOf(item.queue),
      ...pendingInterSessionOf(item.pendingInterSession),
      ...parsePendingIdleReports(item.pendingIdleReports),
      ...(typeof item.ultracode === 'boolean' ? { ultracode: item.ultracode } : {}),
      ...(isString(item.customTitle) ? { customTitle: item.customTitle } : {}),
      ...cacheOf(item.cache),
      ...(isString(item.model) ? { model: item.model } : {}),
      ...(isString(item.effort) && item.effort !== '' ? { effort: item.effort } : {}),
      ...sessionProviderOf(item.provider),
      ...(Array.isArray(item.keptChoices)
        ? { keptChoices: item.keptChoices.filter(isString) }
        : {}),
      ...(item.explicitOfficial === true ? { explicitOfficial: true as const } : {}),
      ...(isString(item.codexStuckCompactionModel) && item.codexStuckCompactionModel.trim() !== ''
        ? { codexStuckCompactionModel: item.codexStuckCompactionModel.trim() }
        : {}),
      ...configValuesOf(item.config),
      ...(isTime(item.pinnedAt) ? { pinnedAt: item.pinnedAt } : {}),
      ...(isTime(item.pinnedAt) && item.pinScope === 'project' && origin === 'user'
        ? { pinScope: 'project' as const }
        : isTime(item.pinnedAt) && item.pinScope === 'sidebar'
          ? { pinScope: 'sidebar' as const }
          : {}),
      ...parseStoredArchiveFields(item.archivedAt, item.autoArchived, item.unarchivedAt),
      ...sideRecordOf(item.side, item.sideKept),
      ...(origin === 'bot_main' ? movedChatFields(item.movedChat, item.archivedAt) : {}),
      ...(Array.isArray(item.draftedOn) && item.draftedOn.length > 0
        ? { draftedOn: item.draftedOn.filter(isString) }
        : {}),
      ...leftSubSessionsOf(item.leftSubSessions),
      ...(isString(item.startedBy) ? { startedBy: item.startedBy } : {}),
      ...(parseRemoteStarter(item.remoteStartedBy)
        ? { remoteStartedBy: parseRemoteStarter(item.remoteStartedBy)! }
        : {}),
      ...(isString(item.configDir) && item.configDir !== '' ? { configDir: item.configDir } : {}),
      ...pullRequestsOf(item.pullRequests),
      ...dismissedReferencesOf(item.dismissedReferences),
      ...earlierOf(item.earlier, sessionProviderOf),
      ...carryOf(item.carry),
      ...worktreeOf(item.worktree),
      ...agentWorktreeOf(item.agentWorktree),
      ...(item.folderMoved === true ? { folderMoved: true as const } : {}),
      ...(isString(item.memorySentTo) && item.memorySentTo !== ''
        ? { memorySentTo: item.memorySentTo }
        : {}),
      ...(isString(item.systemPromptSentTo) && item.systemPromptSentTo !== ''
        ? { systemPromptSentTo: item.systemPromptSentTo }
        : {}),
      ...promptPrefixRefOf(item.promptPrefixRef),
      ...promptPrefixSnapshotOf(item.promptPrefixSnapshot),
      ...replyCardsStateOf(item.replyCardsState),
      ...(item.suggestRoute === 'marker' ||
      item.suggestRoute === 'tool' ||
      item.suggestRoute === 'fork' ||
      item.suggestRoute === 'off'
        ? { suggestRoute: item.suggestRoute }
        : {}),
      ...outsideOf(item.outside),
      ...(isString(item.outsideTail) && item.outsideTail !== ''
        ? { outsideTail: item.outsideTail }
        : {}),
      ...(item.instructionsAhead === true ? { instructionsAhead: true as const } : {}),
      ...lastTurnOf(item.lastTurn),
      ...readSessionHome(item.home),
      ...(item.manualContinue === true ? { manualContinue: true as const } : {}),
      ...cancelledLimitOf(item.cancelledLimit),
      ...rewoundOf(item.rewound),
      ...carriedOf(item.carried),
      ...commandToolsOf(item.commandTools),
      ...heldMcpNoticesOf(item.heldMcpNotices),
      ...roleOf(item.role),
      ...(isString(item.memorySentAt) && item.memorySentAt !== ''
        ? { memorySentAt: item.memorySentAt }
        : {}),
      ...(item.noRewind === true ? { noRewind: true as const } : {}),
      ...(item.noForkRewind === true ? { noForkRewind: true as const } : {}),
      ...(item.branchLeafId === null || (isString(item.branchLeafId) && item.branchLeafId !== '')
        ? { branchLeafId: item.branchLeafId }
        : {}),
      ...(item.imported === true ? { imported: true as const } : {}),
      ...(item.importTimeKept === true ? { importTimeKept: true as const } : {}),
      ...(item.importTitleChecked === true ? { importTitleChecked: true as const } : {}),
      ...(item.externalWorktree === true ? { externalWorktree: true as const } : {}),
      ...importInfoOf(item.importInfo),
      ...parseStoredSessionGoal(item.goal),
      ...waitingDecisionsOf(item.waitingDecisions),
      ...(item.hasMessages === true ? { hasMessages: true as const } : {}),
      ...interruptedOf(item.interrupted),
      ...(item.interruptedQuietWhileWaiting === true
        ? { interruptedQuietWhileWaiting: true as const }
        : {}),
      ...(isMessageContent(item.unsureMessage) ? { unsureMessage: item.unsureMessage } : {}),
      ...unsureFromOf(item.unsureFrom),
      ...(isString(item.channelMessage) ? { channelMessage: item.channelMessage } : {}),
      ...(isString(item.providerWantedEffort) && item.providerWantedEffort !== ''
        ? { providerWantedEffort: item.providerWantedEffort }
        : {}),
    })
  }
  return {
    version: 1,
    sessions,
    ...(isTime(data.emptySessionsRemovedAt)
      ? { emptySessionsRemovedAt: data.emptySessionsRemovedAt }
      : {}),
  }
}

// A folder or an answer that does not parse is dropped, which only asks again.
export function parseProjectMcpFile(data: Record<string, unknown>): ProjectMcpFile | string {
  if (!isRecord(data.folders)) return 'folders is not an object'
  const folders: ProjectMcpFile['folders'] = {}
  const names = (list: unknown) => (Array.isArray(list) ? list.filter(isString) : [])
  for (const [folder, value] of Object.entries(data.folders)) {
    if (!isRecord(value)) continue
    const answers = (map: unknown) => {
      const kept: Record<string, boolean> = {}
      for (const [digest, allowed] of Object.entries(isRecord(map) ? map : {})) {
        if (typeof allowed === 'boolean') kept[digest] = allowed
      }
      return kept
    }
    const servers = answers(value.servers)
    const earlier = answers(value.earlier)
    const named = isRecord(value.named)
      ? { use: names(value.named.use), skip: names(value.named.skip) }
      : null
    folders[folder] = {
      ...(value.all === true ? { all: true as const } : {}),
      servers,
      ...(Object.keys(earlier).length > 0 ? { earlier } : {}),
      ...(named && (named.use.length > 0 || named.skip.length > 0) ? { named } : {}),
    }
  }
  return { version: 3, folders }
}

// An answer that does not parse is dropped, which only asks again.
export function parseProjectHooksFile(data: Record<string, unknown>): ProjectHooksFile | string {
  if (!isRecord(data.folders)) return 'folders is not an object'
  const folders: ProjectHooksFile['folders'] = {}
  for (const [folder, harnesses] of Object.entries(data.folders)) {
    if (!isRecord(harnesses)) continue
    const answers: Record<string, ProjectHooksAnswer> = {}
    for (const [harness, value] of Object.entries(harnesses)) {
      if (!isRecord(value)) continue
      if ((value.decision === 'use' || value.decision === 'skip') && isString(value.digest)) {
        answers[harness] = { decision: value.decision, digest: value.digest }
      } else if (value.decision === 'all' || value.decision === 'skip') {
        answers[harness] = { decision: value.decision }
      }
    }
    folders[folder] = answers
  }
  return { version: 2, folders }
}

export function parseReturnedFile(data: Record<string, unknown>): ReturnedFile | string {
  if (!Array.isArray(data.messages)) return 'messages is not a list'
  const nullableString = isNullable(isString)
  const messages = data.messages.filter(
    (item): item is ReturnedFile['messages'][number] =>
      isRecord(item) &&
      nullableString(item.sessionId) &&
      isTime(item.at) &&
      Array.isArray(item.content) &&
      item.content.every(isUserContent),
  )
  return { version: 1, messages }
}

// Not 'none': whether a signed-out agent is still signed out is known only once it runs.
const ACCOUNT_KINDS: ReadonlySet<unknown> = new Set(['account', 'api_key', 'external', 'gateway'])
const LIMIT_STATES: ReadonlySet<unknown> = new Set(['ok', 'warning', 'reached'])
const isNullableNumber = isNullable(
  (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value),
)

function accountOf(value: unknown): AgentAccount | null {
  if (!isRecord(value) || !ACCOUNT_KINDS.has(value.kind) || !isString(value.label)) return null
  return {
    kind: value.kind as AgentAccount['kind'],
    label: value.label,
    email: isString(value.email) ? value.email : null,
    ...(isString(value.tier) ? { tier: value.tier } : {}),
    ...(value.nicknameLabel === true ? { nicknameLabel: true } : {}),
    ...(isString(value.id) && value.id ? { id: value.id } : {}),
  }
}

function limitOf(value: unknown): PlanLimit | null {
  if (
    !isRecord(value) ||
    !isString(value.window) ||
    !isString(value.label) ||
    !isNullableNumber(value.usedPercent) ||
    !isNullableNumber(value.resetsAt) ||
    !LIMIT_STATES.has(value.state) ||
    !isTime(value.observedAt)
  ) {
    return null
  }
  const amount =
    isRecord(value.amount) &&
    typeof value.amount.used === 'number' &&
    Number.isFinite(value.amount.used) &&
    typeof value.amount.total === 'number' &&
    Number.isFinite(value.amount.total) &&
    isString(value.amount.unit)
      ? { used: value.amount.used, total: value.amount.total, unit: value.amount.unit }
      : undefined
  const models =
    Array.isArray(value.models) && value.models.length > 0 && value.models.every(isString)
      ? value.models.slice(0, 32)
      : undefined
  return {
    window: value.window,
    label: value.label,
    usedPercent: value.usedPercent,
    resetsAt: value.resetsAt,
    state: value.state as PlanLimit['state'],
    observedAt: value.observedAt,
    ...(amount ? { amount } : {}),
    ...(models ? { models } : {}),
    ...(value.extraUsage === true ? { extraUsage: true as const } : {}),
  }
}

function balanceOf(value: unknown): ProviderBalance | null {
  if (
    !isRecord(value) ||
    !isString(value.label) ||
    !value.label.trim() ||
    typeof value.amount !== 'number' ||
    !Number.isFinite(value.amount) ||
    !isString(value.currency) ||
    !value.currency.trim()
  ) {
    return null
  }
  const expiresAt =
    value.expiresAt === undefined || value.expiresAt === null
      ? undefined
      : isTime(value.expiresAt)
        ? value.expiresAt
        : null
  if (expiresAt === null) return null
  return {
    label: value.label,
    amount: value.amount,
    currency: value.currency,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  }
}

// A cache of what the agents report: an entry that does not parse is dropped, not the file.
export function parseAgentsFile(data: Record<string, unknown>): AgentsFile | string {
  if (!isRecord(data.agents)) return 'agents is not an object'
  const agents: AgentsFile['agents'] = {}
  for (const id of Object.keys(data.agents).filter(isAgentId)) {
    const entry = data.agents[id]
    if (!isRecord(entry)) continue
    const limits = Array.isArray(entry.limits)
      ? entry.limits.map(limitOf).filter((l): l is PlanLimit => l !== null)
      : []
    const balances = Array.isArray(entry.balances)
      ? entry.balances.map(balanceOf).filter((b): b is ProviderBalance => b !== null)
      : []
    const account = accountOf(entry.account)
    const init = initOf(entry.init)
    const apiKey = entry.apiKey === true
    const signIn =
      typeof entry.signIn === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(entry.signIn)
        ? entry.signIn
        : null
    const acceptedEmail =
      typeof entry.acceptedEmail === 'string' &&
      /^[^\s@]{1,256}@[^\s@]{1,256}$/.test(entry.acceptedEmail)
        ? entry.acceptedEmail
        : null
    const limitsOwner = limitsOwnerOf(entry.limitsOwner)
    if (
      account ||
      limits.length > 0 ||
      balances.length > 0 ||
      init ||
      apiKey ||
      signIn ||
      acceptedEmail
    ) {
      agents[id] = {
        account,
        limits,
        ...(balances.length > 0 ? { balances } : {}),
        ...(init ? { init } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(signIn ? { signIn } : {}),
        ...(acceptedEmail ? { acceptedEmail } : {}),
        ...(limitsOwner ? { limitsOwner } : {}),
      }
    }
  }
  return { version: 1, agents }
}

function limitsOwnerOf(value: unknown): LimitsOwner | null {
  if (!isRecord(value)) return null
  const hash = (item: unknown): string | null =>
    typeof item === 'string' && /^[\w-]{1,128}$/.test(item) ? item : null
  const id = hash(value.id)
  const email = hash(value.email)
  return id || email ? { ...(id ? { id } : {}), ...(email ? { email } : {}) } : null
}

function initOf(value: unknown): RememberedInit | null {
  if (!isRecord(value) || !isVersion(value.version) || !isRecord(value.capabilities)) return null
  const capabilities: RememberedInit['capabilities'] = Object.fromEntries(
    Object.entries(value.capabilities).filter(([, on]) => typeof on === 'boolean'),
  )
  const prompt = value.capabilities.prompt
  if (
    isRecord(prompt) &&
    typeof prompt.image === 'boolean' &&
    typeof prompt.audio === 'boolean' &&
    typeof prompt.embeddedContext === 'boolean'
  ) {
    capabilities.prompt = {
      image: prompt.image,
      audio: prompt.audio,
      embeddedContext: prompt.embeddedContext,
      ...(typeof prompt.embeddedMedia === 'boolean' ? { embeddedMedia: prompt.embeddedMedia } : {}),
    }
  }
  return { version: value.version, capabilities }
}

// A cache of the registry's answers: an entry that does not parse is dropped, not the file. Only
// versions pass, since an update's version names its install directory.
export function parseAgentUpdatesFile(data: Record<string, unknown>): AgentUpdatesFile | string {
  if (!isRecord(data.agents)) return 'agents is not an object'
  const agents: AgentUpdatesFile['agents'] = {}
  for (const id of Object.keys(data.agents).filter(isAgentId)) {
    const entry = data.agents[id]
    if (!isRecord(entry)) continue
    const latest = isRecord(entry.latest) ? entry.latest : null
    const rawCheckedAt = isTime(entry.checkedAt) ? entry.checkedAt : null
    const found =
      latest &&
      rawCheckedAt !== null &&
      isVersion(latest.adapterVersion) &&
      (latest.cliVersion === null || isVersion(latest.cliVersion))
        ? { adapterVersion: latest.adapterVersion, cliVersion: latest.cliVersion }
        : null
    const rawCli = isVersion(entry.cli) ? entry.cli : null
    // Earlier versions dropped `checkedAt` on load whenever `latest` was null (CLI-only harnesses)
    // and then persisted `checkedAt: null` alongside `attemptedAt` and `cli`. Recover that time
    // only for `checkedAt === null` so corrupt non-time values are still rejected.
    const cliCheckedAt =
      rawCli && rawCheckedAt !== null
        ? rawCheckedAt
        : rawCli && entry.checkedAt === null && isTime(entry.attemptedAt)
          ? entry.attemptedAt
          : null
    const cli = cliCheckedAt !== null ? rawCli : null
    const checkedAt = found && rawCheckedAt !== null ? rawCheckedAt : cliCheckedAt
    const attemptedAt = isTime(entry.attemptedAt) ? entry.attemptedAt : checkedAt
    const skippedEntry = isRecord(entry.skipped) ? entry.skipped : null
    const skipped =
      skippedEntry &&
      isVersion(skippedEntry.adapterVersion) &&
      (skippedEntry.cliVersion === null || isVersion(skippedEntry.cliVersion))
        ? {
            adapterVersion: skippedEntry.adapterVersion,
            cliVersion: skippedEntry.cliVersion,
          }
        : null
    const skippedCli = isVersion(entry.skippedCli) ? entry.skippedCli : null
    const versions = parseRunVersions(entry)
    if (attemptedAt === null && Object.keys(versions).length === 0) continue
    agents[id] = {
      checkedAt,
      attemptedAt,
      latest: found,
      ...(cli ? { cli } : {}),
      ...(skipped ? { skipped } : {}),
      ...(skippedCli ? { skippedCli } : {}),
      ...versions,
    }
  }
  return { version: 1, agents }
}

/** Longer reasons are cut, so a program's long error does not grow the file. */
const MAX_REASON = 2000

type RunVersions = Pick<
  NonNullable<AgentUpdatesFile['agents'][AgentId]>,
  'ran' | 'stay' | 'failed' | 'moved'
>

/** Which version runs and what moved it; only versions pass, since one names an install folder. */
function parseRunVersions(entry: Record<string, unknown>): RunVersions {
  const failed = isRecord(entry.failed) ? entry.failed : null
  const moved = isRecord(entry.moved) ? entry.moved : null
  return {
    ...(isVersion(entry.ran) ? { ran: entry.ran } : {}),
    ...(isVersion(entry.stay) ? { stay: entry.stay } : {}),
    ...(failed && isVersion(failed.version) && typeof failed.reason === 'string'
      ? { failed: { version: failed.version, reason: failed.reason.slice(0, MAX_REASON) } }
      : {}),
    ...(moved &&
    isVersion(moved.from) &&
    isVersion(moved.to) &&
    isTime(moved.at) &&
    typeof moved.withdrawn === 'boolean'
      ? {
          moved: {
            from: moved.from,
            to: moved.to,
            at: moved.at,
            withdrawn: moved.withdrawn,
            ...(isMoveReason(moved.reason) ? { reason: moved.reason } : {}),
          },
        }
      : {}),
  }
}

const MOVE_REASONS: readonly string[] = ['registry', 'manifest', 'broken', 'bundled']

function isMoveReason(value: unknown): value is VersionMoveReason {
  return typeof value === 'string' && MOVE_REASONS.includes(value)
}

/** The kept manifest; its signature is checked where it is used, as a live one's is. */
export function parseHarnessManifestFile(
  data: Record<string, unknown>,
): HarnessManifestFile | string {
  if (!isTime(data.readAt)) return 'readAt is not a time'
  if (typeof data.payload !== 'string' || typeof data.signature !== 'string') {
    return 'it holds no signed manifest'
  }
  return { version: 1, readAt: data.readAt, payload: data.payload, signature: data.signature }
}

/** The cached listing; the entries are checked as they are read, like the live listing's. */
export function parseRegistryListingFile(
  data: Record<string, unknown>,
): RegistryListingFile | string {
  if (!isTime(data.readAt)) return 'readAt is not a time'
  if (!Array.isArray(data.agents)) return 'agents is not a list'
  return { version: 1, readAt: data.readAt, agents: data.agents.filter(isRecord) }
}

const MAX_AGENT_PROCESSES = 10_000

export function parseAgentProcessesFile(
  data: Record<string, unknown>,
): AgentProcessesFile | string {
  if (!Array.isArray(data.processes)) return 'processes is not a list'
  const processes: AgentProcessesFile['processes'] = []
  for (const entry of data.processes.slice(0, MAX_AGENT_PROCESSES)) {
    if (!isRecord(entry) || !Number.isSafeInteger(entry.pid) || (entry.pid as number) <= 1) continue
    if (typeof entry.startedAt !== 'number' || !Number.isFinite(entry.startedAt)) continue
    const { pid, startedAt, seenAt, pgid } = entry as {
      pid: number
      startedAt: number
      seenAt?: unknown
      pgid?: unknown
    }
    processes.push({
      pid,
      startedAt,
      ...(typeof seenAt === 'number' && Number.isFinite(seenAt) ? { seenAt } : {}),
      ...(Number.isSafeInteger(pgid) && (pgid as number) > 0 ? { pgid: pgid as number } : {}),
    })
  }
  return { version: 1, processes }
}

export function projectsFile(userDataPath: string, log: LogFn): JsonFile<ProjectsFile> {
  return new JsonFile<ProjectsFile>({
    file: path.join(userDataPath, 'state', 'projects.json'),
    version: PROJECTS_VERSION,
    migrations: PROJECTS_MIGRATIONS,
    parse: parseProjectsFile,
    empty: () => ({ version: 1, projects: [] }),
    log,
  })
}

/** A session's opened pull requests; an address that is not one is dropped, as are repeats. */
function pullRequestsOf(value: unknown): { pullRequests?: string[] } {
  if (!Array.isArray(value)) return {}
  const urls = [
    ...new Set(
      value.filter((url): url is string => isString(url) && GITHUB_PULL_REQUEST_URL.test(url)),
    ),
  ].slice(-MAX_SESSION_PULL_REQUESTS)
  return urls.length > 0 ? { pullRequests: urls } : {}
}

/** GitHub references detached from a session; invalid URLs and repeats are dropped. */
function dismissedReferencesOf(value: unknown): { dismissedReferences?: string[] } {
  if (!Array.isArray(value)) return {}
  const seen = new Set<string>()
  const urls: string[] = []
  for (const raw of value) {
    if (!isString(raw)) continue
    const ref = githubReferenceOf(raw)
    if (!ref) continue
    const key =
      `${ref.kind === 'stack' ? 'stack:' : ''}${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    urls.push(ref.url)
  }
  const kept = urls.slice(-MAX_DISMISSED_REFERENCES)
  return kept.length > 0 ? { dismissedReferences: kept } : {}
}

function leftSubSessionsOf(value: unknown): { leftSubSessions?: string[] } {
  if (!Array.isArray(value)) return {}
  const ids = [...new Set(value.filter((id): id is string => isString(id) && id !== ''))]
  return ids.length > 0 ? { leftSubSessions: ids } : {}
}

function waitingDecisionsOf(value: unknown): { waitingDecisions?: string[] } {
  if (!Array.isArray(value)) return {}
  const ids = [...new Set(value.filter((id): id is string => isString(id) && id !== ''))]
  return ids.length > 0 ? { waitingDecisions: ids } : {}
}

const INTERRUPTED_REASONS: ReadonlySet<unknown> = new Set<SessionInterruptedReason>([
  'update',
  'restart',
  'crash',
])

function interruptedOf(value: unknown): { interrupted?: SessionInterrupted } {
  if (!isRecord(value)) return {}
  if (!isTime(value.at) || !INTERRUPTED_REASONS.has(value.reason)) return {}
  const waitingForUser = value.waitingForUser === true ? true : undefined
  const waitingBackground = value.waitingBackground === true ? true : undefined
  const scheduled = value.scheduled === true ? true : undefined
  const fromVersion =
    isString(value.fromVersion) && value.fromVersion !== '' && value.fromVersion.length <= 256
      ? value.fromVersion
      : undefined
  return {
    interrupted: {
      at: value.at,
      reason: value.reason as SessionInterruptedReason,
      ...(waitingForUser ? { waitingForUser } : {}),
      ...(waitingBackground ? { waitingBackground } : {}),
      ...(scheduled ? { scheduled } : {}),
      ...(fromVersion ? { fromVersion } : {}),
      ...(value.hostOnly === true ? { hostOnly: true } : {}),
    },
  }
}

export function sessionsFile(
  userDataPath: string,
  log: LogFn,
  options?: Pick<JsonFileOptions<SessionsFile>, 'serializeRaw'>,
): JsonFile<SessionsFile> {
  const file = path.join(userDataPath, 'state', 'sessions.json')
  return new JsonFile<SessionsFile>({
    file,
    unreadable: new UnreadableEntries(file, 'sessions', log),
    version: SESSIONS_VERSION,
    migrations: SESSIONS_MIGRATIONS,
    parse: parseSessionsFile,
    empty: () => ({ version: 1, sessions: [] }),
    log,
    // Every change of any session rewrites the whole index: the changes of 2 s share one write.
    debounceMs: 2_000,
    compact: true,
    ...(options?.serializeRaw ? { serializeRaw: options.serializeRaw } : {}),
  })
}

export function returnedFile(userDataPath: string, log: LogFn): JsonFile<ReturnedFile> {
  return new JsonFile<ReturnedFile>({
    file: path.join(userDataPath, 'state', 'returned.json'),
    version: RETURNED_VERSION,
    migrations: RETURNED_MIGRATIONS,
    parse: parseReturnedFile,
    empty: () => ({ version: 1, messages: [] }),
    log,
    // Written at once: a quit right after the message was kept must not lose it.
    debounceMs: 0,
  })
}

export function projectMcpFile(userDataPath: string, log: LogFn): JsonFile<ProjectMcpFile> {
  return new JsonFile<ProjectMcpFile>({
    file: path.join(userDataPath, 'state', 'project-mcp.json'),
    version: PROJECT_MCP_VERSION,
    migrations: PROJECT_MCP_MIGRATIONS,
    parse: parseProjectMcpFile,
    empty: () => ({ version: 3, folders: {} }),
    log,
    // Written at once: a refusal lost to a quit would start the server next time.
    debounceMs: 0,
  })
}

export function projectHooksFile(userDataPath: string, log: LogFn): JsonFile<ProjectHooksFile> {
  return new JsonFile<ProjectHooksFile>({
    file: path.join(userDataPath, 'state', 'project-hooks.json'),
    version: PROJECT_HOOKS_VERSION,
    migrations: PROJECT_HOOKS_MIGRATIONS,
    parse: parseProjectHooksFile,
    empty: () => ({ version: 2, folders: {} }),
    log,
    // Written at once: a refusal lost to a quit would run the hooks next time.
    debounceMs: 0,
  })
}

export function agentsFile(userDataPath: string, log: LogFn): JsonFile<AgentsFile> {
  return new JsonFile<AgentsFile>({
    file: path.join(userDataPath, 'state', 'agents.json'),
    version: AGENTS_VERSION,
    migrations: AGENTS_MIGRATIONS,
    parse: parseAgentsFile,
    empty: () => ({ version: 1, agents: {} }),
    log,
  })
}

export function agentProcessesFile(userDataPath: string, log: LogFn): JsonFile<AgentProcessesFile> {
  return new JsonFile<AgentProcessesFile>({
    file: path.join(userDataPath, 'state', 'agent-processes.json'),
    version: AGENT_PROCESSES_VERSION,
    migrations: AGENT_PROCESSES_MIGRATIONS,
    parse: parseAgentProcessesFile,
    empty: () => ({ version: 1, processes: [] }),
    log,
    // Written at once: a launch the file misses is a process no later host can stop.
    debounceMs: 0,
  })
}

export function routinesFile(userDataPath: string, log: LogFn): JsonFile<RoutinesFile> {
  return new JsonFile<RoutinesFile>({
    file: path.join(userDataPath, 'state', 'routines.json'),
    version: ROUTINES_VERSION,
    migrations: ROUTINES_MIGRATIONS,
    parse: parseRoutinesFile,
    empty: () => ({ version: 1, routines: [] }),
    log,
  })
}

export function registryListingFile(
  userDataPath: string,
  log: LogFn,
): JsonFile<RegistryListingFile> {
  return new JsonFile<RegistryListingFile>({
    file: path.join(userDataPath, 'state', 'acp-registry.json'),
    version: REGISTRY_LISTING_VERSION,
    migrations: REGISTRY_LISTING_MIGRATIONS,
    parse: parseRegistryListingFile,
    empty: () => ({ version: 1, readAt: 0, agents: [] }),
    log,
  })
}

export function harnessManifestFile(
  userDataPath: string,
  log: LogFn,
): JsonFile<HarnessManifestFile> {
  return new JsonFile<HarnessManifestFile>({
    file: path.join(userDataPath, 'state', 'harness-manifest.json'),
    version: HARNESS_MANIFEST_VERSION,
    migrations: HARNESS_MANIFEST_MIGRATIONS,
    parse: parseHarnessManifestFile,
    empty: () => ({ version: 1, readAt: 0, payload: '', signature: '' }),
    log,
  })
}

export function agentUpdatesFile(userDataPath: string, log: LogFn): JsonFile<AgentUpdatesFile> {
  return new JsonFile<AgentUpdatesFile>({
    file: path.join(userDataPath, 'state', 'agent-updates.json'),
    version: AGENT_UPDATES_VERSION,
    migrations: AGENT_UPDATES_MIGRATIONS,
    parse: parseAgentUpdatesFile,
    empty: () => ({ version: 1, agents: {} }),
    log,
  })
}

function sessionProviderOf(value: unknown): { provider?: SessionProviderView } {
  if (!isRecord(value)) return {}
  if (!isString(value.providerId) || value.providerId === '') return {}
  if (!isString(value.model) || value.model === '') return {}
  const protocol = isProviderProtocol(value.protocol) ? value.protocol : undefined
  return {
    provider: {
      providerId: value.providerId,
      model: value.model,
      ...(protocol ? { protocol } : {}),
    },
  }
}

export interface AgentProvidersFile {
  version: 1
  legacyMigrated: boolean
  agents: Partial<Record<AgentId, AgentProvidersConfig>>
}

const AGENT_PROVIDERS_VERSION = 1
const AGENT_PROVIDERS_MIGRATIONS: Record<number, Migration> = {}

function parseAgentProvidersConfig(value: unknown): AgentProvidersConfig | null {
  if (!isRecord(value) || !Array.isArray(value.bindings)) return null
  const bindings: AgentProviderBinding[] = []
  for (const item of value.bindings) {
    if (!isRecord(item) || !isString(item.providerId) || item.providerId === '') continue
    let terminal: AgentProviderTerminalConfig | undefined
    if (isRecord(item.terminal) && typeof item.terminal.enabled === 'boolean') {
      // 兼容旧版文件可能残留的 mode / gatewayKeyId 字段，反序列化后只保留纯静态直写字段。
      terminal = {
        enabled: item.terminal.enabled,
        ...(typeof item.terminal.backedUp === 'boolean'
          ? { backedUp: item.terminal.backedUp }
          : {}),
      }
    }
    bindings.push({
      providerId: item.providerId,
      ...(isString(item.mainModel) && item.mainModel !== '' ? { mainModel: item.mainModel } : {}),
      ...(isString(item.fastModel) && item.fastModel !== '' ? { fastModel: item.fastModel } : {}),
      ...(isString(item.subagentModel) && item.subagentModel !== ''
        ? { subagentModel: item.subagentModel }
        : {}),
      ...(typeof item.contextWindow === 'number' &&
      Number.isSafeInteger(item.contextWindow) &&
      item.contextWindow > 0
        ? { contextWindow: item.contextWindow }
        : {}),
      ...(terminal ? { terminal } : {}),
      ...(typeof item.convert === 'boolean' ? { convert: item.convert } : {}),
      ...(item.auto === true ? { auto: true } : {}),
    })
  }
  let defaultSelection: AgentDefaultProviderChoice | null | undefined
  if (isRecord(value.defaultSelection)) {
    if (value.defaultSelection.kind === 'official') {
      defaultSelection = {
        kind: 'official',
        ...(isString(value.defaultSelection.model) && value.defaultSelection.model !== ''
          ? { model: value.defaultSelection.model }
          : {}),
      }
    } else if (
      value.defaultSelection.kind === 'provider' &&
      isString(value.defaultSelection.providerId) &&
      value.defaultSelection.providerId !== ''
    ) {
      defaultSelection = {
        kind: 'provider',
        providerId: value.defaultSelection.providerId,
        ...(isString(value.defaultSelection.model) && value.defaultSelection.model !== ''
          ? { model: value.defaultSelection.model }
          : {}),
      }
    }
  }
  return {
    bindings: mergeProviderBindings(bindings),
    ...(defaultSelection ? { defaultSelection } : {}),
    ...(value.officialDisabled === true ? { officialDisabled: true } : {}),
  }
}

function parseAgentProvidersFile(data: Record<string, unknown>): AgentProvidersFile | string {
  if (data.version !== AGENT_PROVIDERS_VERSION || !isRecord(data.agents)) {
    return 'invalid agent-providers.json shape'
  }
  const agents: Partial<Record<AgentId, AgentProvidersConfig>> = {}
  for (const [id, raw] of Object.entries(data.agents)) {
    if (!isAgentId(id)) continue
    const parsed = parseAgentProvidersConfig(raw)
    if (parsed) agents[id] = parsed
  }
  return {
    version: 1,
    legacyMigrated: data.legacyMigrated === true,
    agents,
  }
}

export function agentProvidersFile(userDataPath: string, log: LogFn): JsonFile<AgentProvidersFile> {
  return new JsonFile<AgentProvidersFile>({
    file: path.join(userDataPath, 'state', 'agent-providers.json'),
    version: AGENT_PROVIDERS_VERSION,
    migrations: AGENT_PROVIDERS_MIGRATIONS,
    parse: parseAgentProvidersFile,
    empty: () => ({ version: 1, legacyMigrated: false, agents: {} }),
    log,
  })
}
