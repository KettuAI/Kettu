// A start that no longer matters once it is through.

import { REMOVED_WHILE_STARTING } from '@shared/agent-host'
import { HostError } from '../errors'
import { t } from '../i18n'

/** A new session or fork deleted, or its project removed, while it started. */
export function removedWhileStarting(): HostError {
  return new HostError('not_found', t('session.removedWhileStarting'), {
    reason: REMOVED_WHILE_STARTING,
  })
}

/** A routine run was cancelled, timed out, or discarded before its first prompt was sent. */
export function routineStartCancelled(): Error {
  const error = new Error('Routine run cancelled before prompt dispatch')
  error.name = 'AbortError'
  return error
}
