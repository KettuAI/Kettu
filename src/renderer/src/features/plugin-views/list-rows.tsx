import { memo, useMemo } from 'react'
import { MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  PluginListGroup,
  PluginProgress,
  PluginViewAction,
  PluginViewRow,
} from '@shared/plugin-views'
import { Bar } from '@renderer/components/ui/bar'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@renderer/components/ui/empty'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { duration } from '@renderer/lib/format'
import { pageGlide } from '@renderer/lib/row-glide'
import { useSeconds } from '@renderer/lib/use-now'
import { Badges, ViewGlyph } from './parts'
import { VIEW_ICONS } from './icons'
import { chunksOf, useChunk } from './row-chunk'
import { toneFill } from './tones'
import { busyKey, type ActionHandle } from './use-plugin-view'

const glideRows = pageGlide('.kpv-row:has(> button.kpv-row__main)')
/** A row's height until its part of the list was drawn once. */
const ROW_HEIGHT = 58

/** How far something is, in the color of its tone. */
export function ProgressBar({ progress, label }: { progress: PluginProgress; label?: string }) {
  const { done, total, tone } = progress
  return (
    <Bar
      className="kpv-bar-fill"
      value={(done / total) * 100}
      label={label}
      style={toneFill(tone)}
    />
  )
}

/** The time since a moment, second by second. */
export function RunningSince({ since }: { since: number }) {
  return <>{duration(Math.max(0, useSeconds() - since))}</>
}

/** Every action of a row, for the ones its click does not run. */
export function RowMenu({
  title,
  actions,
  row,
  block,
  handle,
}: {
  title: string
  actions: PluginViewAction[]
  row: string
  block?: string
  handle: ActionHandle
}) {
  const { t } = useTranslation('plugin-views')
  return (
    <div className="kpv-row__more">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="quiet"
              size="icon-sm"
              aria-label={t('moreFor', { title })}
              title={t('more')}
            />
          }
        >
          <Glyph icon={MoreHorizontalIcon} size={15} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {actions.map((action) => (
            <DropdownMenuItem
              key={action.id}
              variant={action.destructive ? 'destructive' : 'default'}
              disabled={action.disabled || handle.busy !== null}
              onClick={() => handle.run(action, { row, ...(block ? { block } : {}) })}
            >
              {action.icon && <MenuGlyph icon={VIEW_ICONS[action.icon]} />}
              {action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

const ListRow = memo(function ListRow({
  row,
  block,
  handle,
}: {
  row: PluginViewRow
  block?: string
  handle: ActionHandle
}) {
  const first = row.actions?.[0]
  const extra = { row: row.id, ...(block ? { block } : {}) }
  const text = (
    <>
      <ViewGlyph icon={row.icon} />
      <span className="kpv-row__text">
        <span className="kpv-row__title">
          <span title={row.title}>{row.title}</span>
          <Badges badges={row.badges} />
        </span>
        {row.subtitle && (
          <span
            className="kpv-row__sub"
            data-mono={row.mono || undefined}
            data-lines={row.subtitle.includes('\n') || undefined}
            title={row.subtitle}
          >
            {row.subtitle}
          </span>
        )}
        {row.progress && <ProgressBar progress={row.progress} label={row.title} />}
      </span>
      {(row.end || row.since !== undefined) && (
        <span className="kpv-row__end">
          {row.end}
          {row.since !== undefined && (
            <span className="kpv-row__since">
              <RunningSince since={row.since} />
            </span>
          )}
        </span>
      )}
    </>
  )
  return (
    <li className="kpv-row">
      {first ? (
        <button
          type="button"
          className="kpv-row__main focus-ring"
          disabled={first.disabled || handle.busy !== null}
          aria-busy={handle.busy === busyKey(first, extra) || undefined}
          onClick={() => handle.run(first, extra)}
        >
          {text}
        </button>
      ) : (
        <div className="kpv-row__main" data-selectable="">
          {text}
        </div>
      )}
      {(row.actions?.length ?? 0) > 1 && (
        <RowMenu
          title={row.title}
          actions={row.actions!}
          row={row.id}
          block={block}
          handle={handle}
        />
      )}
    </li>
  )
})

function RowChunk({
  rows,
  first,
  block,
  handle,
}: {
  rows: PluginViewRow[]
  first: boolean
  block?: string
  handle: ActionHandle
}) {
  const { ref, drawn, height } = useChunk<HTMLUListElement>(first)
  return (
    <ul
      ref={ref}
      className="kpv-chunk"
      style={drawn ? undefined : { height: height ?? rows.length * ROW_HEIGHT }}
    >
      {drawn && rows.map((row) => <ListRow key={row.id} row={row} block={block} handle={handle} />)}
    </ul>
  )
}

/** The rows as they are drawn: those of no group first, then each group's under its heading. */
function sections(rows: PluginViewRow[], groups: PluginListGroup[] = []) {
  const byGroup = new Map<string | undefined, PluginViewRow[]>()
  for (const row of rows) {
    const those = byGroup.get(row.group)
    if (those) those.push(row)
    else byGroup.set(row.group, [row])
  }
  return [
    { group: undefined, rows: byGroup.get(undefined) ?? [] },
    ...groups.map((group) => ({ group, rows: byGroup.get(group.id) ?? [] })),
  ].filter((section) => section.rows.length > 0)
}

/** Rows with a hairline between them; the first action of a row runs when it is clicked. */
export function ListRows({
  rows,
  groups,
  truncated,
  empty,
  block,
  handle,
}: {
  rows: PluginViewRow[]
  groups?: PluginListGroup[]
  truncated?: boolean
  empty?: { title: string; description?: string }
  /** The block of a page the list is. */
  block?: string
  handle: ActionHandle
}) {
  const { t } = useTranslation('plugin-views')
  const parts = useMemo(
    () => sections(rows, groups).map((part) => ({ ...part, chunks: chunksOf(part.rows) })),
    [rows, groups],
  )
  if (rows.length === 0) {
    return (
      <Empty className="kpv-state">
        <EmptyHeader>
          <EmptyTitle data-selectable="">{empty?.title ?? t('empty')}</EmptyTitle>
          {empty?.description && (
            <EmptyDescription data-selectable="">{empty.description}</EmptyDescription>
          )}
        </EmptyHeader>
      </Empty>
    )
  }
  return (
    <>
      <div ref={glideRows} className="kpv-list">
        {parts.map(({ group, chunks }, i) => (
          <section key={group?.id ?? ''} className="kpv-group" aria-label={group?.title}>
            {group && (
              <h3 className="kpv-group__head" data-selectable="">
                <span>{group.title}</span>
                {group.end && <small>{group.end}</small>}
              </h3>
            )}
            {chunks.map((chunk, n) => (
              <RowChunk
                key={n}
                rows={chunk}
                first={i === 0 && n === 0}
                block={block}
                handle={handle}
              />
            ))}
          </section>
        ))}
      </div>
      {truncated && <p className="kpv-note">{t('truncated', { count: rows.length })}</p>}
    </>
  )
}
