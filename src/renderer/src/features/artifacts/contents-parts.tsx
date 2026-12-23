// What the contents card of every kind has besides its rows: the filter over them, the hint under
// them while the card pops over the content, and a plain list for a kind whose places hold no others.

import { useMemo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { TreeView, type TreeNode } from '@renderer/components/affect/tree-view'
import { setViewerState, useViewerState, type PagesFilter } from '@renderer/stores/artifact-viewer'
import { RowMarks } from './row-marks'
import { useTreeGlide } from './tree-glide'
import { ViewerSlot } from './viewer-shell'
import { useShell } from './viewer-shell-context'
import { NoneHere } from './viewer-states'

/** All of it, what changed, or what has comments. */
export function ContentsFilter({
  artifactId,
  label,
  changed,
  comments,
}: {
  artifactId: string
  label: string
  /** How many changed, and how many comments are open. */
  changed: number
  comments: number
}) {
  const { t } = useTranslation('artifacts')
  const filter = useViewerState(artifactId, (s) => s.pagesFilter)
  return (
    <div className="k-pages__filter">
      <SegmentedControl<PagesFilter>
        variant="tray"
        size="sm"
        fullWidth
        aria-label={label}
        value={filter}
        onChange={(next) => setViewerState(artifactId, { pagesFilter: next })}
        options={[
          { value: 'all', label: t('pages.all') },
          { value: 'changed', label: t('pages.changed'), count: changed || undefined },
          { value: 'comments', label: t('pages.comments'), count: comments || undefined },
        ]}
      />
    </div>
  )
}

/** The keys that work in the card while it pops over the content. */
export function ContentsFoot() {
  const { t } = useTranslation('artifacts')
  if (!useShell().leftCard?.popped) return null
  return (
    <div className="k-pages__foot">
      <kbd>↑</kbd>
      <kbd>↓</kbd>
      <span>{t('pages.popMove')}</span>
      <kbd>↵</kbd>
      <span>{t('pages.popGo')}</span>
      <span className="k-pages__foot-sp" />
      <span>{t('pages.closesOnPick')}</span>
    </div>
  )
}

/** One place in a plain list: a sheet of a workbook, a page of a website. */
export interface ContentsRow {
  id: string
  name: string
  /** Quietly after the name: a file's page title. */
  note?: string
  /** It changed, whether or not it is still marked. */
  changed: boolean
  /** Which version changed it, in words, while it is marked. */
  mark: string | null
  comments: number
  writer?: ReactNode
}

/** The contents of a kind whose places hold no others, in the viewer's contents card. */
export function ListCard({
  artifactId,
  label,
  rows,
  current,
  onPick,
}: {
  artifactId: string
  label: string
  rows: readonly ContentsRow[]
  current: string | null
  onPick: (id: string) => void
}) {
  const { t } = useTranslation('artifacts')
  const left = useShell().leftCard
  const filter = useViewerState(artifactId, (s) => s.pagesFilter)
  const [, attachTree] = useTreeGlide()
  const items = useMemo<TreeNode[]>(
    () =>
      rows
        .filter(
          (row) => filter === 'all' || (filter === 'changed' ? row.changed : row.comments > 0),
        )
        .map((row) => ({
          id: row.id,
          label: row.name,
          note: row.note,
          meta: <RowMarks writer={row.writer} comments={row.comments} changed={row.mark} />,
        })),
    [rows, filter],
  )
  return (
    <ViewerSlot slot="left">
      <div className="k-pages">
        <ContentsFilter
          artifactId={artifactId}
          label={label}
          changed={rows.filter((row) => row.changed).length}
          comments={rows.reduce((sum, row) => sum + row.comments, 0)}
        />
        <div ref={attachTree} className="k-pages__tree" data-flat="">
          {items.length === 0 && filter !== 'all' ? (
            <NoneHere
              text={filter === 'changed' ? t('outline.noChanges') : t('outline.noComments')}
              onShowAll={() => setViewerState(artifactId, { pagesFilter: 'all' })}
            />
          ) : (
            <TreeView
              items={items}
              selected={current}
              onSelect={(id) => {
                onPick(id)
                if (left?.popped) left.setShown(false)
              }}
              guides={false}
              aria-label={label}
            />
          )}
        </div>
        <ContentsFoot />
      </div>
    </ViewerSlot>
  )
}
