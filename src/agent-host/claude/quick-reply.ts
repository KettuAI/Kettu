// Claude Code `quick_reply_v1` support: capability parsing, unread quick-reply escalation to
// `priority: 'now'`, command lifecycle tracking, and mapping `system/quick_reply` onto its user
// entry.

import type { ChildProcess } from 'node:child_process'
import type { UserContent } from '@shared/thread'
import type { PromptBlock, PromptOptions, RequeuedMessage } from '../connection'
import { toLf, type MapperContext, type MapperOutput } from '../session-updates'
import {
  canMoveForegroundCalls,
  createForegroundSteerState,
  followForegroundMessage,
  isBackgroundTasksDisabled,
  resetForegroundSteer,
  withdrawMovingSteers,
  type ForegroundSteerState,
} from './foreground-steer'
import { resumeTurnActivity, type ResumableTurn } from './round-resume'
import type { CommandLifecycleMessage, Query, SystemMessage } from './sdk'
import { bindSteer, followSteer, steersRead, turnSettled } from './unread-steers'

export {
  createForegroundSteerState,
  followForegroundMessage,
  isBackgroundTasksDisabled,
  type ForegroundSteerState,
}

export interface HeldQuickReply {
  prompt: readonly PromptBlock[]
  requeueContent?: readonly UserContent[]
  promoting?: boolean
  /** Set when the turn settled normally while `cancelAsyncMessage` was in flight. */
  settledWhilePromoting?: boolean
}

export interface QuickReplySession {
  query: Query | null
  input: unknown
  process: ChildProcess | null
  stale: boolean
  turn: {
    cancelled: boolean
    texts: string[] | null
    resultSettling: boolean
    awaitingSteer: boolean
    pendingSteers: Set<string>
  } | null
  quickReplies: Map<string, HeldQuickReply>
  foregroundSteer: ForegroundSteerState
}

export function canSteer(
  done: boolean,
  session: QuickReplySession | undefined,
): session is QuickReplySession {
  return (
    !done &&
    Boolean(session?.turn && session.input && session.query) &&
    !session!.stale &&
    !session!.turn!.cancelled &&
    session!.turn!.texts === null &&
    !session!.turn!.resultSettling &&
    !(
      session!.process &&
      (session!.process.exitCode !== null ||
        session!.process.signalCode !== null ||
        session!.process.stdin?.writableEnded === true)
    )
  )
}

export function resetSteerState(
  session: Pick<QuickReplySession, 'quickReplies' | 'foregroundSteer'>,
): void {
  session.quickReplies.clear()
  resetForegroundSteer(session.foregroundSteer)
}

/**
 * Settles unread steers when a turn ends while deferring any quick-reply steer currently awaiting
 * `cancelAsyncMessage` so promotion can still distinguish a cancelled message from a read one.
 */
export function settleTurnSteers(
  session: Pick<QuickReplySession, 'quickReplies' | 'foregroundSteer'>,
  turn: { cancelled: boolean; pendingSteers: Set<string> },
): void {
  const promoting = new Set<string>()
  for (const [uuid, held] of session.quickReplies) {
    if (!held.promoting) continue
    promoting.add(uuid)
    if (!turn.cancelled) held.settledWhilePromoting = true
  }
  resetSteerState(session)
  turnSettled(session, turn, promoting)
}

export function cancelSteerState(
  session: Pick<QuickReplySession, 'query' | 'quickReplies' | 'foregroundSteer'>,
): void {
  withdrawMovingSteers(session.foregroundSteer, session.query)
  resetSteerState(session)
}

export function collectCapabilities(raw: unknown, target = new Set<string>()): Set<string> {
  if (!Array.isArray(raw)) return target
  for (const cap of raw) {
    if (typeof cap === 'string' && cap !== '') target.add(cap)
  }
  return target
}

/** Dispatches a steer using `quick_reply_v1` or foreground-task backgrounding when applicable. */
export function dispatchSteer(
  session: QuickReplySession & { capabilities: Set<string> },
  prompt: readonly PromptBlock[],
  options: PromptOptions | undefined,
  send: (at: 'now' | 'next', opts?: { quickReply?: true }) => string,
): void {
  const useQuickReply = options?.quickReply === true && session.capabilities.has('quick_reply_v1')
  const moveForeground =
    !useQuickReply &&
    !options?.betweenSteps &&
    canMoveForegroundCalls(session.foregroundSteer, session.query)
  const uuid = useQuickReply
    ? send('next', { quickReply: true })
    : send(options?.betweenSteps || moveForeground ? 'next' : 'now')
  if (useQuickReply) {
    session.quickReplies.set(uuid, {
      prompt,
      ...(options?.requeueContent ? { requeueContent: options.requeueContent } : {}),
    })
    options.onQuickReplySent?.(uuid)
  } else if (moveForeground) {
    session.foregroundSteer.moving.set(uuid, false)
  }
  session.turn!.pendingSteers.add(
    followSteer(session, uuid, useQuickReply || options?.betweenSteps ? options : undefined),
  )
}

/** Marks steered message uuids read and drops any held quick-reply escalation records for them. */
export function markSteersRead(
  session: Pick<QuickReplySession, 'quickReplies'>,
  uuids: readonly (string | undefined)[],
): void {
  steersRead(session, uuids)
  for (const uuid of uuids) if (uuid) session.quickReplies.delete(uuid)
}

