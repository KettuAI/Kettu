// Skipping a Kettu version, or stopping to, on one computer or several, from the update cards and
// Settings › Updates. Each computer keeps its own skip.

import { skippableVersion } from '@shared/updates'
import { toast, undoToast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { errorMessage } from '@renderer/lib/host'
import { skipKettuVersion, useFleetUpdatesStore } from '@renderer/stores/fleet-updates'
import { useUpdatesStore } from '@renderer/stores/updates'

/** What one computer (null: this one) can skip now; null too when its Kettu is too old to. */
function skippableOn(hostId: string | null): string | null {
  return skippableVersion(
    hostId === null
      ? useUpdatesStore.getState().status
      : useFleetUpdatesStore.getState().remoteStatuses[hostId],
  )
}

/** Says that a skip, of Kettu's version or an agent's, could not be changed. */
export function skipFailed(error: unknown): void {
  toast(i18n.t('updates:version.skipFailed'), undefined, {
    description: errorMessage(error),
    tone: 'warning',
  })
}

/** Skips what each of these computers offers now, and says so with Undo. */
export async function skipVersionOn(hostIds: readonly (string | null)[]): Promise<void> {
  const targets = hostIds.flatMap((hostId) => {
    const version = skippableOn(hostId)
    return version ? [{ hostId, version }] : []
  })
  const results = await Promise.allSettled(
    targets.map(({ hostId, version }) => skipKettuVersion(hostId, version)),
  )
  const done = targets.filter((_, index) => results[index]!.status === 'fulfilled')
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) skipFailed(failure.reason)
  if (done.length === 0) return
  const versions = [...new Set(done.map(({ version }) => version))]
  const installs = results.some(
    (result) => result.status === 'fulfilled' && result.value.skippedInstallsOnQuit,
  )
  undoToast(
    {
      title: i18n.t('updates:version.skippedToast', { version: versions.join(', ') }),
      description: i18n.t(
        installs ? 'updates:version.skippedInstalls' : 'updates:version.skippedToastDesc',
      ),
    },
    {
      label: i18n.t('updates:review.undo'),
      onClick: () => {
        for (const { hostId } of done) void stopSkippingOn(hostId)
      },
    },
    { id: 'kettu-version-skipped' },
  )
}

export async function stopSkippingOn(hostId: string | null): Promise<void> {
  await skipKettuVersion(hostId, null).catch(skipFailed)
}
