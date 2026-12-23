// What a session's running turn is doing now, read from its latest entries: the thread's
// nine dots act it out, and the agent host carries it in the session's summary.

import type { Patch, ThreadState, ToolEntry, ToolKind, TurnWaitState } from './thread'

/**
 * What the agent is doing now in its running turn. For a tool call's work, `count` is how many
 * such calls run at once; it is 1 otherwise.
 */
export interface TurnPhase {
  phase:
    | 'thinking'
    | 'execute'
    | 'read'
    | 'search'
    | 'fetch'
    | 'edit'
    | 'writing'
    | 'compacting'
    | 'approval'
    | 'question'
    | 'waiting_background'
    | 'waiting_model'
    | 'working'
  count: number
}

const TOOL_PHASES: Partial<Record<ToolKind, TurnPhase['phase']>> = {
  execute: 'execute',
  read: 'read',
  search: 'search',
  fetch: 'fetch',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
}

const WORKING: TurnPhase = { phase: 'working', count: 1 }

// Entries that carry no output of their own, so the phase comes from what is before them.
const QUIET = new Set([
  'plan',
  'notice',
  'git',
  'artifact',
  'subagent',
  'session_started',
  'memory',
  'control_ask',
  'control_note',
  'task_delivery',
  'plugin_denial',
  'plugin_approval',
  'remote_delegation',
  'ssh_alert',
])

// The phase is read on every streamed chunk, so a long run of tool calls is read no further back.
const LOOKBACK = 64

/**
 * The phase, from the turn's latest entries: a thought or a message of the agent that streams, or
 * the latest of the tool calls at the end that still runs. Finished tool calls at the end are
 * work between steps.
 */
export function turnPhase(state: ThreadState | null | undefined): TurnPhase {
  if (!state) return WORKING
  if (state.session.status === 'awaiting_permission') {
    return { phase: awaitsAnswer(state) ? 'question' : 'approval', count: 1 }
  }
  if (state.session.waitingBackground) {
    return { phase: 'waiting_background', count: 1 }
  }
  const modelWait = state.session.status === 'running' ? (state.session.modelWait ?? null) : null
  const waitingModel: TurnPhase | null = modelWait
    ? { phase: 'waiting_model', count: modelWait.attempt ?? 1 }
    : null
  // A thought whose text is hidden has no entry, only its estimate. Going silent outranks it.
  const quiet: TurnPhase | null =
    waitingModel ?? (estimatesThought(state) ? { phase: 'thinking', count: 1 } : null)
  const { order, byId } = state
  const running: ToolEntry[] = []
  let tools = false
  for (let i = order.length - 1; i >= Math.max(0, order.length - LOOKBACK); i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    if (entry.kind === 'tool') {
      tools = true
      if (entry.status === 'pending' || entry.status === 'in_progress') running.push(entry)
      continue
    }
    // A subagent's card after the message: the agent waits on it rather than writes.
    if (entry.kind === 'subagent' && !tools) return quiet ?? WORKING
    // A pending control request waits for the user instead of continuing an earlier writing phase.
    if (entry.kind === 'control_ask' && entry.outcome === null && !tools) return WORKING
    // A blocking GenUI card waits for the user instead of continuing an earlier writing phase.
    if (entry.kind === 'genui' && entry.status === 'waiting' && !tools) return WORKING
    if (entry.kind === 'decision' && entry.blocking && entry.status === 'waiting' && !tools) {
      return WORKING
    }
    if (
      entry.kind === 'file_access' &&
      entry.source === 'tool' &&
      entry.outcome === null &&
      !tools
    ) {
      return WORKING
    }
    if (
      QUIET.has(entry.kind) ||
      entry.kind === 'genui' ||
      entry.kind === 'decision' ||
      entry.kind === 'file_access'
    ) {
      continue
    }
    if (tools) break
    if (entry.kind === 'compaction' && entry.status === 'in_progress') {
      return { phase: 'compacting', count: 1 }
    }
    if (quiet) return quiet
    if (entry.kind === 'thought') return entry.streaming ? { phase: 'thinking', count: 1 } : WORKING
    if (entry.kind === 'agent') return entry.streaming ? { phase: 'writing', count: 1 } : WORKING
    // The turn's own message, or anything that ends a step.
    return WORKING
  }
  const phase = running[0] && TOOL_PHASES[running[0].toolKind]
  if (phase) {
    return { phase, count: running.filter((tool) => TOOL_PHASES[tool.toolKind] === phase).length }
  }
  if (running.length > 0) return WORKING
  return quiet ?? WORKING
}

