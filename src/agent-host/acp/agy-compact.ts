// agy's /compact as the compaction divider every agent gets. agy 1.5.9 compacts without saying
// so over ACP: the turn that sent the command ends with a usage_update and `end_turn`, and no
// compaction update comes in between. Antigravity manages native auto-compaction on its own, so
// Kettu's host-side post-turn threshold `/compact` is opt-in (off by default, separate from idle
// cache-expiry compaction) and only runs when the user explicitly configures a threshold.

import { AGY_AUTO_COMPACT_DEFAULT_PERCENT } from '@shared/auto-compact'
import type { SessionUpdate as V1SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { SessionUpdate as V2SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { Patch, ThreadState } from '@shared/thread'
import type { PromptBlock, SessionTarget } from '../connection'
import {
  addEntry,
  findMessageEntryId,
  lastEntry,
  withoutAhead,
  type MapperContext,
  type MapperOutput,
} from '../session-updates'
import {
  isContextAtLeast,
  isKnownContextUsage,
  type BackgroundCompactOutcome,
  type ContextUsageSample,
} from '../sessions/compact-usage'
import { compareVersions } from '../versions'

export const AGY_COMPACT_VERSION = '1.5.9'

/** Default context-window usage share (%) at which Kettu sends `/compact` after completed agy turns. */
export const AGY_AUTO_COMPACT_THRESHOLD_PERCENT = AGY_AUTO_COMPACT_DEFAULT_PERCENT

/** Minimum clean non-compact turns before retrying after a failed or non-reducing compaction. */
export const AGY_AUTO_COMPACT_RETRY_MIN_TURNS = 3

/** Minimum additional context-window share (%) beyond the last failed/non-reducing baseline to retry. */
export const AGY_AUTO_COMPACT_RETRY_MIN_GROWTH_PERCENT = 5

export interface AgyAutoCompactAttempt {
  /** `cleanTurnCount` when this attempt was triggered. */
  turnCount: number
  /** Observed context `used` tokens for anti-loop comparison, or null while post-compact usage is pending. */
  baselineUsed: number | null
  /** Observed context `size` tokens when this attempt was recorded. */
  baselineSize: number
  outcome: BackgroundCompactOutcome
}

export interface RecordAgyAutoCompactAttemptInput {
  turnCount: number
  outcome: BackgroundCompactOutcome
  preUsage: Pick<ContextUsageSample, 'used' | 'size'> | null
  postUsage: Pick<ContextUsageSample, 'used' | 'size'> | null
  fallbackSize?: number | null
  thresholdPercent?: number | null
}

export interface AgyAutoCompactState {
  /** Monotonic count of clean non-compact turns completed in this live session. */
  cleanTurnCount: number
  /** Armed `cleanTurnCount` eligible for a post-turn threshold compaction check, or null. */
  eligibleTurn: number | null
  /** Most recent compaction attempt that has not yet recovered below threshold. */
  lastAttempt: AgyAutoCompactAttempt | null
}

export interface AgyAutoCompactOptions {
  /** Threshold share (%), or `null` when Kettu's threshold `/compact` trigger is turned off. */
  thresholdPercent?: number | null
  retryMinTurns?: number
  retryMinGrowthPercent?: number
}

export function compactsAgy(version: string | null): boolean {
  return version !== null && compareVersions(version, AGY_COMPACT_VERSION) >= 0
}

/** Whether a prompt opens with agy's /compact, alone or followed by summarization instructions. */
export function sentCompact(prompt: readonly PromptBlock[]): boolean {
  const first = prompt[0]
  return first?.type === 'text' && /^\/compact(?:\s|$)/.test(first.text)
}

/**
 * Classifies a replayed Antigravity user message text (after stripping Kettu's ahead-context)
 * as a bare `/compact` command, a `/compact <instructions>` command, or a normal user message.
 */
export function classifyAgyCompactText(text: string): 'bare' | 'with_args' | null {
  const trimmed = text.trim()
  if (trimmed === '/compact') return 'bare'
  if (/^\/compact\s+\S/.test(trimmed)) return 'with_args'
  return null
}

export type AgyCompactStatus = 'in_progress' | 'completed' | 'failed'

/** The compaction that runs in the thread's last turn, if any. */
function runningCompaction({ order, byId }: ThreadState): string | null {
  const last = order.findLast((id) => ['turn_end', 'compaction'].includes(byId[id]?.kind ?? ''))
  const entry = last === undefined ? undefined : byId[last]
  return entry?.kind === 'compaction' && entry.status === 'in_progress' ? entry.id : null
}

/**
 * The sessions whose `/compact` runs. agy takes up to a minute for it and says nothing meanwhile,
 * so the divider shows as running from when agy took the command until it ends.
 */
export class AgyRunningCompacts {
  /** Each with the timer that shows its divider, or null once that shows. */
  private readonly sessions = new Map<string, ReturnType<typeof setTimeout> | null>()

  constructor(private readonly targets: ReadonlyMap<string, SessionTarget>) {}

  add(sessionId: string): void {
    this.delete(sessionId)
    // A steered command joins the thread right after this, and its divider goes below it.
    const timer = setTimeout(() => {
      this.sessions.set(sessionId, null)
      this.show(sessionId, 'in_progress')
    }, 0)
    this.sessions.set(sessionId, timer)
  }

  /** Gives the running divider this status. `add` is false when the host may have ended it. */
  show(sessionId: string, status: AgyCompactStatus, add = true): void {
    const target = this.targets.get(sessionId)
    const output = target && createAgyCompactionOutput(target.context(), status, add)
    if (output?.patches.length) target?.apply(output)
  }

  /** Forgets the session's command, if it has one, and says whether its divider shows yet. */
  delete(sessionId: string): 'shown' | 'hidden' | false {
    const timer = this.sessions.get(sessionId)
    if (timer) clearTimeout(timer)
    return this.sessions.delete(sessionId) && (timer ? 'hidden' : 'shown')
  }

  clear(): void {
    for (const sessionId of [...this.sessions.keys()]) this.delete(sessionId)
  }
}

/** Sets the running compaction's status, or adds one if `add`. Completing it leaves usage pending. */
export function createAgyCompactionOutput(
  ctx: MapperContext,
  status: AgyCompactStatus = 'completed',
  add = true,
): MapperOutput {
  const out: MapperOutput = { patches: [], effects: [] }
  const running = runningCompaction(ctx.thread)
  if (running === null ? !add : status === 'in_progress') return out
  if (running !== null) out.patches.push({ op: 'entry.update', id: running, changes: { status } })
  else addEntry(ctx, out, { kind: 'compaction', id: `c:${ctx.nextId()}`, status, summary: '' })
  if (status !== 'completed') return out
  const previous = ctx.thread.session.usage
  out.patches.push({
    op: 'session.update',
    changes: {
      context: { key: '', breakdown: null, loading: false, error: null },
      lastRequest: null,
      ...(previous
        ? {
            usage: {
              used: 0,
              size: previous.size,
              cost: previous.cost,
              tokens: previous.tokens,
              pending: true,
            },
          }
        : {}),
    },
  })
  return out
}

/** Rewrites any `session.update` usage patch to pending (`used: 0`) so stale pre-compact replay usage is hidden. */
export function pendingCompactionUsagePatches(patches: readonly Patch[]): Patch[] {
  return patches.map((patch) => {
    if (patch.op !== 'session.update' || !patch.changes.usage) return patch
    const u = patch.changes.usage
    return {
      ...patch,
      changes: {
        ...patch.changes,
        usage: { used: 0, size: u.size, cost: u.cost, tokens: u.tokens, pending: true },
      },
    }
  })
}

/**
 * Tracks replayed Antigravity `/compact` user messages during `session/load` / `session/resume`
 * across ACP v1 and v2 so bare `/compact` becomes a compaction divider (not a user bubble),
 * `/compact <args>` appends a divider, and trailing pre-compact `usage_update` stays pending.
 */
export class AgyReplayCompactionState {
  private readonly argsMsgIds = new Map<string, string>()
  private readonly pendingUsage = new Set<string>()

  reset(sessionId: string): void {
    this.argsMsgIds.delete(sessionId)
    this.pendingUsage.delete(sessionId)
  }

  clear(): void {
    this.argsMsgIds.clear()
    this.pendingUsage.clear()
  }

  isPendingUsage(sessionId: string): boolean {
    return this.pendingUsage.has(sessionId)
  }

  noteContentUpdate(sessionId: string): void {
    this.pendingUsage.delete(sessionId)
  }

  beforeUpdate(
    sessionId: string,
    continuesMessage: (messageId: string) => boolean,
    emitCompaction: () => void,
  ): void {
    const msgId = this.argsMsgIds.get(sessionId)
    if (msgId === undefined || continuesMessage(msgId)) return
    this.argsMsgIds.delete(sessionId)
    emitCompaction()
    this.pendingUsage.add(sessionId)
  }

  handleUserChunk(
    sessionId: string,
    ctx: MapperContext,
    content: { type: string; text?: string },
    messageId: string | null | undefined,
    onBare: () => void,
  ): 'handled' | 'emit_after' | 'passthrough' {
    if (content.type !== 'text' || typeof content.text !== 'string') {
      this.pendingUsage.delete(sessionId)
      return 'passthrough'
    }
    const existingId = findMessageEntryId(ctx, 'user', messageId)
    const appendsExisting = Boolean(
      existingId
        ? ctx.thread.byId[existingId]?.kind === 'user'
        : lastEntry(ctx.thread)?.kind === 'user' && !messageId,
    )
    return this.handleUserText(sessionId, content.text, { appendsExisting, messageId }, onBare)
  }

  handleUserBlocks(
    sessionId: string,
    blocks: readonly { type: string; text?: string }[],
    onBare: () => void,
  ): 'handled' | 'emit_after' | 'passthrough' {
    if (blocks.length === 0) return 'passthrough'
    const allText = blocks.every((b) => b.type === 'text' && typeof b.text === 'string')
    if (!allText) {
      this.pendingUsage.delete(sessionId)
      return 'passthrough'
    }
    const combined = blocks
      .map((b) => withoutAhead(b.text ?? ''))
      .filter(Boolean)
      .join('\n')
    return this.handleUserText(sessionId, combined, { appendsExisting: false }, onBare)
  }

  handleUserText(
    sessionId: string,
    rawText: string,
    opts: { appendsExisting: boolean; messageId?: string | null },
    onBare: () => void,
  ): 'handled' | 'emit_after' | 'passthrough' {
    if (opts.appendsExisting) return 'passthrough'
    const stripped = withoutAhead(rawText)
    if (stripped === '' && rawText !== '') return 'passthrough'
    const kind = classifyAgyCompactText(stripped)
    if (kind === 'bare') {
      onBare()
      this.pendingUsage.add(sessionId)
      return 'handled'
    }
    if (kind === 'with_args') {
      if (opts.messageId) {
        this.argsMsgIds.set(sessionId, opts.messageId)
        return 'passthrough'
      }
      return 'emit_after'
    }
    this.pendingUsage.delete(sessionId)
    return 'passthrough'
  }

  markEmittedAfter(sessionId: string, emitCompaction: () => void): void {
    emitCompaction()
    this.pendingUsage.add(sessionId)
  }

  /** Handles one replayed ACP v1 update for Antigravity, returning whether `/compact` consumed it. */
  onV1Update(
    sessionId: string,
    update: V1SessionUpdate,
    target: SessionTarget,
    flushBeforeBare: () => void,
  ): 'handled' | 'emit_after' | 'passthrough' {
    const emit = () => target.apply(createAgyCompactionOutput(target.context()))
    this.beforeUpdate(
      sessionId,
      (msgId) => update.sessionUpdate === 'user_message_chunk' && update.messageId === msgId,
      emit,
    )
    if (update.sessionUpdate === 'user_message_chunk') {
      return this.handleUserChunk(
        sessionId,
        target.context(),
        update.content,
        update.messageId,
        () => {
          flushBeforeBare()
          emit()
        },
      )
    }
    if (
      update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk' ||
      update.sessionUpdate === 'tool_call' ||
      update.sessionUpdate === 'tool_call_update'
    ) {
      this.noteContentUpdate(sessionId)
    }
    return 'passthrough'
  }

  /** Handles one replayed ACP v2 update for Antigravity, returning whether `/compact` consumed it. */
  onV2Update(
    sessionId: string,
    update: V2SessionUpdate,
    target: SessionTarget,
    flushBeforeBare: () => void,
  ): 'handled' | 'emit_after' | 'passthrough' {
    const emit = () => target.apply(createAgyCompactionOutput(target.context()))
    const onBare = () => {
      flushBeforeBare()
      emit()
    }
    this.beforeUpdate(
      sessionId,
      (msgId) => V2SessionUpdate.isUserMessageChunk(update) && update.messageId === msgId,
      emit,
    )
    if (V2SessionUpdate.isUserMessageChunk(update)) {
      return this.handleUserChunk(
        sessionId,
        target.context(),
        update.content,
        update.messageId,
        onBare,
      )
    }
    if (V2SessionUpdate.isUserMessage(update)) {
      return this.handleUserBlocks(sessionId, update.content ?? [], onBare)
    }
    if (
      V2SessionUpdate.isAgentMessageChunk(update) ||
      V2SessionUpdate.isAgentMessage(update) ||
      V2SessionUpdate.isAgentThoughtChunk(update) ||
      V2SessionUpdate.isAgentThought(update) ||
      V2SessionUpdate.isToolCallUpdate(update) ||
      V2SessionUpdate.isToolCallContentChunk(update)
    ) {
      this.noteContentUpdate(sessionId)
    }
    return 'passthrough'
  }

  finish(sessionId: string, emitCompaction?: () => void): void {
    if (this.argsMsgIds.delete(sessionId) && emitCompaction) {
      emitCompaction()
    }
    this.pendingUsage.delete(sessionId)
  }
}

export function createAgyAutoCompactState(): AgyAutoCompactState {
  return { cleanTurnCount: 0, eligibleTurn: null, lastAttempt: null }
}

/** Whether observed Antigravity context usage meets or exceeds the proactive auto-compact threshold. */
export function isAgyContextAboveAutoCompactThreshold(
  usage: ContextUsageSample | null | undefined,
  thresholdPercent: number | null = AGY_AUTO_COMPACT_THRESHOLD_PERCENT,
): boolean {
  if (thresholdPercent === null) return false
  return isContextAtLeast(usage, thresholdPercent)
}

/** Resolves the freshest non-pending context usage from session usage or SQLite breakdown. */
export function effectiveAgyContextUsage(
  usage: ContextUsageSample | null | undefined,
  breakdown: Pick<ContextUsageSample, 'used' | 'size'> | null | undefined,
): { used: number; size: number } | null {
  if (usage?.pending === true) return null
  if (isKnownContextUsage(usage)) return { used: usage.used, size: usage.size }
  if (isKnownContextUsage(breakdown)) return { used: breakdown.used, size: breakdown.size }
  return null
}

/**
 * Records the result of a proactive or manual Antigravity `/compact` attempt.
 * Successful compactions use the actual post-compact usage (clearing cooldown once below
 * threshold, or deferring the baseline while usage is pending); failures retain a baseline so
 * non-reducing retries cool down without looping.
 */
export function recordAgyAutoCompactAttempt(
  state: AgyAutoCompactState,
  input: RecordAgyAutoCompactAttemptInput,
): void {
  const thresholdPercent =
    input.thresholdPercent === undefined
      ? AGY_AUTO_COMPACT_THRESHOLD_PERCENT
      : input.thresholdPercent
  const postUsage = isKnownContextUsage(input.postUsage) ? input.postUsage : null
  const preUsage = isKnownContextUsage(input.preUsage) ? input.preUsage : null

  if (input.outcome === 'aborted') {
    if (!preUsage) return
    state.lastAttempt = {
      turnCount: input.turnCount,
      baselineUsed: preUsage.used,
      baselineSize: preUsage.size,
      outcome: 'aborted',
    }
    return
  }

  if (input.outcome === 'failed') {
    const baseline = postUsage ?? preUsage
    if (!baseline) return
    if (postUsage && !isAgyContextAboveAutoCompactThreshold(postUsage, thresholdPercent)) {
      state.lastAttempt = null
      return
    }
    state.lastAttempt = {
      turnCount: input.turnCount,
      baselineUsed: baseline.used,
      baselineSize: baseline.size,
      outcome: 'failed',
    }
    return
  }

  if (postUsage) {
    if (!isAgyContextAboveAutoCompactThreshold(postUsage, thresholdPercent)) {
      state.lastAttempt = null
      return
    }
    state.lastAttempt = {
      turnCount: input.turnCount,
      baselineUsed: postUsage.used,
      baselineSize: postUsage.size,
      outcome: 'succeeded',
    }
    return
  }

  const size =
    preUsage?.size ??
    (typeof input.fallbackSize === 'number' &&
    Number.isFinite(input.fallbackSize) &&
    input.fallbackSize > 0
      ? input.fallbackSize
      : null)
  if (size === null) {
    state.lastAttempt = null
    return
  }
  state.lastAttempt = {
    turnCount: input.turnCount,
    baselineUsed: null,
    baselineSize: size,
    outcome: 'succeeded',
  }
}

/**
 * Clears prior anti-loop cooldown once a real non-pending measurement confirms usage dropped
 * below the threshold (e.g. after compaction succeeded or context shrank), or records the first
 * real post-compact baseline when a prior successful compaction left usage pending.
 */
export function observeAgyAutoCompactUsage(
  state: AgyAutoCompactState,
  usage: ContextUsageSample | null | undefined,
  thresholdPercent: number | null = AGY_AUTO_COMPACT_THRESHOLD_PERCENT,
): void {
  if (!isKnownContextUsage(usage)) return
  if (
    thresholdPercent === null ||
    !isAgyContextAboveAutoCompactThreshold(usage, thresholdPercent)
  ) {
    state.lastAttempt = null
    return
  }
  const last = state.lastAttempt
  if (last && last.baselineUsed === null) {
    // Adopt the first real post-compact measurement even if ACP vs SQLite window sizes differ
    // for the same model (real model switches reset `agyAutoCompact` state directly).
    state.lastAttempt = { ...last, baselineUsed: usage.used, baselineSize: usage.size }
  }
}

/**
 * Evaluates whether an idle Antigravity session should run a proactive `/compact` now, enforcing
 * threshold, single-trigger-per-turn, and anti-loop cooldown guards.
 */
export function shouldTriggerAgyAutoCompact(
  state: Readonly<AgyAutoCompactState>,
  usage: ContextUsageSample | null | undefined,
  options: AgyAutoCompactOptions = {},
): boolean {
  const thresholdPercent =
    options.thresholdPercent === undefined
      ? AGY_AUTO_COMPACT_THRESHOLD_PERCENT
      : options.thresholdPercent
  if (thresholdPercent === null) return false
  const retryMinTurns = options.retryMinTurns ?? AGY_AUTO_COMPACT_RETRY_MIN_TURNS
  const retryMinGrowthPercent =
    options.retryMinGrowthPercent ?? AGY_AUTO_COMPACT_RETRY_MIN_GROWTH_PERCENT

  if (state.eligibleTurn === null || state.eligibleTurn !== state.cleanTurnCount) return false
  if (!isKnownContextUsage(usage)) return false
  if (!isAgyContextAboveAutoCompactThreshold(usage, thresholdPercent)) return false

  const last = state.lastAttempt
  if (!last) return true

  // Never re-trigger on the same clean turn.
  const turnsSinceAttempt = state.cleanTurnCount - last.turnCount
  if (turnsSinceAttempt <= 0) return false

  // A previous attempt that merely yielded for user activity may retry on the next clean idle turn.
  if (last.outcome === 'aborted') return true

  // Previous attempt failed or did not reduce usage below threshold: require both new clean turns
  // and meaningful share growth beyond the prior baseline to prevent retry loops. Compare by
  // projected share when window denominators differ (e.g. ACP 1M vs SQLite 512K for the same
  // model; real model switches reset `agyAutoCompact` state directly).
  if (turnsSinceAttempt < retryMinTurns) return false
  if (last.baselineUsed === null) return true
  if (last.baselineUsed >= last.baselineSize) return false
  const baselineInCurrentWindow =
    last.baselineSize === usage.size
      ? last.baselineUsed
      : Math.round((last.baselineUsed / last.baselineSize) * usage.size)
  if (baselineInCurrentWindow >= usage.size) return false
  const minGrowthTokens = Math.max(
    1,
    Math.min(
      Math.ceil((usage.size * retryMinGrowthPercent) / 100),
      usage.size - baselineInCurrentWindow,
    ),
  )
  return usage.used >= baselineInCurrentWindow + minGrowthTokens
}
