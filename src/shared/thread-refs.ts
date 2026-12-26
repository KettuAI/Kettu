// References in a reply to a Kettu session or a Bot's work request: `kettu://session/<id>` and
// `kettu://request/<id>`, with the computer's id before the id for one on another computer
// (`kettu://session/<host>/<id>`), or the bare id as inline code. A reference only ever names a
// record this window already lists: nothing here asks a host.

import { hasActiveBackgroundWork, isActivelyRunning, type SessionSummary } from './agent-host'
import { botDeliveryWaits } from './bot-delivery'
import { findBotWorkRequest, isBotRequestWaitingLimit, type BotRequest } from './bots'
import { rawSessionId, sessionKey } from './session-keys'

const LINK_RE = /^kettu:\/\/(session|request)\/(?:([A-Za-z0-9_-]{1,128})\/)?([A-Za-z0-9_-]{1,200})$/
export const REQUEST_ID_RE = /^req-[0-9a-f]{12}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ThreadRefTarget {
  kind: 'session' | 'request'
  id: string
  /** The computer as the thread's own host names it; null when the link names none. */
  hostId: string | null
}

/** The session or request a `kettu://` link names, else null. */
export function parseThreadRefLink(href: string): ThreadRefTarget | null {
  const match = LINK_RE.exec(href)
  if (!match) return null
  const kind = match[1] as ThreadRefTarget['kind']
  const id = match[3]!
  if (kind === 'request' && !REQUEST_ID_RE.test(id)) return null
  return { kind, id, hostId: match[2] ?? null }
}

/** What inline code names when it is exactly a request id or a full UUID, else null. */
export function parseInlineThreadRef(code: string): ThreadRefTarget | null {
  const id = code.trim()
  if (REQUEST_ID_RE.test(id)) return { kind: 'request', id, hostId: null }
  if (UUID_RE.test(id)) return { kind: 'session', id: id.toLowerCase(), hostId: null }
  return null
}

/** Whether a link's text says nothing of its own, so the reference shows the live title. */
export function isBareThreadRefLabel(label: string, target: ThreadRefTarget): boolean {
  const text = label.trim()
  return (
    text === '' ||
    text === target.id ||
    parseInlineThreadRef(text) !== null ||
    parseThreadRefLink(text) !== null
  )
}

export interface ThreadRefRecord {
  session: SessionSummary | null
  request: BotRequest | null
}

/** The computers of the records, as this window names them, to hold a link's own against. */
export interface ThreadRefHosts {
  expected: string | null
  ofSession(session: SessionSummary): string | null
  /** The computer that keeps the request and the one its work runs on. */
  ofRequest(request: BotRequest): readonly (string | null)[]
}

const workBySession = new WeakMap<
  Readonly<Record<string, BotRequest>>,
  Map<string, BotRequest | null>
>()

function requestOfSession(
  requests: Readonly<Record<string, BotRequest>>,
  sessionId: string,
  expectedHost?: string | null,
): BotRequest | null {
  if (expectedHost !== undefined) {
    const scoped = sessionKey(expectedHost, sessionId)
    const raw = rawSessionId(sessionId)
    let matched: BotRequest | null = null
    for (const req of Object.values(requests)) {
      if (!req.sessionId) continue
      if (req.sessionId !== scoped && rawSessionId(req.sessionId) !== raw) continue
      if (req.targetHostId !== expectedHost) continue
      if (!matched || req.updatedAt > matched.updatedAt) matched = req
    }
    return matched
  }
  let found = workBySession.get(requests)
  if (!found) workBySession.set(requests, (found = new Map()))
  let request = found.get(sessionId)
  if (request === undefined) {
    request = findBotWorkRequest(requests, sessionId) ?? null
    found.set(sessionId, request)
  }
  return request
}

/**
 * The records a reference names among those the window lists, or null. A session off the list, as
 * an archived one can be, is still known by the request it worked on.
 */
export function findThreadRef(
  target: ThreadRefTarget,
  sessions: Readonly<Record<string, SessionSummary>>,
  requests: Readonly<Record<string, BotRequest>>,
  hosts?: ThreadRefHosts,
): ThreadRefRecord | null {
  const own = <T>(records: Readonly<Record<string, T>>, id: string): T | null =>
    Object.hasOwn(records, id) ? records[id]! : null
  const lookupSession = (rawId: string): SessionSummary | null => {
    if (hosts) {
      const scoped = sessionKey(hosts.expected, rawId)
      const direct = own(sessions, scoped)
      if (direct && hosts.ofSession(direct) === hosts.expected) return direct
      const bare = scoped !== rawId ? own(sessions, rawId) : null
      if (bare && hosts.ofSession(bare) === hosts.expected) return bare
      return null
    }
    const direct = own(sessions, rawId)
    let match: SessionSummary | null = direct
    for (const candidate of Object.values(sessions)) {
      if (candidate === direct) continue
      if (rawSessionId(candidate.id) !== rawId) continue
      if (match) return null
      match = candidate
    }
    return match
  }
  let session: SessionSummary | null
  let request: BotRequest | null
  if (target.kind === 'request') {
    request = own(requests, target.id)
    session = request?.sessionId
      ? (own(sessions, request.sessionId) ??
        (request.targetHostId
          ? own(sessions, sessionKey(request.targetHostId, request.sessionId))
          : null))
      : null
  } else {
    session = lookupSession(target.id)
    request = session
      ? null
      : (requestOfSession(requests, target.id, hosts?.expected) ??
        (hosts ? requestOfSession(requests, target.id) : null))
  }
  if (!session && !request) return null
  if (hosts) {
    const actual = request ? hosts.ofRequest(request) : [hosts.ofSession(session!)]
    if (!actual.includes(hosts.expected)) return null
  }
  return { session, request }
}

/** The mark before a reference's title; each has a shape of its own beside its color. */
export type ThreadRefMark =
  'waiting' | 'queued' | 'running' | 'background' | 'interrupted' | 'failed' | 'done' | 'idle'

/** Where a request stands. */
export function requestRefMark(
  request: Pick<BotRequest, 'status' | 'delivery' | 'continuesAt'>,
): ThreadRefMark {
  if (isBotRequestWaitingLimit(request)) return 'queued'
  switch (request.status) {
    case 'waiting_user':
    case 'approval_timeout':
      return 'waiting'
    case 'queued':
    case 'waiting_host':
      return 'queued'
    case 'received':
    case 'running':
      return 'running'
    case 'failed':
      return 'failed'
    case 'delivered':
      return botDeliveryWaits(request.delivery) ? 'waiting' : 'done'
    default:
      return 'idle'
  }
}

/** Where a session stands, in the order of its sidebar row's one status. */
export function sessionRefMark(
  session: Pick<
    SessionSummary,
    'status' | 'attention' | 'permissionCount' | 'phase' | 'stillRunning' | 'interrupted'
  >,
): ThreadRefMark {
  if (
    session.permissionCount > 0 ||
    session.status === 'awaiting_permission' ||
    session.status === 'auth_required'
  ) {
    return 'waiting'
  }
  if (session.attention === 'error' || session.status === 'failed') return 'failed'
  if (isActivelyRunning(session) || session.status === 'starting') return 'running'
  if (session.interrupted) return 'interrupted'
  if (hasActiveBackgroundWork(session)) return 'background'
  return 'idle'
}
