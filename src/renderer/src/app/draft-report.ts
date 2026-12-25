// Tells each host which of its sessions hold an unsent draft here. Drafts live in this window's
// storage, and a host must not archive a session the user has begun to write in.

import { isTrackableSessionDraftId, NEW_SESSION_DRAFT_PREFIX } from '@shared/sidebar-drafts'
import { hostOfSessionKey } from '@shared/session-keys'
import { draftedIds, subscribeDraftedIds } from '@renderer/features/session/composer/drafts'
import { hostAt, resolveSessionHost } from '@renderer/lib/host'

const REPORT_DELAY_MS = 500
const NEW_SUB_SESSION = `${NEW_SESSION_DRAFT_PREFIX}sub:`

/** What each connected host was last told, null before the first answer. */
const told = new Map<string | null, string | null>()
let timer: ReturnType<typeof setTimeout> | null = null
let subscribed = false

/** The drafted sessions owned by `hostId`, keeping host-scoped and local drafts strictly isolated. */
function draftsFor(hostId: string | null): string[] {
  const ids = new Set<string>()
  for (const id of draftedIds()) {
    // A new sub-session being written keeps its parent.
    const sessionId = id.startsWith(NEW_SUB_SESSION) ? id.slice(NEW_SUB_SESSION.length) : id
    if (!isTrackableSessionDraftId(sessionId)) continue
    const embedded = hostOfSessionKey(sessionId)
    if (embedded !== null) {
      if (embedded === hostId) ids.add(sessionId)
      continue
    }
    const owner = resolveSessionHost(sessionId)
    if (owner === hostId) ids.add(sessionId)
  }
  return [...ids].sort()
}

function report(): void {
  timer = null
  for (const [hostId, before] of told) {
    const sessionIds = draftsFor(hostId)
    const key = sessionIds.join('\n')
    if (key === before) continue
    told.set(hostId, key)
    hostAt(hostId, 'sessions.reportDrafts', { sessionIds }).catch(() => {
      // An older host does not know the call; any other is told with the next change or connection.
      if (told.get(hostId) === key) told.set(hostId, null)
    })
  }
}

function schedule(): void {
  timer ??= setTimeout(report, REPORT_DELAY_MS)
}

/** A connection to the host opened: tells it this window's drafts, and each change from now on. */
export function draftReportHostOpened(hostId: string | null): void {
  told.set(hostId, null)
  if (!subscribed) {
    subscribed = true
    subscribeDraftedIds(schedule)
  }
  schedule()
}

export function draftReportHostClosed(hostId: string): void {
  told.delete(hostId)
}