/** Handles `command_lifecycle` updates for unread steers and quick-reply records. */
export function handleCommandLifecycle(
  session: Pick<QuickReplySession, 'quickReplies'>,
  turn: ResumableTurn | null,
  lifecycle: CommandLifecycleMessage,
): void {
  const commandUuid =
    typeof lifecycle.command_uuid === 'string' ? lifecycle.command_uuid : undefined
  if (!commandUuid) return
  if (
    lifecycle.state === 'started' ||
    lifecycle.state === 'completed' ||
    lifecycle.state === 'cancelled'
  ) {
    session.quickReplies.delete(commandUuid)
  }
  if (lifecycle.state === 'started' || lifecycle.state === 'completed') {
    steersRead(session, [commandUuid])
    if (
      turn &&
      turn.pendingSteers.has(commandUuid) &&
      (turn.awaitingSteer || turn.resultSettling)
    ) {
      resumeTurnActivity(turn, true)
    }
  }
}

function toRequeuedMessage(held: HeldQuickReply): RequeuedMessage {
  const text = held.prompt
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
  const images = held.prompt.filter(
    (block): block is Extract<PromptBlock, { type: 'image' }> => block.type === 'image',
  )
  if (held.requeueContent && held.requeueContent.length > 0) {
    return {
      text,
      ...(images.length > 0 ? { images } : {}),
      content: held.requeueContent,
    }
  }
  if (images.length > 0) return { text, images }
  return text
}

/**
 * Cancels an unread `priority: 'next'` quick-reply steer and re-sends it as an immediate steer
 * (using `priority: 'next'` + backgrounding when movable foreground tasks are running, else `'now'`).
 * Returns `{ interrupted: false }` when the message was already read or the turn is no longer live.
 * If cancellation succeeds after steering is no longer possible, the message is marked unread and
 * returned via `requeue` instead of being silently dropped.
 */
export async function promoteQuickReply(
  done: () => boolean,
  session: QuickReplySession | undefined,
  messageRef: string,
  send: (prompt: readonly PromptBlock[], at: 'now' | 'next') => string,
  requeue?: (item: RequeuedMessage) => void,
): Promise<{ interrupted: boolean; ref?: string }> {
  if (!canSteer(done(), session)) return { interrupted: false }
  const active: QuickReplySession = session
  const held = active.quickReplies.get(messageRef)
  if (!held || held.promoting) return { interrupted: false }
  const turnAtStart = active.turn
  const settleRead = bindSteer(active, messageRef)
  held.promoting = true
  let cancelled: boolean
  try {
    cancelled = (await active.query?.cancelAsyncMessage?.(messageRef)) ?? false
  } catch {
    cancelled = false
  }
  held.promoting = false
  if (!cancelled) {
    if (held.settledWhilePromoting) settleRead(true)
    return { interrupted: false }
  }
  if (active.quickReplies.get(messageRef) === held) active.quickReplies.delete(messageRef)
  turnAtStart?.pendingSteers.delete(messageRef)
  if (active.turn !== turnAtStart || held.settledWhilePromoting || !canSteer(done(), session)) {
    settleRead(false)
    requeue?.(toRequeuedMessage(held))
    return { interrupted: false }
  }
  const moveForeground = canMoveForegroundCalls(active.foregroundSteer, active.query)
  let nextUuid: string
  try {
    nextUuid = send(held.prompt, moveForeground ? 'next' : 'now')
  } catch (error) {
    settleRead(false)
    requeue?.(toRequeuedMessage(held))
    throw error
  }
  if (moveForeground) active.foregroundSteer.moving.set(nextUuid, false)
  active.turn!.pendingSteers.add(nextUuid)
  settleRead(true)
  return { interrupted: true, ref: nextUuid }
}

/** Maps a `system/quick_reply` frame onto the matching steered user entry by `agentRef`. */
export function mapQuickReply(ctx: MapperContext, message: SystemMessage): MapperOutput {
  const out: MapperOutput = { patches: [], effects: [] }
  const messageUuid =
    typeof message.message_uuid === 'string' && message.message_uuid.trim() !== ''
      ? message.message_uuid
      : null
  if (!messageUuid) return out
  let targetId: string | null = null
  for (let i = ctx.thread.order.length - 1; i >= 0; i--) {
    const id = ctx.thread.order[i]!
    const entry = ctx.thread.byId[id]
    if (entry?.kind === 'user' && entry.agentRef === messageUuid) {
      targetId = id
      break
    }
  }
  if (!targetId) return out
  const entry = ctx.thread.byId[targetId]
  if (entry?.kind !== 'user' || entry.quickReply === null) return out
  const text = typeof message.text === 'string' ? toLf(message.text).trim() : ''
  const pendingRead = entry.quickReply?.pendingRead
  if (!text) {
    if (entry.quickReply?.pendingReply) {
      out.patches.push({
        op: 'entry.update',
        id: targetId,
        changes: { quickReply: pendingRead ? { pendingRead: true } : null },
      })
    }
    return out
  }
  out.patches.push({
    op: 'entry.update',
    id: targetId,
    changes: {
      quickReply: {
        ...(pendingRead ? { pendingRead: true as const } : {}),
        text,
      },
    },
  })
  return out
}
