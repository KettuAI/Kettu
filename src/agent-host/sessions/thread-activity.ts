// Whether a turn is moving, read from its thread and patches.

import type { Patch, SessionView, ThreadEntry, ThreadState, TurnWaitState } from '@shared/thread'
import { harnessOf } from '@shared/thread'
import type { MapperEffect } from '../session-updates'

/** Thread entry kinds that are external records or passive notices rather than output of a running turn. */
const NON_TURN_OUTPUT_KINDS: ReadonlySet<ThreadEntry['kind']> = new Set([
  'turn_end',
  'git',
  'task_delivery',
  'remote_delegation',
  'takeover',
  'session_message',
  'notice',
])

/** 计入回合真实流式/工具活动的条目类型（排除用户消息、被动通知卡片与会话元信息）。 */
const TURN_STREAM_ACTIVITY_ENTRY_KINDS = new Set<ThreadEntry['kind']>([
  'agent',
  'thought',
  'tool',
  'plan',
  'compaction',
  'subagent',
  'session_started',
  'artifact',
  'genui',
  'decision',
  'problem_report',
  'bot_handoff',
])

/** 仅由当前会话自身 MCP 工具主动发起的交互卡片条目类型，命中时视为本轮存在真实活动。 */
export const INTERACTIVE_MCP_ACTIVITY_ENTRY_KINDS = new Set<ThreadEntry['kind']>([
  'artifact',
  'genui',
  'decision',
  'browser_origin',
  'control_ask',
  'device_access',
  'surface_access',
  'computer_app',
  'computer_setup',
  'file_access',
  'problem_report',
  'market_publish',
  'settings_change',
  'routine_change',
  'mcp_change',
  'extension_change',
  'bot_target_access',
  'bot_change',
  'bot_ssh_access',
  'ssh_access',
  'ssh_exec',
])

/** 判断一条非 pending 的用量更新是否带来了真实的 token 进展，避免重复元信息掩盖静默卡死。 */
export function usageProgressed(
  before: SessionView['usage'],
  after: SessionView['usage'],
): boolean {
  if (!after || after.pending) return false
  const hasRealCount =
    after.used > 0 || (after.tokens?.input ?? 0) > 0 || (after.tokens?.output ?? 0) > 0
  if (!hasRealCount) return false
  if (!before || before.pending) return true
  return (
    after.used !== before.used ||
    after.tokens?.input !== before.tokens?.input ||
    after.tokens?.output !== before.tokens?.output ||
    after.cache?.lastRequestAt !== before.cache?.lastRequestAt
  )
}

/** Whether two optional `TurnWaitState` snapshots carry identical visible fields. */
export function sameTurnWait(
  a: TurnWaitState | null | undefined,
  b: TurnWaitState | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.since === b.since &&
    a.responded === b.responded &&
    a.attempt === b.attempt &&
    a.maxAttempts === b.maxAttempts &&
    a.error === b.error &&
    a.nextRetryAt === b.nextRetryAt
  )
}

const MODEL_WAIT_ENTRY_LOOKBACK = 64

/**
 * Whether the thread tail currently holds an active tool call, in-progress compaction, or
 * blocking user-interaction card that explains silence without waiting on the model.
 */
export function hasBlockingThreadEntryForModelWait(thread: ThreadState): boolean {
  const { order, byId } = thread
  for (let i = order.length - 1; i >= Math.max(0, order.length - MODEL_WAIT_ENTRY_LOOKBACK); i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    if (entry.kind === 'tool') {
      if (entry.status === 'pending' || entry.status === 'in_progress') return true
      continue
    }
    if (entry.kind === 'compaction' && entry.status === 'in_progress') return true
    if (entry.kind === 'control_ask' && entry.outcome === null) return true
    if (entry.kind === 'genui' && entry.status === 'waiting') return true
    if (entry.kind === 'decision' && entry.blocking && entry.status === 'waiting') return true
    if (entry.kind === 'file_access' && entry.source === 'tool' && entry.outcome === null) {
      return true
    }
    if (entry.kind === 'user' || entry.kind === 'turn_end') break
  }
  return false
}

