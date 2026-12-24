import type { TFunction } from 'i18next'
import type { GitStatus, StashEntry } from '@shared/git'
import type { HistoryScope } from '@shared/git-history-graph'

export type HistorySource =
  | { kind: 'all' }
  | { kind: 'local'; name: string }
  | { kind: 'remote'; fullName: string; displayName: string }
  | { kind: 'tag'; name: string; oid: string }
  | { kind: 'stash'; entry: StashEntry }

export function historySourceKey(source: HistorySource): string {
  switch (source.kind) {
    case 'all':
      return 'all'
    case 'local':
      return `local:${source.name}`
    case 'remote':
      return `remote:${source.fullName}`
    case 'tag':
      return `tag:${source.name}`
    case 'stash':
      return `stash:${source.entry.ref}:${source.entry.oid}`
  }
}

export function historySourceLabel(source: HistorySource, t: TFunction<'git'>): string {
  switch (source.kind) {
    case 'all':
      return t('pane.history.allBranches')
    case 'local':
      return source.name
    case 'remote':
      return source.displayName
    case 'tag':
      return source.name
    case 'stash':
      return source.entry.message || source.entry.ref
  }
}

export function historySourceGraphTarget(
  source: HistorySource,
  status: GitStatus,
  fallbackScope: HistoryScope,
): { scope: HistoryScope; ref: string | null } {
  switch (source.kind) {
    case 'all':
      return { scope: 'all', ref: null }
    case 'local':
      if (status.head.branch !== null && source.name === status.head.branch) {
        return { scope: 'branch', ref: null }
      }
      return { scope: 'all', ref: `refs/heads/${source.name}` }
    case 'remote':
      return { scope: 'all', ref: `refs/remotes/${source.fullName}` }
    case 'tag':
      return { scope: 'all', ref: `refs/tags/${source.name}` }
    case 'stash':
      return { scope: fallbackScope, ref: null }
  }
}
