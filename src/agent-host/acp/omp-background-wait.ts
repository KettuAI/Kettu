// Tracks OMP (`omp acp`) background async jobs (`bash` / `eval` / `task`) and detects when the
// main model has finished replying while OMP holds `session/prompt` open to deliver `async-result`.
//
// Over ACP, OMP reports backgrounded jobs via `rawOutput.details.async` on `tool_call_update`
// frames (`state`: `running` while active, and `completed` / `failed` / `cancelled` once settled).
// When the assistant finishes its reply (`agent_end`), OMP emits end-of-turn updates
// (`usage_update` when context usage is known, followed by `session_info_update`) and then waits
// in `#waitForAcpPromptIdle` while async jobs remain active.
//
// Once an end-of-turn signal arrives with active background jobs, no active foreground tools, and
// no blocking permission card, waiting past a short grace delay transitions the session into
// `waitingBackground` so streaming stops and the live dock surfaces the running jobs.

import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { BackgroundTaskView } from '@shared/thread'

/** Grace delay (ms) after end-of-turn updates so fast turn completions never flicker. */
export const DEFAULT_OMP_SETTLE_MS = 300

const TITLE_LIMIT = 80
const SUMMARY_LIMIT = 120

export type OmpAsyncState = 'running' | 'completed' | 'failed' | 'cancelled'

export interface OmpAsyncJob {
  jobId: string
  type: string | null
  state: OmpAsyncState
}

/** Why a session left waiting-on-background state. */
export type OmpWaitingExitReason = 'activity' | 'steer' | 'card'

export interface OmpBackgroundWaitOptions {
  /** Grace delay (ms) after end-of-turn updates before marking the session waiting. */
  settleMs?: number
  /** Clock provider, injectable for deterministic tests. */
  now?: () => number
  /** Called whenever a session enters or leaves the waiting-on-background-work state. */
  onWaitingChange: (sessionId: string, waiting: boolean, reason?: OmpWaitingExitReason) => void
  /** Called whenever surfaced background tasks or the active background flag change. */
  onTasksChange?: (sessionId: string, tasks: BackgroundTaskView[], running: boolean) => void
}

interface CallMetadata {
  toolCallId: string
  toolName: string | null
  toolKind: string | null
  title: string | null
  command: string | null
  intent: string | null
  startedAt: number
}

interface TrackedAsyncJob {
  toolCallId: string
  jobId: string
  type: string | null
  kind: BackgroundTaskView['kind']
  title: string
  command: string | null
  status: BackgroundTaskView['status']
  startedAt: number
  endedAt: number | null
  summary: string | null
  /** Surfaced on the session board and live dock once the prompt enters background wait. */
  shownInWait: boolean
}

interface SessionState {
  /** Metadata learned from `tool_call` / `tool_call_update` before or during backgrounding. */
  calls: Map<string, CallMetadata>
  /** Background async jobs the active prompt started or took over, keyed by `toolCallId`. */
  jobs: Map<string, TrackedAsyncJob>
  /** Foreground tool calls currently pending or in progress (excludes backgrounded jobs). */
  activeForegroundTools: Set<string>
  /** Whether the current model step emitted visible thought or reply output after its last tool. */
  sawOutput: boolean
  /** Whether an end-of-turn `usage_update` arrived after activity in the current step. */
  sawEndOfTurnUsage: boolean
  /** Whether any model/tool/steer activity happened since prompt start or last wait entry. */
  hadStepActivity: boolean
  /** Number of open permission or elicitation cards blocking this session. */
  pendingCards: number
  /** Whether this session is currently reported as waiting on background work. */
  waiting: boolean
  /** Whether any tasks have been surfaced to the host during this prompt. */
  hadSurfacedTasks: boolean
  /** Last `running` boolean reported via `onTasksChange` or `enterWaiting`. */
  reportedRunning: boolean
  /** Grace timer scheduled after end-of-turn updates while background jobs run. */
  timer: ReturnType<typeof setTimeout> | null
  /** Incremented whenever activity invalidates pending timers or races a steer call. */
  generation: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function oneLine(text: string, limit: number): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > limit ? `${compact.slice(0, limit - 1)}…` : compact
}

function parseAsyncState(value: unknown): OmpAsyncState | null {
  switch (value) {
    case 'running':
    case 'pending':
    case 'queued':
      return 'running'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'cancelled':
    case 'canceled':
    case 'aborted':
      return 'cancelled'
    default:
      return null
  }
}

