// The error for a message to work that may not go on now, as other work is changing files in the
// folder it changes itself. The message is not lost for it: whoever sends it can try again.

import { HostError } from '../errors'
import { t } from '../i18n'

const REASON = 'folder_busy'

/** `title` names the work that is changing the folder. */
export function folderBusy(title: string): HostError {
  return new HostError('busy', t('bot.work.folderBusy', { title }), { reason: REASON })
}

export function isFolderBusy(error: unknown): boolean {
  return (
    error instanceof HostError && (error.data as { reason?: unknown } | null)?.reason === REASON
  )
}
