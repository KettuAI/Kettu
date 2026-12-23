// Saving an artifact back to the Office file it was opened from: asked first unless the user said
// not to for that file, or when the file changed outside Kettu, and kept in sync when asked.

import type { ArtifactOfficeFile, OfficeLoss } from '@shared/artifact-office-file'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { askArtifactDialog } from '@renderer/stores/artifacts'

/** Writes `version` over the file, or asks first; `sync` keeps writing later versions there. */
export function saveBack(
  id: string,
  version: number,
  file: ArtifactOfficeFile,
  sync: boolean,
): void {
  if (file.ask) {
    askArtifactDialog({ kind: 'saveBack', id, version, file, sync })
    return
  }
  void host('artifacts.saveBack', { id, version, sync }).then(
    ({ path }) => toast(i18n.t(`artifacts:saveBack.${sync ? 'syncing' : 'saved'}`, { path })),
    (error: unknown) =>
      errorCode(error) === 'conflict'
        ? askArtifactDialog({ kind: 'saveBack', id, version, file, sync, changed: true })
        : toast(errorMessage(error), undefined, { tone: 'warning' }),
  )
}

/** Stops writing new versions to the file, which stays linked. */
export function stopSaveBackSync(id: string, file: ArtifactOfficeFile): void {
  void host('artifacts.stopSync', { id }).then(
    () => toast(i18n.t('artifacts:saveBack.stopped', { path: file.path })),
    (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }),
  )
}

/** Each thing of a file that was not read in, as "2 pictures". */
export function lossItems(lost: readonly OfficeLoss[]): string[] {
  return lost.map(({ kind, count }) =>
    i18n.t(`artifacts:saveBack.loss.${kind}`, {
      count,
      // A kind only a newer host knows.
      defaultValue: i18n.t('artifacts:saveBack.loss.more', { count: 1 }),
    }),
  )
}

/** The most kinds of loss a menu names. */
const NAMED_LOSSES = 3

/** Why the file cannot be saved back; undefined when it can. */
export function saveBackBlocked(file: ArtifactOfficeFile): string | undefined {
  if (!file.lost?.length) return undefined
  const items = lossItems(file.lost.slice(0, NAMED_LOSSES))
  const more = file.lost.length - NAMED_LOSSES
  if (more > 0) items.push(i18n.t('artifacts:saveBack.loss.more', { count: more }))
  return i18n.t('artifacts:saveBack.incomplete', {
    items: new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(items),
  })
}

/**
 * Syncing stopped on its own since the file changed outside Kettu or was not all read in; the file
 * is left as it is.
 */
export function saveBackSyncStopped(path: string, reason: 'changed' | 'incomplete'): void {
  const file = path.slice(path.lastIndexOf('/') + 1)
  if (reason === 'incomplete') {
    toast(i18n.t('artifacts:saveBack.syncIncomplete', { file }), undefined, {
      tone: 'warning',
      description: i18n.t('artifacts:saveBack.syncIncompleteDescription'),
    })
    return
  }
  toast(i18n.t('artifacts:saveBack.syncStopped', { file }), undefined, {
    tone: 'warning',
    description: i18n.t('artifacts:saveBack.syncStoppedDescription'),
  })
}
