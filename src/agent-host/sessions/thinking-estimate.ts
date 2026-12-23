// The running thought's token estimate on a session's view: shown only while its turn thinks,
// never stored and never counted as usage.

import type { Patch, SessionView } from '@shared/thread'
import type { MapperEffect } from '../session-updates'

type ThinkingEffect = Extract<MapperEffect, { kind: 'thinking' }>

/** The view's change for an estimate, or null when it shows the same already. */
export function thinkingChange(
  session: SessionView,
  effect: ThinkingEffect,
  cancelling: boolean,
): Pick<SessionView, 'thinkingTokens'> | null {
  const thinks = session.status === 'running' && !session.waitingBackground && !cancelling
  const next = thinks ? effect.tokens : null
  return next === (session.thinkingTokens ?? null) ? null : { thinkingTokens: next }
}

/** Takes the estimate away with any change that ends or pauses the turn, or starts another. */
export function endThinking(session: SessionView, patch: Patch): Patch {
  if (patch.op !== 'session.update' || (session.thinkingTokens ?? null) === null) return patch
  const { changes } = patch
  const over =
    (changes.status !== undefined && changes.status !== 'running') ||
    'turnStartedAt' in changes ||
    changes.waitingBackground === true
  return over ? { ...patch, changes: { ...changes, thinkingTokens: null } } : patch
}

/** Whether the effects carry a thought that goes on, which is output of the model. */
export function thinks(effects: readonly MapperEffect[]): boolean {
  return effects.some((effect) => effect.kind === 'thinking' && effect.tokens !== null)
}