/** Live turn activity snapshot for a local `bot_work` session used by stall/inactivity monitoring. */
export interface BotWorkActivitySnapshot {
  /** Whether the session currently has an active, un-ended running turn. */
  running: boolean
  /** Latest substantive output, tool, or prompt-dispatch timestamp in the active turn. */
  lastActivityAt: number
  /** Entry id of the latest user entry (prompt or steered follow-up) bounding the current segment. */
  segmentEntryId: string | null
  /** Whether the current segment emitted a final non-empty assistant reply with no later tool call. */
  hasFinalReply: boolean
  /** Whether the current segment has an active foreground tool call or in-progress compaction. */
  hasActiveForegroundTool: boolean
  /** Whether the session is legitimately waiting on user input, permissions, interruptible wait, or subagents. */
  hasBlockingWait: boolean
  /** Whether the harness reported the open prompt as idle waiting on background work. */
  waitingBackground: boolean
  /** Titles or commands of running non-daemon background tasks currently tracked on the session. */
  lingeringBackgroundTasks: string[]
}

/**
 * Pure inspection of a thread's current reply segment for post-reply stall detection.
 * Distinguishes active foreground tools (which must never false-alarm) from tracked backgrounded
 * commands and post-tool final replies (which stay `running` when a non-daemon task lingers).
 */
export function inspectThreadWorkActivity(
  thread: Pick<ThreadState, 'order' | 'byId' | 'session'>,
  options?: {
    hasRuntimeBlockingWait?: boolean
  },
): Pick<
  BotWorkActivitySnapshot,
  | 'segmentEntryId'
  | 'hasFinalReply'
  | 'hasActiveForegroundTool'
  | 'hasBlockingWait'
  | 'waitingBackground'
  | 'lingeringBackgroundTasks'
> {
  const waitingBackground = thread.session.waitingBackground === true
  const backgroundToolEntryIds = new Set<string>()
  const lingeringBackgroundTasks: string[] = []
  for (const task of thread.session.background ?? []) {
    if (task.entryId) backgroundToolEntryIds.add(task.entryId)
    if (task.status === 'running' && task.daemon !== true) {
      const label = task.title?.trim() || task.command?.trim() || task.id
      if (label) lingeringBackgroundTasks.push(label)
    }
  }

  let segmentStart = 0
  let segmentEntryId: string | null = null
  for (let i = thread.order.length - 1; i >= 0; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind === 'user') {
      segmentStart = i + 1
      segmentEntryId = entry.id
      break
    }
  }

  let hasFinalReply = false
  let hasActiveForegroundTool = false
  let hasBlockingThreadCard = false
  for (let i = segmentStart; i < thread.order.length; i++) {
    const entry = thread.byId[thread.order[i]!]
    if (!entry) continue
    if (entry.kind === 'compaction' && entry.status === 'in_progress') {
      hasActiveForegroundTool = true
      hasFinalReply = false
      continue
    }
    if (
      (entry.kind === 'control_ask' && entry.outcome === null) ||
      (entry.kind === 'genui' && entry.status === 'waiting') ||
      (entry.kind === 'decision' && entry.blocking && entry.status === 'waiting') ||
      (entry.kind === 'file_access' && entry.source === 'tool' && entry.outcome === null)
    ) {
      hasBlockingThreadCard = true
      continue
    }
    if (entry.kind === 'tool') {
      const isTrackedBackground = backgroundToolEntryIds.has(entry.id)
      hasFinalReply = false
      if (
        (entry.status === 'pending' || entry.status === 'in_progress') &&
        !isTrackedBackground &&
        !waitingBackground
      ) {
        hasActiveForegroundTool = true
      }
      continue
    }
    if (entry.kind === 'agent') {
      if (entry.markdown.trim() !== '' || entry.attachments.length > 0) {
        hasFinalReply = true
      }
    }
  }
  if (hasActiveForegroundTool) hasFinalReply = false

  return {
    segmentEntryId,
    hasFinalReply,
    hasActiveForegroundTool,
    hasBlockingWait:
      options?.hasRuntimeBlockingWait === true ||
      thread.session.status === 'awaiting_permission' ||
      hasBlockingThreadCard,
    waitingBackground,
    lingeringBackgroundTasks,
  }
}

/**
 * 判断一批代理输出是否包含真实流式响应、思考增量、工具调用/输出、请求用量或后台执行进展。
 * 故意忽略无进展的 `session.update`（如 commands/config/title）与普通 `notice`，避免元信息掩盖彻底静默卡死。
 */
