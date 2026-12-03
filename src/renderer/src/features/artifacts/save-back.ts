// Saving an artifact back to the Office file it was opened from: asked first unless the user said
// not to for that file, or when the file changed outside Kettu, and kept in sync when asked.

import type { ArtifactOfficeFile } from '@shared/artifact-office-file'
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

/** Syncing stopped on its own since the file changed outside Kettu; the file is left as it is. */
export function saveBackSyncStopped(path: string): void {
  const file = path.slice(path.lastIndexOf('/') + 1)
  toast(i18n.t('artifacts:saveBack.syncStopped', { file }), undefined, {
    tone: 'warning',
    description: i18n.t('artifacts:saveBack.syncStoppedDescription'),
  })
}
