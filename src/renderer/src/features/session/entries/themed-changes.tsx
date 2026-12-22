import type { ReactNode, Ref } from 'react'
import { useTranslation } from 'react-i18next'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { press, type Press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'

/** The card of a turn's changed files as the theme draws it, around the list Kettu draws. */
export function ThemedChanges({
  of,
  files,
  repositories = 0,
  totals,
  undone,
  open,
  onToggle,
  undo,
  review = null,
  commit = null,
  list,
  listRef,
  dialog,
  className,
  fallback,
}: {
  of: ActiveComponent<'thread.changes'>
  files: number
  repositories?: number
  totals: { insertions: number; deletions: number } | null
  undone: boolean
  open: boolean
  onToggle: () => void
  undo: Press | null
  review?: Press | null
  commit?: Press | null
  list: ReactNode
  listRef: Ref<HTMLDivElement>
  /** What Undo asks first. */
  dialog: ReactNode
  className: string | undefined
  fallback: ReactNode
}) {
  const { t } = useTranslation('session')
  return (
    <>
      <Themed
        of={of}
        data={{
          files,
          label: t('changes.files', { count: files }),
          ...(repositories > 0
            ? { repositories: t('changes.repositories', { count: repositories }) }
            : {}),
          ...(totals ? { added: totals.insertions, removed: totals.deletions } : {}),
          open,
          undone,
          ...(undo ? { undo: undo.label } : {}),
          ...(review ? { review: review.label } : {}),
          ...(commit ? { commit: commit.label } : {}),
        }}
        actions={{
          more: press({
            label: t(open ? 'changes.collapseCard' : 'changes.expandCard'),
            onPress: onToggle,
            more: { 'aria-expanded': open },
          }),
          undo: undo && press(undo),
          review: review && press(review),
          commit: commit && press(commit),
        }}
        parts={{
          list: open && (
            <div ref={listRef} className="k-block kettu-changes-list">
              {list}
            </div>
          ),
        }}
        root={{ render: <section aria-label={t('changes.label')} />, className }}
        fallback={fallback}
      />
      {dialog}
    </>
  )
}
