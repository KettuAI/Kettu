// Executes multi-artifact soft delete (with Undo), restore, and permanent deletion across hosts.

import { Delete02Icon } from '@hugeicons/core-free-icons'
import { CLOUDFLARE_FREE_WORKERS } from '@shared/sharing'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import {
  deleteArtifact,
  eraseArtifact,
  restoreArtifact,
  type BatchArtifactTarget,
} from '@renderer/stores/artifacts'
import { artifactHostNameNow, artifactSharing, isArtifactHostConnected } from './artifact-host'
import { runBatchArtifactOp, type BatchArtifactOpResult } from './batch-selection'
import { deletedToast } from './menu-entries'

function offlineReason(id: string): string | null {
  if (isArtifactHostConnected(id)) return null
  const host = artifactHostNameNow(id)
  return host
    ? i18n.t('artifacts:batch.hostOfflineNamed', { host })
    : i18n.t('artifacts:batch.hostOfflineLocal')
}

async function unpublishOrThrow(id: string): Promise<void> {
  const result = await artifactSharing(id).unpublish(id)
  if ('failed' in result) {
    throw new Error(
      i18n.t(`artifacts:share.failures.${result.failed}`, { count: CLOUDFLARE_FREE_WORKERS }),
    )
  }
}

/** Moves multiple artifacts to Recently deleted and offers an Undo toast for every item moved. */
export async function runBatchSoftDelete(
  items: readonly BatchArtifactTarget[],
  options: { unpublishPublished?: boolean } = {},
): Promise<BatchArtifactOpResult> {
  const result = await runBatchArtifactOp(
    items,
    async (item) => {
      if (options.unpublishPublished && item.published) {
        await unpublishOrThrow(item.id)
      }
      await deleteArtifact(item.id)
    },
    { preflight: (item) => offlineReason(item.id), formatError: errorMessage },
  )

  const succeededSet = new Set(result.succeededIds)
  const succeededItems = items.filter((item) => succeededSet.has(item.id))
  const total = result.succeededIds.length + result.failedIds.length

  if (result.succeededIds.length > 0 && result.failedIds.length === 0) {
    if (succeededItems.length === 1) {
      const single = succeededItems[0]!
      deletedToast(single.id, single.title)
    } else {
      toast(
        i18n.t('artifacts:batch.movedToTrash', { count: succeededItems.length }),
        {
          label: i18n.t('artifacts:menu.undo'),
          onClick: () => void runBatchRestore(succeededItems),
        },
        { icon: Delete02Icon },
      )
    }
  } else if (result.succeededIds.length > 0 && result.failedIds.length > 0) {
    toast(
      i18n.t('artifacts:batch.movedToTrashPartial', {
        done: result.succeededIds.length,
        total,
        skipped: result.failedIds.length,
      }),
      {
        label: i18n.t('artifacts:menu.undo'),
        onClick: () => void runBatchRestore(succeededItems),
      },
      { tone: 'warning', description: result.firstError ?? undefined },
    )
  } else if (result.failedIds.length > 0) {
    toast(i18n.t('artifacts:batch.deleteFailed'), undefined, {
      tone: 'warning',
      description: result.firstError ?? undefined,
    })
  }

  return result
}

/** Restores multiple artifacts from Recently deleted, continuing past unreachable hosts. */
export async function runBatchRestore(
  items: readonly Pick<BatchArtifactTarget, 'id'>[],
): Promise<BatchArtifactOpResult> {
  const result = await runBatchArtifactOp(items, (item) => restoreArtifact(item.id), {
    preflight: (item) => offlineReason(item.id),
    formatError: errorMessage,
  })

  const total = result.succeededIds.length + result.failedIds.length
  if (result.succeededIds.length > 0 && result.failedIds.length === 0) {
    toast(i18n.t('artifacts:batch.restored', { count: result.succeededIds.length }), undefined, {
      tone: 'success',
    })
  } else if (result.succeededIds.length > 0 && result.failedIds.length > 0) {
    toast(
      i18n.t('artifacts:batch.restoredPartial', {
        done: result.succeededIds.length,
        total,
        skipped: result.failedIds.length,
      }),
      undefined,
      { tone: 'warning', description: result.firstError ?? undefined },
    )
  } else if (result.failedIds.length > 0) {
    toast(i18n.t('artifacts:batch.restoreFailed'), undefined, {
      tone: 'warning',
      description: result.firstError ?? undefined,
    })
  }

  return result
}

/** Permanently erases multiple artifacts from Recently deleted, skipping unreachable hosts cleanly. */
export async function runBatchErase(
  items: readonly BatchArtifactTarget[],
  options: { mode: 'selected' | 'emptyTrash'; unpublishPublished?: boolean },
): Promise<BatchArtifactOpResult> {
  const result = await runBatchArtifactOp(
    items,
    async (item) => {
      if (options.unpublishPublished && item.published) {
        await unpublishOrThrow(item.id)
      }
      await eraseArtifact(item.id)
    },
    { preflight: (item) => offlineReason(item.id), formatError: errorMessage },
  )

  const total = result.succeededIds.length + result.failedIds.length
  if (result.succeededIds.length > 0 && result.failedIds.length === 0) {
    toast(
      i18n.t(
        options.mode === 'emptyTrash' ? 'artifacts:batch.emptiedTrash' : 'artifacts:batch.erased',
        { count: result.succeededIds.length },
      ),
      undefined,
      { tone: 'success' },
    )
  } else if (result.succeededIds.length > 0 && result.failedIds.length > 0) {
    toast(
      i18n.t('artifacts:batch.erasedPartial', {
        done: result.succeededIds.length,
        total,
        skipped: result.failedIds.length,
      }),
      undefined,
      { tone: 'warning', description: result.firstError ?? undefined },
    )
  } else if (result.failedIds.length > 0) {
    toast(i18n.t('artifacts:batch.eraseFailed'), undefined, {
      tone: 'warning',
      description: result.firstError ?? undefined,
    })
  }

  return result
}
