// What a routine's run needs of the session that carries it, and what it hears back.

import type { PermissionScope, RoutineRef } from '@shared/routines'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { AgentId, SessionProviderView, StopReason, TokenTotals } from '@shared/thread'
import type { SessionSummary } from '@shared/agent-host'
import type { BotSessionRef } from '@shared/bots'

/** How a run's first turn ended, as the session reports it. */
export interface RunTurnResult {
  /** null when the turn failed before a stop reason. */
  stopReason: StopReason | null
  error: { message: string; detail?: string } | null
  output: string | null // the turn's answer, up to 64 KB
  usage: TokenTotals | null // the turn's token counts
  changedFiles: string[] // the locations of its edits, relative to the project
  /** True when `allowSubsessions` routine turn ended while `report: true` child work stays open. */
  openChildWork?: boolean
}

/** What the routines manager hears of the sessions its runs use. */
export interface RoutineSessionHooks {
  /** The run's session exists, before anything is sent. */
  sessionCreated(sessionId: string, routine: RoutineRef): void
  /** A turn of the run started. */
  turnStarted(sessionId: string): void
  /** A permission request waits in it, or the last one was answered; `title` names the tool. */
  waiting(sessionId: string, waiting: boolean, title?: string): void
  /** A turn ended; an `allowSubsessions` run may stay active waiting on `report: true` children. */
  turnEnded(sessionId: string, result: RunTurnResult): void
  /** Child work settled without waking a new turn (e.g. dropped report); recheck if run can end. */
  childWorkSettled?(sessionId: string): void
  /** The run's session was archived while active. */
  sessionArchived?(sessionId: string): void
  /** Whether the session still belongs to an active unfinished routine run. */
  isRunActive?(sessionId: string): boolean
  /** The session left the index: its run keeps the record without it. */
  sessionGone(sessionId: string): void
  /** The routine's current name; null once it is deleted. */
  routineName?(routineId: string): string | null
}

/** The hooks are set once the routines manager exists, after the sessions manager. */
export interface RoutineSessionHooksRef {
  current: RoutineSessionHooks | null
}

export interface RoutineSessionStart {
  agentId: AgentId
  projectPath: string // an existing folder: the routine's project or its scratch folder
  options: Record<string, string | boolean>
  /** Optional explicit model provider override (or null for official). */
  provider?: SessionProviderView | null
  prompt: string
  /** The session's title; absent leaves it to the prompt and the agent. */
  title?: string
  routine: RoutineRef
  /** A session that came through a channel made, changed or ran the routine. */
  startedOutside?: boolean
  /** What the run may do without asking. */
  scope: PermissionScope
  /** 允许本次运行在项目目录外只读与搜索的额外文件夹路径。 */
  readRoots?: readonly string[]
  /** The mode its level names for the agent; null when the agent offers no modes. */
  mode: string | null
  /** Optional explicit 4-tier permission mode overriding the legacy scope asking lock. */
  permissionMode?: WorkflowPermissionMode | null
  /** Whether this routine run is permitted to spawn sub-sessions via `start_session`. */
  allowSubsessions?: boolean
  /** Whether a write-capable Bot routine run should start in an isolated Git worktree. */
  worktree?: boolean
  /** Short routine title used for the worktree branch slug when `worktree` is enabled. */
  worktreeText?: string
  /** Set false for Bot workspace or extra-folder routine runs so they are never added as projects. */
  registerProject?: boolean
  /** The Bot the run works for, so it gets the Bot's memory and grants. */
  bot?: BotSessionRef
  /** Aborted if the routine run is cancelled, timed out, or deleted before its first prompt runs. */
  signal?: AbortSignal
}

/** What the routines manager needs of the sessions manager. */
export interface RoutineSessions {
  createRun(params: RoutineSessionStart): Promise<SessionSummary>
  cancel(sessionId: string): Promise<void>
  delete(sessionId: string): Promise<void>
  has(sessionId: string): boolean
  /** What is known right now to keep a run's session from being deleted by itself, or null. */
  runHold(sessionId: string): string | null
  /** As `runHold`, after a look at its messages, its worktree and its terminals. */
  settledRunHold(sessionId: string): Promise<string | null>
  /** Not in the session list, but perhaps one of its entries that did not read. */
  isUnreadable?(sessionId: string): boolean
  /** Whether a client shows the session now, so a run that ends there is seen as it ends. */
  inFront?(sessionId: string): boolean
  /** Whether the session still has open `report: true` child sessions or pending completion reports. */
  hasOpenChildSessions?(sessionId: string): boolean
  summary(sessionId: string): SessionSummary | null
}