/** Extracts OMP's `rawOutput.details.async` background job descriptor from a tool update, if any. */
export function parseOmpAsyncDetails(update: acp.ToolCallUpdate): OmpAsyncJob | null {
  const rawOutput = asRecord(update.rawOutput)
  if (!rawOutput) return null
  const details = asRecord(rawOutput.details)
  if (!details) return null
  const asyncInfo = asRecord(details.async)
  if (!asyncInfo) return null
  const state = parseAsyncState(asyncInfo.state)
  if (state === null) return null
  const jobId = nonEmptyString(asyncInfo.jobId) ?? update.toolCallId
  const type = nonEmptyString(asyncInfo.type)
  return { jobId, type, state }
}

function extractFailureSummary(update: acp.ToolCallUpdate): string | null {
  const rawOutput = asRecord(update.rawOutput)
  const rawError = nonEmptyString(rawOutput?.errorMessage) ?? nonEmptyString(rawOutput?.message)
  if (rawError) return oneLine(rawError.split(/\r?\n/)[0] ?? rawError, SUMMARY_LIMIT)
  for (const item of update.content ?? []) {
    if (item.type === 'content' && item.content.type === 'text') {
      const text = nonEmptyString(item.content.text)
      if (!text) continue
      const firstLine = nonEmptyString(text.split(/\r?\n/).find((line) => line.trim() !== ''))
      if (firstLine) return oneLine(firstLine, SUMMARY_LIMIT)
    }
  }
  const contentBlocks = rawOutput?.content
  if (Array.isArray(contentBlocks)) {
    for (const block of contentBlocks) {
      const rec = asRecord(block)
      if (rec?.type === 'text') {
        const text = nonEmptyString(rec.text)
        if (!text) continue
        const firstLine = nonEmptyString(text.split(/\r?\n/).find((line) => line.trim() !== ''))
        if (firstLine) return oneLine(firstLine, SUMMARY_LIMIT)
      }
    }
  }
  return null
}

function isShellJob(type: string | null, meta: CallMetadata | undefined): boolean {
  if (type === 'bash' || type === 'shell' || type === 'exec') return true
  if (type !== null) return false
  return meta?.toolName === 'bash' || meta?.toolName === 'shell' || meta?.toolName === 'exec'
}

function jobTitle(asyncJob: OmpAsyncJob, meta: CallMetadata | undefined): string {
  if (meta?.intent) return oneLine(meta.intent, TITLE_LIMIT)
  if (meta?.command) return oneLine(meta.command, TITLE_LIMIT)
  if (meta?.title) {
    const firstLine = nonEmptyString(meta.title.split(/\r?\n/).find((line) => line.trim() !== ''))
    if (firstLine) return oneLine(firstLine, TITLE_LIMIT)
  }
  return asyncJob.type ?? asyncJob.jobId
}

function toTaskView(job: TrackedAsyncJob): BackgroundTaskView {
  return {
    id: job.toolCallId,
    kind: job.kind,
    title: job.title,
    ...(job.command ? { command: job.command } : {}),
    status: job.status,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    summary: job.summary,
    entryId: `t:${job.toolCallId}`,
    stopCapability: 'none',
    outputReadable: false,
  }
}

/**
 * Tracks running OMP prompts, their background async jobs, and when the session has finished
 * replying and is held open only waiting for background async jobs to complete.
 */
export class OmpBackgroundWait {
  private readonly states = new Map<string, SessionState>()
  /** Jobs still running when their prompt was stopped, which hold the session's next one open. */
  private readonly carried = new Map<string, Pick<SessionState, 'calls' | 'jobs'>>()
  private readonly settleMs: number
  private readonly now: () => number
  private readonly onWaitingChange: (
    sessionId: string,
    waiting: boolean,
    reason?: OmpWaitingExitReason,
  ) => void
  private readonly onTasksChange:
    ((sessionId: string, tasks: BackgroundTaskView[], running: boolean) => void) | null
  private stopped = false

  constructor(options: OmpBackgroundWaitOptions) {
    this.settleMs = options.settleMs ?? DEFAULT_OMP_SETTLE_MS
    this.now = options.now ?? Date.now
    this.onWaitingChange = options.onWaitingChange
    this.onTasksChange = options.onTasksChange ?? null
  }

  /** Starts tracking a newly sent `session/prompt` turn. */
  onPromptStart(sessionId: string): void {
    if (this.stopped) return
    const previous = this.states.get(sessionId)
    if (previous) this.clearTimer(previous)
    const carried = previous ? this.runningJobsOf(previous) : this.carried.get(sessionId)
    this.carried.delete(sessionId)
    const state: SessionState = {
      calls: carried?.calls ?? new Map(),
      jobs: carried?.jobs ?? new Map(),
      activeForegroundTools: new Set(),
      sawOutput: false,
      sawEndOfTurnUsage: false,
      hadStepActivity: false,
      pendingCards: previous?.pendingCards ?? 0,
      waiting: false,
      hadSurfacedTasks: false,
      reportedRunning: false,
      timer: null,
      generation: (previous?.generation ?? 0) + 1,
    }
    this.states.set(sessionId, state)
  }

