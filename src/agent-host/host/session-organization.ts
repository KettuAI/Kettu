// The host's answers to settling a session and to undoing that.

import { HostError } from '../errors'
import { t } from '../i18n'
import type { Handlers, RequestContext } from '../rpc'
import type { SessionManager } from '../sessions'
import { LOCAL_CALLER } from '../sessions/organization'

/**
 * Only a window of the app or a paired device asks for these: never the menu bar panel, main's own
 * port or a program that reached the host's socket without naming itself. An Undo is bound to who
 * made the change.
 */
export function sessionOrganizationHandlers(
  sessions: SessionManager,
  isUserPort: (portId: string) => boolean,
): Pick<Handlers, 'sessions.settle' | 'sessions.undoOrganization'> {
  const callerOf = ({ portId, device }: RequestContext): string => {
    if (!isUserPort(portId)) throw new HostError('forbidden', t('session.settle.notUser'))
    return device ? `device:${device.id}` : LOCAL_CALLER
  }
  return {
    'sessions.settle': ({ sessionId, settled, expectedRevision }, ctx) => {
      const caller = callerOf(ctx)
      sessions.assertUserWritable(sessionId)
      return sessions.organization.settle(sessionId, settled, expectedRevision, caller)
    },
    'sessions.undoOrganization': ({ sessionId, operationId, expectedRevision }, ctx) => {
      const caller = callerOf(ctx)
      sessions.assertUserWritable(sessionId)
      return sessions.organization.undo(sessionId, operationId, expectedRevision, caller)
    },
  }
}