function estimatesThought({ session }: ThreadState): boolean {
  return session.status === 'running' && (session.thinkingTokens ?? null) !== null
}

/** What a `waiting_model` phase says, on every surface that names it. */
export type ModelWaitKind = 'waiting' | 'preparing' | 'retrying'

/**
 * Whether the quiet turn retries, prepares its next step after a thought or reply, or still waits
 * for the first output of a response.
 */
export function modelWaitKind(wait: TurnWaitState | null | undefined): ModelWaitKind {
  if (wait?.attempt !== undefined) return 'retrying'
  return wait?.responded ? 'preparing' : 'waiting'
}

/** A step of the model's response: a thought or text it wrote, or work that a new response follows. */
export type ResponseStep = 'output' | 'work'

// Entries whose changes say nothing of where the response stands.
const ASIDE = new Set(['notice', 'git', 'turn_end'])

/**
 * The latest step `patches` carry, given the thread after them: `output` for a thought, which some
 * agents keep empty, or reply text, `work` for a tool call or anything else in the turn, null when
 * neither moved.
 */
export function latestResponseStep(
  thread: Pick<ThreadState, 'byId'>,
  patches: readonly Patch[],
): ResponseStep | null {
  for (let i = patches.length - 1; i >= 0; i--) {
    const patch = patches[i]!
    if (patch.op === 'entry.appendOutput') return 'work'
    let text: string | undefined
    let id: string
    if (patch.op === 'entry.add') {
      id = patch.entry.id
      if (patch.entry.kind === 'thought') return 'output'
      text = patch.entry.kind === 'agent' ? patch.entry.markdown : undefined
    } else if (patch.op === 'entry.appendText') {
      id = patch.id
      text = patch.text
    } else if (patch.op === 'entry.update') {
      id = patch.id
      text =
        'markdown' in patch.changes && typeof patch.changes.markdown === 'string'
          ? patch.changes.markdown
          : undefined
    } else {
      continue
    }
    const kind = patch.op === 'entry.add' ? patch.entry.kind : thread.byId[id]?.kind
    if (kind === undefined || ASIDE.has(kind)) continue
    if (kind !== 'agent' && kind !== 'thought') return 'work'
    if (text) return 'output'
  }
  return null
}

/**
 * The streaming agent message that currently owns the turn's `writing` phase, or null when another
 * phase owns the turn. Shares `turnPhase`'s quiet-entry and boundary rules so an active running
 * turn reports `phase === 'writing'` if and only if a streaming agent entry carries it.
 */
export function writingEntryId(state: ThreadState | null | undefined): string | null {
  if (!state) return null
  if (
    state.session.status !== 'running' ||
    state.session.waitingBackground ||
    state.session.modelWait != null ||
    estimatesThought(state)
  ) {
    return null
  }
  const { order, byId } = state
  for (let i = order.length - 1; i >= Math.max(0, order.length - LOOKBACK); i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    // A subagent's card after the message: the agent waits on it rather than writes.
    if (entry.kind === 'subagent') return null
    // A pending control request waits for the user, so TurnStatus owns the indicator.
    if (entry.kind === 'control_ask' && entry.outcome === null) return null
    // A blocking GenUI card waits for the user, so TurnStatus owns the indicator.
    if (entry.kind === 'genui' && entry.status === 'waiting') return null
    if (entry.kind === 'decision' && entry.blocking && entry.status === 'waiting') return null
    if (entry.kind === 'file_access' && entry.source === 'tool' && entry.outcome === null) {
      return null
    }
    if (
      QUIET.has(entry.kind) ||
      entry.kind === 'genui' ||
      entry.kind === 'decision' ||
      entry.kind === 'file_access'
    ) {
      continue
    }
    return entry.kind === 'agent' && entry.streaming ? entry.id : null
  }
  return null
}

