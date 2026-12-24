import { useTranslation } from 'react-i18next'

export interface HistoryLabels {
  thisBranch: string
  allBranches: string
  scopeLabel: string
  searchCommits: string
  searchPlaceholder: string
  previousMatch: string
  nextMatch: string
  closeSearch: string
  uncommittedChanges: string
  empty: string
  loadFailed: string
  retry: string
  loadingMore: string
  loadMore: string
  noChangedFiles: string
  newFile: string
  copyCommitId: string
  copied: string
  openDiff: (name: string) => string
}

/**
 * Localized strings for the History tab. Uses existing `git` catalog keys where present and
 * falls back to clean defaults until the new catalog keys land with the pane integration.
 */
export function useHistoryLabels(): HistoryLabels {
  const { t } = useTranslation('git')
  return {
    thisBranch: t('popover.onBranch', { defaultValue: 'This branch' }),
    allBranches: 'All branches',
    scopeLabel: 'History scope',
    searchCommits: 'Search commits',
    searchPlaceholder: 'Search commits',
    previousMatch: 'Previous match',
    nextMatch: 'Next match',
    closeSearch: 'Close search',
    uncommittedChanges: 'Uncommitted changes',
    empty: t('popover.unborn'),
    loadFailed: t('graph.loadFailed'),
    retry: t('pane.changes.retry'),
    loadingMore: t('graph.loadingMore'),
    loadMore: t('graph.loadMore'),
    noChangedFiles: t('graph.noChangedFiles'),
    newFile: 'New',
    copyCommitId: t('timeline.copyId'),
    copied: t('timeline.copied'),
    openDiff: (name: string) => t('timeline.openDiff', { name }),
  }
}