  /** Current generation of `sessionId`, to avoid clearing updates that arrived mid-steer. */
  generationOf(sessionId: string): number {
    return this.states.get(sessionId)?.generation ?? 0
  }

  /** Resets active-step state once a follow-up prompt is steered into the open turn. */
  onSteered(sessionId: string, beforeGeneration?: number): void {
    const state = this.states.get(sessionId)
    if (!state) return
    const unchanged = beforeGeneration === undefined || state.generation === beforeGeneration
    if (unchanged) {
      this.clearTimer(state)
      state.generation++
      state.sawOutput = false
      state.sawEndOfTurnUsage = false
      state.hadStepActivity = true
    }
    if (state.waiting) {
      state.waiting = false
      this.onWaitingChange(sessionId, false, 'steer')
    }
  }

  /** Marks that a permission request or elicitation card is blocking this session. */
  onCardStart(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (!state) return
    state.pendingCards++
    this.clearTimer(state)
    state.generation++
    if (state.waiting) {
      state.waiting = false
      this.onWaitingChange(sessionId, false, 'card')
    }
  }

  /** Marks that a permission request or elicitation card settled for this session. */
  onCardEnd(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (!state) return
    state.pendingCards = Math.max(0, state.pendingCards - 1)
  }

  /** Processes a raw ACP `session/update` from OMP. */
  onUpdate(sessionId: string, update: acp.SessionUpdate, replaying: boolean): void {
    if (this.stopped || replaying) return
    const state = this.states.get(sessionId)
    if (!state) {
      if (update.sessionUpdate !== 'tool_call_update') return
      const asyncJob = parseOmpAsyncDetails(update)
      if (asyncJob && asyncJob.state !== 'running') {
        this.carried.get(sessionId)?.jobs.delete(update.toolCallId)
      }
      return
    }

    switch (update.sessionUpdate) {
      case 'agent_thought_chunk':
      case 'agent_message_chunk': {
        if (update.content.type === 'text' && update.content.text === '') return
        this.clearTimer(state)
        state.generation++
        if (state.waiting) {
          state.waiting = false
          this.onWaitingChange(sessionId, false, 'activity')
        }
        state.sawOutput = true
        state.sawEndOfTurnUsage = false
        state.hadStepActivity = true
        return
      }
      case 'tool_call': {
        this.clearTimer(state)
        state.generation++
        if (state.waiting) {
          state.waiting = false
          this.onWaitingChange(sessionId, false, 'activity')
        }
        this.recordCallMeta(state, update)
        const asyncJob = parseOmpAsyncDetails(update)
        if (asyncJob) {
          this.applyAsyncJob(sessionId, state, update, asyncJob, true)
        } else if (update.status !== 'completed' && update.status !== 'failed') {
          state.activeForegroundTools.add(update.toolCallId)
        } else {
          state.activeForegroundTools.delete(update.toolCallId)
        }
        state.sawOutput = false
        state.sawEndOfTurnUsage = false
        state.hadStepActivity = true
        return
      }
      case 'tool_call_update': {
        this.recordCallMeta(state, update)
        const asyncJob = parseOmpAsyncDetails(update)
        if (asyncJob) {
          this.applyAsyncJob(sessionId, state, update, asyncJob, false)
          return
        }
        // Updates for already-tracked background jobs never re-enter foreground work or wake wait.
        if (state.jobs.has(update.toolCallId)) return
        if (update.status === 'pending' || update.status === 'in_progress') {
          this.clearTimer(state)
          state.generation++
          if (state.waiting) {
            state.waiting = false
            this.onWaitingChange(sessionId, false, 'activity')
          }
          state.activeForegroundTools.add(update.toolCallId)
          state.sawOutput = false
          state.sawEndOfTurnUsage = false
          state.hadStepActivity = true
        } else if (update.status === 'completed' || update.status === 'failed') {
          state.activeForegroundTools.delete(update.toolCallId)
          state.hadStepActivity = true
        }
        return
      }
      case 'usage_update': {
        if (!state.hadStepActivity) return
        state.sawEndOfTurnUsage = true
        if (
          state.waiting ||
          state.pendingCards > 0 ||
          state.activeForegroundTools.size > 0 ||
          !this.hasActiveJobs(state)
        ) {
          return
        }
        if (state.timer === null) this.scheduleSettle(sessionId, state)
        return
      }
      case 'session_info_update': {
        if (!state.sawOutput && !state.sawEndOfTurnUsage) return
        if (
          state.waiting ||
          state.pendingCards > 0 ||
          state.activeForegroundTools.size > 0 ||
          !this.hasActiveJobs(state)
        ) {
          return
        }
        if (state.timer === null) this.scheduleSettle(sessionId, state)
        return
      }
    }
  }