/**
 * Whether what the session waits on is a question to answer, not a permission, a plan or an MCP
 * server's request to decide: every pending request is one, as the thread's cards tell them apart.
 */
export function awaitsAnswer(state: ThreadState | null | undefined): boolean {
  if (!state) return false
  const { order, byId } = state
  let asked = false
  for (let i = order.length - 1; i >= Math.max(0, order.length - LOOKBACK); i--) {
    const entry = byId[order[i]!]
    if (entry?.kind === 'genui' && entry.status === 'waiting') {
      asked = true
      continue
    }
    if (entry?.kind === 'decision' && entry.blocking && entry.status === 'waiting') {
      asked = true
      continue
    }
    if (entry?.kind !== 'tool' || !entry.permission) continue
    const { plan, elicitation, questions } = entry.permission
    if (plan || elicitation || (!questions && entry.question === undefined)) return false
    asked = true
  }
  return asked
}

/**
 * Silence window (ms) before a streaming agent reply with no incoming prose yields its `writing`
 * mark back to `TurnStatus` (`working`), avoiding a frozen-looking UI while the model generates
 * large tool-call arguments.
 */
export const WRITING_STALL_MS = 6_000

/**
 * Per-session prose activity for the currently streaming agent reply. Held ephemerally by the
 * renderer without mutating persisted thread data or wire protocol.
 */
export interface WritingActivity {
  /** Agent entry id currently owning the raw `writing` phase (`writingEntryId(state)`). */
  readonly entryId: string
  /** Monotonic timestamp (ms) when `entryId` started streaming or last received non-empty prose. */
  readonly lastTextAt: number
  /** Observed markdown length at the latest state, used to detect growth across snapshot resyncs. */
  readonly markdownLength: number
  /** True when a `plan` entry was added or updated after the latest prose text on `entryId`. */
  readonly planUpdatedAfterText: boolean
}

function hasPlanAfter(state: ThreadState, entryId: string): boolean {
  const { order, byId } = state
  for (let i = order.length - 1; i >= Math.max(0, order.length - LOOKBACK); i--) {
    const id = order[i]!
    if (id === entryId) return false
    if (byId[id]?.kind === 'plan') return true
  }
  return false
}

function isPlanEntryId(
  id: string,
  prevState: ThreadState | null | undefined,
  nextState: ThreadState | null | undefined,
): boolean {
  return nextState?.byId[id]?.kind === 'plan' || prevState?.byId[id]?.kind === 'plan'
}

/**
 * Whether the tracked streaming reply should yield the turn indicator to `TurnStatus` (`working`):
 * either a `plan` update arrived after its last prose chunk, or no new prose arrived for at least
 * `thresholdMs`.
 */
export function isWritingStalled(
  activity: WritingActivity | null | undefined,
  now: number,
  thresholdMs = WRITING_STALL_MS,
): boolean {
  if (!activity) return false
  if (activity.planUpdatedAfterText) return true
  return now - activity.lastTextAt >= thresholdMs
}

/**
 * Milliseconds remaining until `activity` reaches the silence stall threshold, `0` when already
 * past the threshold, or `null` when no silence timer is needed (not writing or already stalled by
 * a `plan` update).
 */
export function writingStallDelayMs(
  activity: WritingActivity | null | undefined,
  now: number,
  thresholdMs = WRITING_STALL_MS,
): number | null {
  if (!activity || activity.planUpdatedAfterText) return null
  const elapsed = Math.max(0, now - activity.lastTextAt)
  const remaining = thresholdMs - elapsed
  return remaining > 0 ? remaining : 0
}

/**
 * Reconciles writing activity against a full thread snapshot (initial open, reconnect, or
 * `thread.reset`). Preserves the prior timer/plan state when the same streaming entry resyncs with
 * unchanged markdown so resyncs never cause a 6-second flicker.
 */
