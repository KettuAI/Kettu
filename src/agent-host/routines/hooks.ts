// What a routine's run needs of the session that carries it, and what it hears back.

import type { PermissionScope, RoutineRef } from '@shared/routines'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { RoutineTargetLoss } from '@shared/routine-target'
import type {
  AgentId,
  FromSession,
  SessionProviderView,
  StopReason,
  TokenTotals,
} from '@shared/thread'
import type { SessionSummary } from '@shared/agent-host'
import type { BotSessionRef } from '@shared/bots'
import type { RoutineDelivered } from '../sessions/routine-target'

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
  /** A turn of a session a Routine is bound to took that run's prompt; `joined` a running turn. */
  boundTurnStarted?(runId: string, joined: boolean): void
  /** That turn ended, or the agent read the prompt after it did. */
  boundTurnEnded?(runId: string, result: RunTurnResult): void
  /**
   * The turn that took the run's prompt ended before the agent read it, or the prompt went back
   * to the session's queue (`putBack`) to start a turn of its own later.
   */
  boundTurnLeft?(runId: string, putBack: boolean): void
  /** Its session dropped the run's prompt without running it, for `why`. */
  boundDropped?(runId: string, why: RoutineDropReason): void
  /** Whether a run whose prompt waits in a session still wants it sent. */
  isBoundRunActive?(runId: string): boolean
  /** A turn of a session ended, which a run waiting for it may now go into. */
  targetIdle?(sessionId: string): void
  /** A session left the list or was archived; the Routines bound to it turn off. */
  targetGone?(sessionId: string, reason: 'deleted' | 'archived'): void
}

/**
 * Why a session dropped a run's prompt: no mode of its agent is narrow enough, the switch to one
 * failed, or its agent could not be reached to list them.
 */
export type RoutineDropReason = 'tooWide' | 'notLowered' | 'notAttached'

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

/** A session as a Routine bound to it sees it. */
export interface RoutineTargetInfo {
  title: string
  agentId: AgentId
  /** The model its last turn ran on, as far as the session knows it. */
  model: string | null
  projectPath: string
  /** The Bot whose private chat it is. */
  botId?: string
  /** Why it takes no run now; null when it does. */
  refusal: RoutineTargetLoss | null
}

/** What the routines manager needs of the sessions manager. */
export interface RoutineSessions {
  /**
   * Sends a bound run's prompt into the session, as `sendFromRoutine` does; rejects when the
   * session cannot take it. Absent where sessions take none, as in older tests.
   */
  sendToTarget?(
    sessionId: string,
    text: string,
    from: FromSession,
    steer: boolean,
  ): Promise<RoutineDelivered>
  /** The session a Routine is bound to; null when it is not in the list. */
  target?(sessionId: string): RoutineTargetInfo | null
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