  /**
   * Cleans up tracking once the session's `session/prompt` finishes. OMP keeps the background jobs
   * of a stopped prompt running, so with `interrupted` those are kept for the next prompt. They are
   * not surfaced until then, since OMP does not report their end while no prompt runs.
   */
  onPromptEnd(sessionId: string, interrupted = false): void {
    const state = this.states.get(sessionId)
    if (!state) return
    this.clearTimer(state)
    state.generation++
    const shouldClear = state.hadSurfacedTasks || state.reportedRunning
    this.states.delete(sessionId)
    if (interrupted && this.hasActiveJobs(state)) {
      this.carried.set(sessionId, this.runningJobsOf(state))
    }
    if (shouldClear && !this.stopped) {
      this.onTasksChange?.(sessionId, [], false)
    }
  }

  /** Whether this session is currently marked as waiting on background work. */
  isWaiting(sessionId: string): boolean {
    return this.states.get(sessionId)?.waiting === true
  }

  /** Whether this session currently has any unfinished OMP background async jobs. */
  runningOf(sessionId: string): boolean {
    const state = this.states.get(sessionId)
    return state ? this.hasActiveJobs(state) : false
  }

  /** Surfaced background tasks for `sessionId` (exposed on the board and live dock during wait). */
  tasksOf(sessionId: string): BackgroundTaskView[] {
    const state = this.states.get(sessionId)
    return state ? this.tasksFromState(state) : []
  }

  /** Drops all state for a closed or unregistered session. */
  forget(sessionId: string): void {
    this.carried.delete(sessionId)
    const state = this.states.get(sessionId)
    if (!state) return
    this.clearTimer(state)
    state.generation++
    this.states.delete(sessionId)
  }

  /** Stops all timers across every tracked session. */
  stop(): void {
    this.stopped = true
    for (const state of this.states.values()) {
      this.clearTimer(state)
      state.generation++
    }
    this.states.clear()
    this.carried.clear()
  }

  private recordCallMeta(state: SessionState, update: acp.ToolCallUpdate): void {
    const existing = state.calls.get(update.toolCallId)
    const rawName = (update as { name?: unknown }).name
    const toolName = nonEmptyString(rawName) ?? existing?.toolName ?? null
    const toolKind = nonEmptyString(update.kind) ?? existing?.toolKind ?? null
    const title = nonEmptyString(update.title) ?? existing?.title ?? null
    const rawInput = asRecord(update.rawInput)
    const inputCommand = nonEmptyString(rawInput?.command)
    const titleCommand = title?.startsWith('$ ') ? nonEmptyString(title.slice(2)) : null
    const command = inputCommand ?? existing?.command ?? titleCommand ?? null
    const intent = nonEmptyString(asRecord(update._meta)?.intent) ?? existing?.intent ?? null
    state.calls.set(update.toolCallId, {
      toolCallId: update.toolCallId,
      toolName,
      toolKind,
      title,
      command,
      intent,
      startedAt: existing?.startedAt ?? this.now(),
    })
  }