export function syncWritingActivitySnapshot(
  prev: WritingActivity | null | undefined,
  state: ThreadState | null | undefined,
  now: number,
): WritingActivity | null {
  const activeId = writingEntryId(state)
  if (!activeId || !state) return null
  const entry = state.byId[activeId]
  const markdownLength = entry?.kind === 'agent' ? entry.markdown.length : 0
  if (prev && prev.entryId === activeId) {
    if (markdownLength !== prev.markdownLength && markdownLength > 0) {
      return {
        entryId: activeId,
        lastTextAt: now,
        markdownLength,
        planUpdatedAfterText: false,
      }
    }
    return prev
  }
  return {
    entryId: activeId,
    lastTextAt: now,
    markdownLength,
    planUpdatedAfterText: hasPlanAfter(state, activeId),
  }
}

/**
 * Advances writing activity across one applied patch batch in patch order:
 * - non-empty prose on the active writing entry refreshes `lastTextAt` and clears any stall;
 * - a `plan` add/update marks `planUpdatedAfterText` so the UI yields immediately to `TurnStatus`;
 * - non-prose patches (such as token usage updates or other entries) leave the silence clock intact.
 */
export function advanceWritingActivity(
  prev: WritingActivity | null | undefined,
  prevState: ThreadState | null | undefined,
  nextState: ThreadState | null | undefined,
  patches: readonly Patch[],
  now: number,
): WritingActivity | null {
  let lastReset = -1
  for (let i = patches.length - 1; i >= 0; i--) {
    if (patches[i]!.op === 'thread.reset') {
      lastReset = i
      break
    }
  }
  if (lastReset >= 0 && lastReset === patches.length - 1) {
    return syncWritingActivitySnapshot(prev, nextState, now)
  }

  const activeId = writingEntryId(nextState)
  if (!activeId || !nextState) return null
  const nextEntry = nextState.byId[activeId]
  const markdownLength = nextEntry?.kind === 'agent' ? nextEntry.markdown.length : 0

  const start = lastReset >= 0 ? lastReset + 1 : 0
  const sameEntry = lastReset < 0 && prev?.entryId === activeId
  let lastTextAt = sameEntry ? prev.lastTextAt : now
  let planUpdatedAfterText = sameEntry ? prev.planUpdatedAfterText : false
  const prevEntry = lastReset < 0 ? prevState?.byId[activeId] : undefined
  let seenMarkdown = prevEntry?.kind === 'agent' ? prevEntry.markdown : ''

  for (let i = start; i < patches.length; i++) {
    const patch = patches[i]!
    switch (patch.op) {
      case 'entry.add':
        if (patch.entry.id === activeId && patch.entry.kind === 'agent') {
          lastTextAt = now
          planUpdatedAfterText = false
          seenMarkdown = patch.entry.markdown
        } else if (patch.entry.kind === 'plan') {
          planUpdatedAfterText = true
        }
        break
      case 'entry.appendText':
        if (patch.id === activeId && patch.text.length > 0) {
          lastTextAt = now
          planUpdatedAfterText = false
          seenMarkdown += patch.text
        }
        break
      case 'entry.update':
        if (
          patch.id === activeId &&
          'markdown' in patch.changes &&
          typeof patch.changes.markdown === 'string'
        ) {
          if (patch.changes.markdown.length > 0 && patch.changes.markdown !== seenMarkdown) {
            lastTextAt = now
            planUpdatedAfterText = false
          }
          seenMarkdown = patch.changes.markdown
        } else if (isPlanEntryId(patch.id, prevState, nextState)) {
          planUpdatedAfterText = true
        }
        break
      default:
        break
    }
  }

  return {
    entryId: activeId,
    lastTextAt,
    markdownLength,
    planUpdatedAfterText,
  }
}

/**
 * Effective turn phase after applying writing-stall fallback: yields `writing` to `working` when
 * the streaming reply has gone silent or been interleaved by a `plan` update.
 */
export function effectiveTurnPhase(
  state: ThreadState | null | undefined,
  writingStalled: boolean,
): TurnPhase {
  const raw = turnPhase(state)
  if (writingStalled && raw.phase === 'writing') return WORKING
  return raw
}

/**
 * Effective agent entry id owning the inline `writing` indicator, or `null` when writing has
 * stalled and yielded the turn mark to `TurnStatus`.
 */
export function effectiveWritingEntryId(
  state: ThreadState | null | undefined,
  writingStalled: boolean,
): string | null {
  if (writingStalled) return null
  return writingEntryId(state)
}
