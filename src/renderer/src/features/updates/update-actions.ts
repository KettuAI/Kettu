import { resolveAppNoticeReleaseNotesTarget } from '@shared/updates'
import { errorMessage } from '@renderer/lib/host'
import { openReleaseNotes, restartToUpdate, useUpdatesStore } from '@renderer/stores/updates'
import type { AppUpdateAction, AppUpdateNotice } from './app-updates'

/** A small button's shape on the card and in its list. */
export const CARD_BUTTON = 'rounded-lg px-2.25'

/** Runs the app update action in-app (including opening the Release Notes modal). */
export function runAppAction(action: AppUpdateAction | null, notice?: AppUpdateNotice): void {
  if (action === 'restart') restartToUpdate()
  if (action === 'whats-new' && notice) {
    const current = useUpdatesStore.getState().status?.current ?? null
    openReleaseNotes(
      resolveAppNoticeReleaseNotesTarget({
        notice,
        currentVersion: current,
      }),
    )
  }
  if (action === 'update' || action === 'download') {
    void window.kettu.updates
      .download()
      .catch((error: unknown) =>
        console.warn(`Could not download the update: ${errorMessage(error)}`),
      )
  }
}
