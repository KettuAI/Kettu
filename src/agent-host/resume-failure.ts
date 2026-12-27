// Why an agent did not go on with a session. Only an agent that says it does not have the session
// may cost the session its context; everything else keeps it. After the project got another folder,
// what cannot be told apart is left to the user.

import { harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import { classifyTurnError } from '@shared/plan-limits'
import { isAgySessionLoadFallbackError } from './acp/agy-session-load-fallback'
import { AgentRequestError } from './connection'
import { HostError } from './errors'
import { t } from './i18n'
import { isOutOfCredit } from './out-of-credit'
import { isTransientOrProxyNetworkError } from './proxy-health'

/**
 * `missing`: the agent said it does not have the session. `temporary`: the network, a sign-in, a
 * limit, a timeout or a start that failed. `unclear`: neither can be told.
 */
export type ResumeFailure = 'missing' | 'temporary' | 'unclear'

/** The code of ACP, which Kettu's own connections use too, for something the agent does not have. */
const RESOURCE_NOT_FOUND = -32002

const TEMPORARY =
  /\btime(?:d[ -]?)?[ -]?out\b|\bnetwork\b|\bfetch failed\b|\boffline\b|\bE(?:CONN\w+|TIMEDOUT|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|PIPE|BUSY|MFILE)\b|\brate[ -]?limit|\btoo many requests\b|\bquota\b|\b(?:usage|session|spending) limit\b|\boverloaded\b|\bunauthori[sz]ed\b|\bunauthenticated\b|\b(?:log|sign)(?:ged)?[ -]?in\b|\btoken (?:has )?expired\b|\bspawn\b.*\bE[A-Z]+\b|\bis closing;\s*retry\b/i

// The session's own id reads `<id>` in both, so another word before "not found" does not match.
const SESSION_NOT_FOUND =
  /\b(?:session|conversation|thread)(?: with)?(?: id)?\s*[:=]?\s*["'`(]*(?:<id>)?["'`)]*\s*(?:(?:was |is |could |can)?not (?:be )?found|does(?:n't| not) exist|no longer exists)/i
const NO_SESSION =
  /\b(?:no|unknown) (?:such |saved )?(?:session|conversation|thread)(?:\s+(?:was )?(?:found|exists)\b|\s*[:=]?\s*["'`(]*<id>|\s*[.:]?\s*$)/im

interface Said {
  text: string
  code: number | null
  data: unknown
  sessionId: string
}

function namesSession({ text }: Said): boolean {
  return SESSION_NOT_FOUND.test(text) || NO_SESSION.test(text)
}

function mentions(data: unknown, sessionId: string): boolean {
  try {
    return (JSON.stringify(data) ?? '').includes(sessionId)
  } catch {
    return false
  }
}

/** ACP, and the connections that answer like it: in words, or by the code for that very session. */
function acp(said: Said): boolean {
  if (namesSession(said)) return true
  return (
    said.code === RESOURCE_NOT_FOUND &&
    (said.text.includes('<id>') || mentions(said.data, said.sessionId))
  )
}

/** How an agent says that it does not have a session, where that is not ACP's way. */
const SAYS_MISSING: Partial<Record<HarnessId, (said: Said) => boolean>> = {
  // Its connection gives a query that closed without an answer the same code, which says nothing.
  'claude-code': namesSession,
  // "thread not loaded" gets the code too, and is said of a thread that is on disk.
  codex: (said) => /\bno rollout found\b/i.test(said.text) || namesSession(said),
  opencode: (said) =>
    (said.data as { tag?: unknown } | null | undefined)?.tag === 'SessionNotFoundError' ||
    acp(said),
}

export function resumeFailure(agentId: AgentId, sessionId: string, error: unknown): ResumeFailure {
  // Kettu's own refusals, such as an agent that did not start, say nothing of the session.
  if (error instanceof HostError) return 'temporary'
  const request = error instanceof AgentRequestError ? error : null
  if (request && request.kind !== 'agent_error') return 'temporary'
  if (harnessOf(agentId) === 'antigravity' && isAgySessionLoadFallbackError(error)) {
    return 'unclear'
  }
  const message = error instanceof Error ? error.message : String(error)
  const text = sessionId === '' ? message : message.replaceAll(sessionId, '<id>')
  const data = request?.data
  if (
    TEMPORARY.test(text) ||
    message === t('codex.heldElsewhere') ||
    isTransientOrProxyNetworkError({ message: text, data }) ||
    isOutOfCredit({ code: 'agent_error', message: text, data }) ||
    classifyTurnError({ message: text, data }).kind !== 'generic'
  ) {
    return 'temporary'
  }
  const says = SAYS_MISSING[harnessOf(agentId)] ?? acp
  return says({ text, code: request?.code ?? null, data, sessionId }) ? 'missing' : 'unclear'
}

/** Words that are only about a missing session, from an agent that does not name which. */
const ONLY_NOT_FOUND =
  /^\W*(?:internal error\W+)?(?:error\W+)?(?:acp )?(?:session|conversation|thread) (?:was )?not found\W*$/i
/** ACP's "Resource not found: <uri>", of something that is not the session. */
const OTHER_NOT_FOUND = /\bresource not found\s*:\s*(?!["'`(]*<id>)\S/i

/**
 * Whether the agent said it does not have the session it was to go on with, so that a new one may
 * take its place. The code alone is enough unless it is about something else. OMP answers with an
 * internal error and says it in words, which must name the session or say nothing more: a tool
 * server the agent connects to meanwhile has sessions of its own.
 */
export function sessionGone(agentId: AgentId, sessionId: string, error: unknown): boolean {
  if (!(error instanceof AgentRequestError)) return false
  if (harnessOf(agentId) === 'antigravity' && isAgySessionLoadFallbackError(error)) return false
  const failure = resumeFailure(agentId, sessionId, error)
  if (failure === 'temporary') return false
  const text = sessionId === '' ? error.message : error.message.replaceAll(sessionId, '<id>')
  if (error.code === RESOURCE_NOT_FOUND) return failure === 'missing' || !OTHER_NOT_FOUND.test(text)
  if (failure !== 'missing') return false
  return text.includes('<id>') || mentions(error.data, sessionId) || ONLY_NOT_FOUND.test(text)
}
