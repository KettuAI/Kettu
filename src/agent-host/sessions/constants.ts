// How long the session manager waits and how much it keeps, and the reasons it restarts for.

import type { AgentStatus } from '@shared/agent-host'
import type { BotChangeAction } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import type { SessionStatus, RoutineAction } from '@shared/thread'
import type { HostKey } from '../i18n'

/**
 * Harnesses that keep one full CLI process per live session and share the idle process budget.
 * `agents.idle.release.description` names them to the user.
 */
export const PER_SESSION_IDLE_HARNESSES: ReadonlySet<string> = new Set([
  'claude-code',
  'antigravity',
  'codebuddy',
  'pi',
  'deepseek',
])

/** What a step may do without asking until it reports: edit and run commands in its folder. */
export const STEP_SCOPE: PermissionScope = { level: 'commands', web: false }

/** Debounce delay before sweeping unreferenced external prompt prefix files on disk. */
export const PROMPT_PREFIX_SWEEP_DELAY_MS = 15_000

/** How often a restart that waits looks again whether it can start. */
export const RESTART_CHECK_MS = 1_000

/** The longest a thread's write waits after writes that failed. */
export const MAX_RETRY_MS = 5 * 60_000

/** Memory lets go of earlier entries in batches of at least this many, not one by one. */
export const TRIM_BATCH = 200

/** How long memory keeps a thread it read back whole, for the edit, fork or handover that asked. */
export const WHOLE_HOLD_MS = 10 * 60_000

/** How many webhook calls that never ran a session names, as many as a webhook lists. */
export const DROPPED_CALLS_KEPT = 20

/** How long and how many completed `sessions.queue` requestIds are cached to deduplicate retries. */
export const QUEUE_REQUEST_DEDUPE_TTL_MS = 10 * 60_000

export const QUEUE_REQUEST_DEDUPE_MAX = 512

/** How many created sessions are kept by their `sessions.create` requestId for a late retry. */
export const CREATE_REQUEST_DEDUPE_MAX = 512

export const SESSION_LIST_TOMBSTONE_LIMIT = 500

/** Max automatic retries on the same account for an output-free concurrency/transient rate limit. */
export const MAX_CONCURRENCY_LIMIT_RETRIES = 1

/** Bot 汇报/唤醒回合命中静默超时后允许自动执行的最多安全唤醒重试次数。 */
export const MAX_BOT_REPORT_SILENT_STALL_RETRIES = 1

/** Release reason logged when an agent's sign-in or account changes. */
export const ACCOUNT_CHANGED_REASON = 'account changed'

export const BRIDGE_ORIGIN_CHANGED_REASON = 'protocol bridge origin changed'

export const PROVIDER_LEVELS_CHANGED_REASON = 'effort levels of its model changed'

export const PI_PERMISSION_MODES_CHANGED_REASON = 'pi permission modes changed'

export const TOOL_PLUGINS_CHANGED_REASON = 'a plugin looks at tools before they run'

export const PROJECT_ALLOWED_REASON = "the folder's own settings allowed"

export const GEMINI_FOLDER_TRUSTED_REASON = 'the folder was trusted in Gemini CLI'

export const PROJECT_CONFIG_CHANGED_REASON = "the folder's project config authorization changed"

// Titles from `session/list`, kept for an import that follows; bounded like every cache here.
export const LISTED_SESSIONS = 1_000

// The sessions a search of the conversations returns, the most recently changed first.
export const SEARCH_SESSIONS = 100

// The messages a find in one session lists, the newest when it has more.
export const FIND_MESSAGES = 500

// Requests whose answerer a session remembers, so a late answer hears where it was answered.
export const ANSWERS_KEPT = 50

// Marks a session whose reports are paused until the user writes there.
export const PAUSED = -1

export const MINUTE = 60_000

// A session's model list is read again when its menu opens, at most this often.
export const MODELS_FRESH_MS = MINUTE

/** How long a prompt cache lasts when the agent's own records do not say. */
export const CACHE_TTL_MS = 5 * MINUTE

/** A session used outside Kettu longer ago than this has no cache left worth carrying over. */
export const OUTSIDE_WINDOW_MS = 60 * MINUTE

/** How often a shown Claude Code session is looked at for a program outside Kettu holding it. */
export const FOLLOW_MS = 3_000

/** Slower outside-session follow interval while every port showing one is unfocused. */
export const FOLLOW_UNFOCUSED_MS = 10_000

/** How long after a window resets Kettu waits before it carries a session on. */
export const CONTINUE_AFTER_RESET_MS = 30_000

/** How soon after the host starts a continuation that is already due goes, so startup stays fast. */
export const CONTINUE_AFTER_START_MS = 10_000

/** How long a continuation waits before it reads the limits again while a window still reads reached. */
export const CONTINUE_RETRY_MS = MINUTE

/** How many times it reads again before it leaves the session to the user. */
export const CONTINUE_RETRIES = 5

/** Minimum idle duration since the limit-stopped turn ended before treating the prompt cache as expired. */
export const CONTINUE_COLD_CACHE_IDLE_MS = 10 * MINUTE

/** Minimum context size (tokens) at which an expired prompt cache pauses automatic continue after a limit reset. */
export const CONTINUE_COLD_CACHE_MIN_CONTEXT_TOKENS = 150_000

/** Minimum spacing between scheduled limit-reset continuations for sessions sharing the same agent. */
export const CONTINUE_STAGGER_MS = 5_000

/** Default maximum concurrent sessions auto-resumed at once after an app update restart. */
export const DEFAULT_UPDATE_AUTO_RESUME_CONCURRENCY = 2

/** What a Routine card's notification says the agent wants, by the card's action. */
export const ROUTINE_ATTENTION = {
  create: 'attention.routineCreate',
  update: 'attention.routineUpdate',
  delete: 'attention.routineDelete',
  run: 'attention.routineRun',
} as const satisfies Record<RoutineAction, HostKey>

export const BOT_ATTENTION: Record<BotChangeAction, HostKey> = {
  create: 'attention.botCreate',
  update: 'attention.botUpdate',
  delete: 'attention.botDelete',
  role_edit: 'attention.botRoleEdit',
}

/** The window that stopped a turn, as its summary names it. */
export const MAX_LIMIT_AUTO_SWITCHES = 8

export const CONNECTED: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'auth_required',
  'ready',
  'running',
  'awaiting_permission',
])

export const WORKING_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])

// An agent in one of these needs the user before it can answer anything.
export const UNUSABLE_STATES: ReadonlySet<AgentStatus['state']> = new Set([
  'not-installed',
  'node-missing',
  'node-outdated',
])
