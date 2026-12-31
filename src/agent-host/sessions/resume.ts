// Continuing a session that stopped: what may go on by itself and what the agent is told.

import { isExternalAgent } from '@shared/agents'
import {
  harnessOf,
  type AgentId,
  type FromSession,
  type SessionInterrupted,
  type FromKettuEvent,
  type InterruptedResumeWaiting,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import {
  DEFAULT_EFFORT as CLAUDE_DEFAULT_EFFORT,
  DEFAULT_MODEL as CLAUDE_DEFAULT_MODEL,
  OPTION_IDS as CLAUDE_OPTION_IDS,
} from '../claude/config'
import type { SessionRecord } from '../storage'

/** What a session is sent to carry on once the window that stopped it has reset. */
export const CONTINUE_PROMPT =
  'The plan limit that stopped your last turn has reset. Continue the work from where you left off.'

/** What a session is sent when retrying a failed segment after an earlier `turn_end` already settled the user's message. */
export const RETRY_CONTINUE_PROMPT =
  'The previous turn failed before finishing. Continue the work from where you left off without repeating completed work.'

/** Whether Kettu sent the message to carry on the turn before it, which a limit or error cut off. */
function carriesOn({ content, from, kettu }: Extract<ThreadEntry, { kind: 'user' }>): boolean {
  if (from) return from.event?.kind === 'retried'
  const [part] = content
  return kettu === true && part?.type === 'text' && part.text === CONTINUE_PROMPT
}

/**
 * The messages a turn works on: the one that began it or, when Kettu sent that one to carry on a
 * turn that failed, those of the failed turn, whose senders still wait to hear how it ended.
 */
export function workedOn(
  { order, byId }: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
): string[] {
  const began = byId[entryId]
  if (began?.kind !== 'user' || !carriesOn(began)) return [entryId]
  const ids: string[] = []
  for (let at = order.indexOf(entryId) - 1; at >= 0; at--) {
    const entry = byId[order[at]!]
    if (entry?.kind !== 'user' || carriesOn(entry)) continue
    ids.unshift(entry.id)
    if (!entry.steered) break
  }
  return ids
}

/**
 * Whether a session cut off by a restart of the host is noted as interrupted and can go on. One of
 * an account elsewhere is not: its answer comes by itself, and Kettu never writes to it.
 */
export function isRecoverable(record: Pick<SessionRecord, 'origin' | 'agentId'>): boolean {
  if (isExternalAgent(record.agentId)) return false
  return record.origin === 'user' || record.origin === 'bot_main' || record.origin === 'bot_work'
}

/** Marks Kettu's interrupted-resume prompt so the thread renders it as a Kettu divider. */
export function interruptedResumeFrom(
  interrupted: SessionInterrupted,
  appVersion?: string,
): FromSession {
  const waiting: InterruptedResumeWaiting | undefined = interrupted.waitingForUser
    ? 'user'
    : interrupted.waitingBackground
      ? 'background'
      : undefined
  const version = appVersion?.trim() || undefined
  const event: FromKettuEvent = {
    kind: 'resumed',
    reason: interrupted.reason,
    ...(waiting !== undefined ? { waiting } : {}),
    ...(version !== undefined ? { version } : {}),
  }
  return { sessionId: '', title: '', report: false, event }
}

/** Marks Kettu's retry-continue prompt so the thread renders it as a Kettu divider. */
export function retryContinueFrom(): FromSession {
  return { sessionId: '', title: '', report: false, event: { kind: 'retried' } }
}

/** Marks Kettu's prompt after reopening with macOS Full Disk Access so it renders as a divider. */
export function fileAccessReopenedFrom(): FromSession {
  return { sessionId: '', title: '', report: false, event: { kind: 'file_access_reopened' } }
}

/** Marks Kettu's follow-up prompt after a fallback file-access grant so it renders as a divider. */
export function fileAccessAllowedFrom(label: string): FromSession {
  return { sessionId: '', title: '', report: false, event: { kind: 'file_access_allowed', label } }
}

/** Builds a side-effect-safe continuation prompt when the user explicitly resumes an interrupted session. */
export function interruptedResumePrompt(interrupted: SessionInterrupted): string {
  const prompt = interruptedWorkPrompt(interrupted)
  return interrupted.scheduled ? `${prompt} ${SCHEDULE_RESUME_PROMPT}` : prompt
}

/** Agents lose some or all of their scheduled runs with their process, and none runs a missed one. */
const SCHEDULE_RESUME_PROMPT =
  'This session also had a loop, cron job or timer set to wake it again, which may not have survived. Check which ones still exist and set up again only the missing ones, with the same prompt and interval, so that none runs twice. If a run came due in the meantime, do it once now, however many were missed; otherwise wait for the next one. Keep any goal that is still active. Leave out anything that had already finished or that I had stopped.'

function interruptedWorkPrompt(interrupted: SessionInterrupted): string {
  if (interrupted.waitingForUser) {
    return 'Kettu restarted while this session was waiting for user approval or input. Review the current workspace state, avoid repeating any already-completed side effects, and tell me what still needs confirmation or continue from where you left off.'
  }
  if (interrupted.waitingBackground) {
    const waitedOn = interrupted.scheduled
      ? 'background work or its next scheduled run'
      : 'background tasks or subagents'
    if (interrupted.reason === 'update') {
      return `Kettu restarted to install an update while this session was waiting on ${waitedOn}. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.`
    }
    if (interrupted.reason === 'crash') {
      return `Kettu exited unexpectedly while this session was waiting on ${waitedOn}. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.`
    }
    return `Kettu restarted while this session was waiting on ${waitedOn}. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.`
  }
  if (interrupted.reason === 'update') {
    return 'Kettu restarted to install an update while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.'
  }
  if (interrupted.reason === 'crash') {
    return 'Kettu exited unexpectedly while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.'
  }
  return 'Kettu restarted while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.'
}

/**
 * Claude Code takes its effort from the command line it resumes with, not from the session, so a
 * resumed session's effort and model go out again even when they look unchanged. A default needs
 * nothing: it is what that command line resolves to.
 */
export function resentOnResume(
  agentId: AgentId,
  values: Record<string, string | boolean>,
): ReadonlySet<string> | undefined {
  if (harnessOf(agentId) !== 'claude-code') return undefined
  const { model, effort } = CLAUDE_OPTION_IDS
  const resent = new Set<string>()
  if (values[model] !== undefined && values[model] !== CLAUDE_DEFAULT_MODEL) resent.add(model)
  if (values[effort] !== undefined && values[effort] !== CLAUDE_DEFAULT_EFFORT) resent.add(effort)
  return resent
}
