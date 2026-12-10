// The Overview page: the tasks and sessions that are ready to take, need an answer, run or
// stopped, over one set of rows in three views to switch between.

import type { ReactNode } from 'react'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { Calendar03Icon, InboxIcon, WorkflowSquare03Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { SettingsStyles } from '@renderer/features/routines/kit'
import { basename } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { returnedTo, useViewStore } from '@renderer/stores/view'
import { FlowRow, FlowTable } from './flow-view'
import { InboxView } from './inbox-view'
import { countByState, STATES, type OverviewRow, type OverviewState } from './model'
import { TimelineRow, TimelineTable } from './timeline-view'
import {
  useOverviewBadge,
  useOverviewData,
  useOverviewPrefs,
  useOverviewUiStore,
  useTaskViews,
  type GroupBy,
  type OverviewView,
} from './use-overview'
import './overview.css'

const VIEW_ICON = { inbox: InboxIcon, flow: WorkflowSquare03Icon, timeline: Calendar03Icon }
const VIEWS: readonly OverviewView[] = ['inbox', 'flow', 'timeline']

export default function OverviewPage() {
  const { t } = useTranslation('overview')
  const loaded = useSessionsStore((s) => s.loaded)
  const recentLimit = useOverviewUiStore((s) => s.recentLimit)
  const showMoreRecent = useOverviewUiStore((s) => s.showMoreRecent)
  const { activeRows, recentRows, recentTotal, recentHasMore, allRows } =
    useOverviewData(recentLimit)
  const badge = useOverviewBadge()
  const [prefs, setPrefs] = useOverviewPrefs()
  const filter = useOverviewUiStore((s) => s.filter)
  const setFilter = useOverviewUiStore((s) => s.setFilter)
  const resetSeq = useViewStore((s) => s.sidebarResetSeq.overview)
  const scroller = useRef<HTMLDivElement>(null)
  const prevResetSeqRef = useRef(resetSeq)
  useTaskViews(allRows)
  const counts: Record<OverviewState, number> = {
    ...countByState(activeRows),
    recent: recentTotal,
  }
  const totalCount = activeRows.length + recentTotal
  const shown = filter === 'all' ? allRows : allRows.filter((row) => row.state === filter)
  const table = prefs.view !== 'inbox'
  const hasContent = activeRows.length > 0 || badge.waiting > 0 || recentTotal > 0
  const subtitle =
    prefs.view === 'inbox'
      ? badge.waiting > 0 && badge.ready > 0
        ? t('inbox.subBoth', { waiting: badge.waiting, ready: badge.ready })
        : badge.waiting > 0
          ? t('inbox.subWaiting', { count: badge.waiting })
          : badge.ready > 0
            ? t('inbox.subReady', { count: badge.ready })
            : activeRows.length > 0
              ? t('description', { count: activeRows.length })
              : recentTotal > 0
                ? t('subtitleRecent', { count: recentTotal })
                : t('description', { count: 0 })
      : activeRows.length > 0
        ? t('description', { count: activeRows.length })
        : recentTotal > 0
          ? t('subtitleRecent', { count: recentTotal })
          : t('description', { count: 0 })

  // 从其他会话或页面切回概览页时恢复滚动位置。
  useLayoutEffect(() => {
    const view = scroller.current
    if (!view || !loaded) return
    if (returnedTo({ kind: 'overview' })) {
      view.scrollTo({ top: useOverviewUiStore.getState().scrollTop })
    }
  }, [loaded])

  // 在概览页内再次点击侧边栏「概览」时，重置临时状态筛选并回到顶部。
  useEffect(() => {
    if (resetSeq === prevResetSeqRef.current) return
    prevResetSeqRef.current = resetSeq
    useOverviewUiStore.getState().resetSessionView()
    scroller.current?.scrollTo({ top: 0 })
  }, [resetSeq])

  return (
    <div
      ref={scroller}
      className="k-scroll"
      onScroll={(event) => {
        useOverviewUiStore.getState().setScrollTop(event.currentTarget.scrollTop)
      }}
    >
      <SettingsStyles />
      <div aria-hidden className="k-drag app-region-drag" />
      <div className="ui-as-page k-ov" data-view={prefs.view}>
        <header className="k-ov__head">
          <span>
            <h1 className="ui-as-page-title">{t('title')}</h1>
            <p className="ui-as-page-sub">{subtitle}</p>
          </span>
          <span className="k-ov__tools app-region-no-drag">
            {prefs.view === 'flow' && (
              <SegmentedControl<GroupBy>
                aria-label={t('groupBy.label')}
                value={prefs.groupBy}
                onChange={(groupBy) => setPrefs({ groupBy })}
                segments={[
                  { value: 'state', label: t('groupBy.state') },
                  { value: 'project', label: t('groupBy.project') },
                ]}
              />
            )}
            <SegmentedControl<OverviewView>
              aria-label={t('views.label')}
              value={prefs.view}
              onChange={(view) => setPrefs({ view })}
              segments={VIEWS.map((view) => ({
                value: view,
                label: (
                  <span className="k-ov-view">
                    <Icon icon={VIEW_ICON[view]} size={14} />
                    {t(`views.${view}`)}
                  </span>
                ),
              }))}
            />
          </span>
        </header>

        {!loaded ? null : !hasContent ? (
          <div className="k-ov-empty">
            <EmptyState bare tall title={t('empty.title')} text={t('empty.text')} />
          </div>
        ) : (
          <>
            {table && (
              <div className="k-ov-counts" role="tablist" aria-label={t('filter.label')}>
                {STATES.map((state) => (
                  <button
                    key={state}
                    type="button"
                    role="tab"
                    aria-selected={filter === state}
                    data-state={state}
                    onClick={() => setFilter(filter === state ? 'all' : state)}
                  >
                    <b>{counts[state]}</b>
                    <span>{t(`states.${state}`)}</span>
                  </button>
                ))}
                <button
                  type="button"
                  role="tab"
                  aria-selected={filter === 'all'}
                  data-state="all"
                  onClick={() => setFilter('all')}
                >
                  <b>{totalCount}</b>
                  <span>{t('filter.all')}</span>
                </button>
              </div>
            )}
            {prefs.view === 'inbox' ? (
              <InboxView
                rows={activeRows}
                recentRows={recentRows}
                recentTotal={recentTotal}
                recentHasMore={recentHasMore}
                onShowMoreRecent={showMoreRecent}
              />
            ) : prefs.view === 'flow' ? (
              <FlowTable>
                <Groups rows={shown} by={prefs.groupBy} recentTotal={recentTotal}>
                  {(row, project) => <FlowRow key={row.key} row={row} project={project} />}
                </Groups>
              </FlowTable>
            ) : (
              <TimelineTable>
                <Groups rows={shown} by="state" recentTotal={recentTotal}>
                  {(row, project) => <TimelineRow key={row.key} row={row} project={project} />}
                </Groups>
              </TimelineTable>
            )}
            {table && recentHasMore && (filter === 'all' || filter === 'recent') && (
              <div className="k-ov-table-more">
                <button type="button" className="k-ov-load-more" onClick={showMoreRecent}>
                  {t('recent.showMore', { count: recentTotal - recentRows.length })}
                </button>
              </div>
            )}
            {table && shown.length === 0 && <p className="k-ov-clear">{t('filter.none')}</p>}
          </>
        )}
      </div>
    </div>
  )
}

/** The rows under their state's head, or under their project's with its states counted. */
function Groups({
  rows,
  by,
  recentTotal,
  children,
}: {
  rows: OverviewRow[]
  by: GroupBy
  recentTotal?: number
  children: (row: OverviewRow, project: boolean) => ReactNode
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('sidebar')
  const bots = useBotsStore((s) => s.byId)
  if (by === 'state') {
    return STATES.map((state) => {
      const list = rows.filter((row) => row.state === state)
      if (list.length === 0) return null
      const headingCount = state === 'recent' ? (recentTotal ?? list.length) : list.length
      return (
        <section key={state} aria-label={t(`states.${state}`)}>
          <h2 className="k-ov-gh" data-state={state}>
            <i />
            <b>{t(`states.${state}`)}</b>
            <span>{headingCount}</span>
            <small>{t(`stateNotes.${state}`)}</small>
          </h2>
          {list.map((row) => children(row, true))}
        </section>
      )
    })
  }
  const projects = new Map<string, { name: string; rows: OverviewRow[] }>()
  for (const row of rows) {
    if (row.kind === 'session' && row.node.summary.origin === 'bot_main') {
      const botId = row.node.summary.bot?.botId ?? ''
      const key = botId ? `bot:${botId}` : row.projectPath
      const name =
        (botId ? bots[botId]?.name : undefined) ??
        row.node.summary.bot?.botName ??
        basename(hostPath(row.projectPath))
      const existing = projects.get(key)
      if (existing) existing.rows.push(row)
      else projects.set(key, { name, rows: [row] })
      continue
    }
    const scratch =
      (row.kind === 'session' && row.node.summary.scratch) ||
      (row.kind === 'routine' && (row.node ? row.node.summary.scratch : row.projectPath === ''))
    const key = scratch ? '' : row.projectPath
    const name = key === '' ? ts('project.noProject') : basename(hostPath(key))
    const existing = projects.get(key)
    if (existing) existing.rows.push(row)
    else projects.set(key, { name, rows: [row] })
  }
  return [...projects].map(([key, { name, rows: list }]) => {
    const counts = countByState(list)
    return (
      <section key={key} aria-label={name}>
        <h2 className="k-ov-gh">
          <b>{name}</b>
          <span className="k-ov-roll">
            {STATES.filter((state) => counts[state] > 0).map((state: OverviewState) => (
              <span key={state} data-state={state}>
                <i />
                {counts[state]} {t(`states.${state}`).toLowerCase()}
              </span>
            ))}
          </span>
        </h2>
        {list.map((row) => children(row, false))}
      </section>
    )
  })
}
