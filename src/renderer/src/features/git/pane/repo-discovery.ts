import type { TFunction } from 'i18next'
import type { ProjectDeepScanProgress, ProjectDeepScanResult } from '@shared/agent-host'
import { toast } from '@renderer/components/ui/toast'

/** Formats live deep-scan progress for the repository switcher and empty Git pane states. */
export function formatDeepScanProgress(
  t: TFunction<'git'>,
  progress: Pick<ProjectDeepScanProgress, 'scannedDirs' | 'maxDirs' | 'foundCount'>,
): string {
  if (progress.foundCount > 0) {
    return t('repos.deepSearchingFound', {
      scanned: progress.scannedDirs,
      max: progress.maxDirs,
      count: progress.foundCount,
      found: progress.foundCount,
    })
  }
  return t('repos.deepSearching', {
    scanned: progress.scannedDirs,
    max: progress.maxDirs,
  })
}

/** Reports the outcome of an on-demand deep repository scan via toast feedback. */
export function notifyDeepScanResult(t: TFunction<'git'>, result: ProjectDeepScanResult): void {
  if (result.cancelled) {
    toast(t('repos.deepSearchCancelled'))
    return
  }
  if (result.added.length > 0) {
    toast(
      result.truncated
        ? t('repos.deepSearchTruncatedAdded', {
            count: result.added.length,
            maxDirs: result.maxDirs,
          })
        : t('repos.deepSearchAdded', { count: result.added.length }),
      undefined,
      { tone: 'success' },
    )
    return
  }
  if (result.truncated) {
    toast(t('repos.deepSearchTruncatedNone', { maxDirs: result.maxDirs }), undefined, {
      tone: 'warning',
    })
    return
  }
  toast(t('repos.deepSearchNone', { depth: result.maxDepth }))
}