  private applyAsyncJob(
    sessionId: string,
    state: SessionState,
    update: acp.ToolCallUpdate,
    asyncJob: OmpAsyncJob,
    fromToolCall: boolean,
  ): void {
    state.activeForegroundTools.delete(update.toolCallId)
    const existing = state.jobs.get(update.toolCallId)
    const meta = state.calls.get(update.toolCallId)

    if (asyncJob.state === 'running') {
      // A synchronously failed tool call cannot register a live background job.
      if (update.status === 'failed') return
      const kind: BackgroundTaskView['kind'] = isShellJob(asyncJob.type, meta) ? 'shell' : 'other'
      const title = jobTitle(asyncJob, meta)
      const command = kind === 'shell' ? (meta?.command ?? null) : null

      if (!existing) {
        const job: TrackedAsyncJob = {
          toolCallId: update.toolCallId,
          jobId: asyncJob.jobId,
          type: asyncJob.type,
          kind,
          title,
          command,
          status: 'running',
          startedAt: meta?.startedAt ?? this.now(),
          endedAt: null,
          summary: null,
          shownInWait: state.waiting,
        }
        state.jobs.set(update.toolCallId, job)
        if (state.waiting) state.hadSurfacedTasks = true
        if (!fromToolCall && !state.waiting) {
          // The foreground launch call just handed off to the background; wait for the model's
          // post-tool reply before settling into background wait.
          this.clearTimer(state)
          state.generation++
          state.sawOutput = false
          state.sawEndOfTurnUsage = false
          state.hadStepActivity = true
        }
        this.notifyTasksIfChanged(sessionId, state, job.shownInWait)
        return
      }

      const wasRunning = existing.status === 'running'
      const metaChanged =
        existing.title !== title || existing.command !== command || existing.kind !== kind
      existing.jobId = asyncJob.jobId
      existing.type = asyncJob.type ?? existing.type
      existing.kind = kind
      existing.title = title
      existing.command = command
      if (!wasRunning) {
        // A multi-run async call (such as an OMP `task` wake) resumed running.
        existing.status = 'running'
        existing.endedAt = null
        existing.summary = null
        if (state.waiting) {
          existing.shownInWait = true
          state.hadSurfacedTasks = true
        }
        this.notifyTasksIfChanged(sessionId, state, existing.shownInWait)
      } else if (metaChanged && existing.shownInWait) {
        this.notifyTasksIfChanged(sessionId, state, true)
      }
      return
    }

    // Terminal state: `completed` | `failed` | `cancelled`.
    if (!existing) return
    const nextStatus: Exclude<BackgroundTaskView['status'], 'running'> =
      asyncJob.state === 'cancelled' ? 'stopped' : asyncJob.state
    const nextSummary =
      asyncJob.state === 'cancelled'
        ? 'Cancelled'
        : asyncJob.state === 'failed'
          ? extractFailureSummary(update)
          : null
    const changed = existing.status !== nextStatus || existing.summary !== nextSummary
    existing.status = nextStatus
    existing.endedAt = existing.endedAt ?? this.now()
    existing.summary = nextSummary
    if (!this.hasActiveJobs(state) && state.timer) {
      this.clearTimer(state)
      state.generation++
    }
    this.notifyTasksIfChanged(sessionId, state, changed && existing.shownInWait)
  }

  private hasActiveJobs(state: SessionState): boolean {
    for (const job of state.jobs.values()) {
      if (job.status === 'running') return true
    }
    return false
  }

  /** The running jobs of a prompt that is over, not surfaced yet in the next one. */
  private runningJobsOf(state: SessionState): Pick<SessionState, 'calls' | 'jobs'> {
    const calls: SessionState['calls'] = new Map()
    const jobs: SessionState['jobs'] = new Map()
    for (const [toolCallId, job] of state.jobs) {
      if (job.status !== 'running') continue
      jobs.set(toolCallId, { ...job, shownInWait: false })
      const call = state.calls.get(toolCallId)
      if (call) calls.set(toolCallId, call)
    }
    return { calls, jobs }
  }

  private tasksFromState(state: SessionState): BackgroundTaskView[] {
    const out: BackgroundTaskView[] = []
    for (const job of state.jobs.values()) {
      if (job.shownInWait) out.push(toTaskView(job))
    }
    return out
  }

  private notifyTasksIfChanged(
    sessionId: string,
    state: SessionState,
    taskRowChanged: boolean,
  ): void {
    const running = this.hasActiveJobs(state)
    const runningChanged = running !== state.reportedRunning
    if (!taskRowChanged && !runningChanged) return
    state.reportedRunning = running
    this.onTasksChange?.(sessionId, this.tasksFromState(state), running)
  }

  private clearTimer(state: SessionState): void {
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
  }

  private scheduleSettle(sessionId: string, state: SessionState): void {
    this.clearTimer(state)
    const generation = ++state.generation
    state.timer = setTimeout(() => {
      state.timer = null
      this.confirmWaiting(sessionId, state, generation)
    }, this.settleMs)
    state.timer.unref?.()
  }

  private confirmWaiting(sessionId: string, state: SessionState, generation: number): void {
    if (this.stopped || this.states.get(sessionId) !== state || state.generation !== generation) {
      return
    }
    if (
      state.waiting ||
      state.pendingCards > 0 ||
      state.activeForegroundTools.size > 0 ||
      !this.hasActiveJobs(state)
    ) {
      return
    }
    for (const job of state.jobs.values()) {
      if (job.status === 'running') {
        job.shownInWait = true
        state.hadSurfacedTasks = true
      }
    }
    state.reportedRunning = true
    state.waiting = true
    state.hadStepActivity = false
    state.sawEndOfTurnUsage = false
    this.onWaitingChange(sessionId, true)
  }
}