export function hasTurnStreamActivity(
  thread: Pick<ThreadState, 'byId'>,
  patches: readonly Patch[],
  effects: readonly MapperEffect[],
  turnEntryId?: string | null,
): boolean {
  let start = 0
  if (turnEntryId) {
    // When history is prepended ahead of the active turn's user entry in the same batch,
    // only patches after that re-added user entry belong to this turn.
    for (let i = patches.length - 1; i >= 0; i--) {
      const patch = patches[i]!
      if (patch.op === 'entry.add' && patch.entry.id === turnEntryId) {
        start = i + 1
        break
      }
    }
  }
  for (let i = start; i < patches.length; i++) {
    const patch = patches[i]!
    if (patch.op === 'entry.add') {
      if (TURN_STREAM_ACTIVITY_ENTRY_KINDS.has(patch.entry.kind)) return true
    } else if (patch.op === 'entry.appendText' && patch.text !== '') {
      const kind = thread.byId[patch.id]?.kind
      if (kind === 'agent' || kind === 'thought') return true
    } else if (patch.op === 'entry.appendOutput' && patch.text !== '') {
      if (thread.byId[patch.id]?.kind === 'tool') return true
    } else if (patch.op === 'entry.update') {
      const kind = thread.byId[patch.id]?.kind
      if (kind !== undefined && TURN_STREAM_ACTIVITY_ENTRY_KINDS.has(kind)) return true
    }
  }
  for (const effect of effects) {
    switch (effect.kind) {
      case 'tool':
      case 'subagent':
      case 'artifactWrite':
      case 'agentTurn':
      case 'background':
      case 'request':
      case 'contextRefresh':
        return true
      case 'backgroundRunning':
        if (effect.running) return true
        break
      case 'tasks':
        if (effect.tasks.length > 0) return true
        break
      case 'scheduled':
        if (effect.jobs > 0) return true
        break
      case 'waitingBackground':
        if (effect.waiting) return true
        break
      case 'interruptibleWait':
        if (effect.active) return true
        break
      case 'thinking':
        if (effect.heard) return true
        break
      default:
        break
    }
  }
  return false
}

/** Whether a patch applied during a turn adds visible output, work, or steered input to it. */
export function isTurnOutputPatch(thread: ThreadState, patch: Patch): boolean {
  // agy's compactions show from their start, but are output only once they are done.
  const agy = harnessOf(thread.session.agentId) === 'antigravity'
  if (patch.op === 'entry.add') {
    if (NON_TURN_OUTPUT_KINDS.has(patch.entry.kind)) return false
    if (patch.entry.kind === 'agent') {
      return patch.entry.markdown !== '' || patch.entry.attachments.length > 0
    }
    if (patch.entry.kind === 'thought') return patch.entry.markdown !== ''
    if (agy && patch.entry.kind === 'compaction') return patch.entry.status === 'completed'
    return true
  }
  if (patch.op === 'entry.appendText' && patch.text !== '') {
    const kind = thread.byId[patch.id]?.kind
    return kind === 'agent' || kind === 'thought'
  }
  if (patch.op === 'entry.appendOutput' && patch.text !== '') {
    return thread.byId[patch.id]?.kind === 'tool'
  }
  if (patch.op === 'entry.update') {
    const entry = thread.byId[patch.id]
    if (!entry) return false
    if (entry.kind === 'plan') return true
    if (agy && entry.kind === 'compaction')
      return (patch.changes as { status?: string }).status === 'completed'
    if (entry.kind === 'agent') {
      const changes = patch.changes as Partial<Extract<ThreadEntry, { kind: 'agent' }>>
      return (
        (typeof changes.markdown === 'string' && changes.markdown !== '') ||
        (Array.isArray(changes.attachments) && changes.attachments.length > 0)
      )
    }
  }
  return false
}

/** Whether the agent added no message, thought, tool call or plan after the user entry `entryId`. */
export function agentAddedNothing(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string | null,
): boolean {
  const at = entryId ? thread.order.indexOf(entryId) : -1
  if (at < 0) return false
  return thread.order.slice(at + 1).every((id) => {
    const kind = thread.byId[id]?.kind
    return kind !== 'agent' && kind !== 'thought' && kind !== 'tool' && kind !== 'plan'
  })
}

/**
 * Whether an entry authorizes a session's media lookup for `text`: agent and user text holds it,
 * or a non-delete tool call without carried images names it verbatim in its locations or diffs.
 */
export function entryHolds(entry: ThreadEntry, text: string): boolean {
  if (text === '') return false
  if (entry.kind === 'agent') return entry.markdown.includes(text)
  if (entry.kind === 'user') {
    return entry.content.some((part) => part.type === 'text' && part.text.includes(text))
  }
  if (entry.kind === 'tool' && entry.toolKind !== 'delete') {
    if (entry.content.some((part) => part.type === 'ref' && part.ref.kind === 'image')) {
      return false
    }
    return (
      entry.locations.some((location) => location.path === text) ||
      entry.content.some((part) => part.type === 'diff' && part.path === text)
    )
  }
  return false
}
