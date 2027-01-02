// Main Overview & Inbox page (`main.kind === 'overview'`):
// - Segmented title-bar switcher between Overview (project-grouped live work) and Inbox
// - Kind filter tabs (collapsing to dropdown on narrow windows) and multi-select batch bar
// - Lazy right detail pane (440px for workflows, 392px for sessions/Bots/routines)
// - Pure local visibility/focus tracker driving the "While you were away" card

import '@renderer/features/inbox/inbox.css'
import './overview.css'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Archive03Icon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Folder01Icon,
  StopCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import { useInboxSenders } from '@renderer/features/inbox/senders-model'
import { useInboxRequests } from '@renderer/features/inbox/use-requests'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { TopBar } from '@renderer/features/shell/top-bar'
import { archivePickedWithUndo } from '@renderer/features/sidebar/archive-with-undo'
import { DeleteSessionDialog } from '@renderer/features/sidebar/session-menu'
import { DeleteTasksDialog } from '@renderer/features/tasks/delete-task-dialog'
import { errorMessage } from '@renderer/lib/host'
import { rowGlide } from '@renderer/lib/row-glide'
import { useNow } from '@renderer/lib/use-now'
import { OverviewAwayCard } from './overview-away-card'
import { OverviewDetailPane } from './overview-detail-pane'
import { useOverviewInboxModel } from './overview-inbox-model'
import { OverviewInboxView } from './overview-inbox-view'
import {
  useOverviewAwayCard,
  useOverviewModel,
  type OverviewAwaySummaryItem,
  type OverviewWorkItem,
} from './overview-model'
import { OverviewRow } from './overview-row'
import { OverviewStopDialog } from './overview-stop-dialog'
import { useOverviewUiStore, type OverviewFilterKind, type OverviewTab } from './overview-store'

const OVERVIEW_ROWS_GLIDE = rowGlide(
  '.k-ov-row',
  '[aria-current="true"]',
  (target, list) => target !== list && target.matches('.k-ov-group'),
)

const FILTER_ORDER: readonly OverviewFilterKind[] = ['all', 'flow', 'chat', 'bot', 'time']

export default function OverviewPage() {
  const { t, i18n } = useTranslation('overview')
  const narrow = useNarrowWindow()
  const now = useNow()

  const tab = useOverviewUiStore((s) => s.tab)
  const kind = useOverviewUiStore((s) => s.kind)
  const inboxProjectFilter = useOverviewUiStore((s) => s.inboxProjectFilter)
  const foldedProjects = useOverviewUiStore((s) => s.foldedProjects)
  const expandedSubs = useOverviewUiStore((s) => s.expandedSubs)
  const idleExpanded = useOverviewUiStore((s) => s.idleExpanded)
  const selectedKey = useOverviewUiStore((s) => s.selectedKey)
  const selectedStepId = useOverviewUiStore((s) => s.selectedStepId)
  const pickMode = useOverviewUiStore((s) => s.pickMode)
  const pickedKeys = useOverviewUiStore((s) => s.pickedKeys)
  const awaySince = useOverviewUiStore((s) => s.awaySince)
  const returnedAt = useOverviewUiStore((s) => s.returnedAt)
  const dismissedWatermark = useOverviewUiStore((s) => s.dismissedWatermark)
  const dismissedAwayIds = useOverviewUiStore((s) => s.dismissedAwayIds)

  const setTab = useOverviewUiStore((s) => s.setTab)
  const setKind = useOverviewUiStore((s) => s.setKind)
  const setInboxProjectFilter = useOverviewUiStore((s) => s.setInboxProjectFilter)
  const toggleProject = useOverviewUiStore((s) => s.toggleProject)
  const toggleSubs = useOverviewUiStore((s) => s.toggleSubs)
  const setIdleExpanded = useOverviewUiStore((s) => s.setIdleExpanded)
  const selectItem = useOverviewUiStore((s) => s.selectItem)
  const selectStep = useOverviewUiStore((s) => s.selectStep)
  const enterPickMode = useOverviewUiStore((s) => s.enterPickMode)
  const exitPickMode = useOverviewUiStore((s) => s.exitPickMode)
  const togglePicked = useOverviewUiStore((s) => s.togglePicked)
  const setPicked = useOverviewUiStore((s) => s.setPicked)
  const dismissAwayBatch = useOverviewUiStore((s) => s.dismissAwayBatch)

  const [stopTargets, setStopTargets] = useState<OverviewWorkItem[] | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<OverviewWorkItem | null>(null)
  const [archivingBatch, setArchivingBatch] = useState(false)
  // Keep finished unread items in place after opening them during this Overview visit
  // so marking them read clears their dot without yanking the row or closing the detail pane.
  const [visitedDoneKeys, setVisitedDoneKeys] = useState<ReadonlySet<string>>(() => new Set())

  // Local visibility / focus presence tracker for "While you were away".
  useEffect(() => {
    const onHide = () => useOverviewUiStore.getState().noteWindowLeft()
    const onShow = () => useOverviewUiStore.getState().noteWindowReturned()
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') onHide()
      else onShow()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('blur', onHide)
    window.addEventListener('focus', onShow)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', onHide)
      window.removeEventListener('focus', onShow)
    }
  }, [])

  const model = useOverviewModel(kind, visitedDoneKeys)
  const { badge: inboxBadge } = useInboxSenders()
  const requests = useInboxRequests(i18n.language)
  const inboxModel = useOverviewInboxModel(model, requests, inboxProjectFilter)
  const awayCard = useOverviewAwayCard(model, awaySince, dismissedWatermark, dismissedAwayIds)

  // If the selected filter kind empties out (except `chat` when idle sessions exist), reset to `all`.
  useEffect(() => {
    if (kind === 'all') return
    if (model.counts[kind] > 0) return
    if (kind === 'chat' && model.idleCount > 0) return
    setKind('all')
  }, [kind, model.counts, model.idleCount, setKind])

  const selectedItem = useMemo(() => {
    if (pickMode || !selectedKey) return null
    return model.byKey.get(selectedKey) ?? null
  }, [pickMode, selectedKey, model.byKey])

  // Visible rows for Select All in pick mode.
  const selectableItems = useMemo(() => {
    const out: OverviewWorkItem[] = []
    for (const group of model.groups) {
      if (foldedProjects[group.key]) continue
      out.push(...group.items)
    }
    if (kind === 'chat' && idleExpanded) {
      out.push(...model.idleSessions)
    }
    return out
  }, [model.groups, foldedProjects, kind, idleExpanded, model.idleSessions])

  const pickedItems = useMemo(
    () =>
      pickedKeys
        .map((key) => model.byKey.get(key))
        .filter((item): item is OverviewWorkItem => item !== undefined),
    [pickedKeys, model.byKey],
  )
  const pickedStoppable = useMemo(() => pickedItems.filter((item) => item.canStop), [pickedItems])
  const pickedArchivable = useMemo(
    () => pickedItems.filter((item) => item.canArchive),
    [pickedItems],
  )

  const rememberDoneVisit = useCallback((item: OverviewWorkItem | undefined) => {
    if (!item || (item.state !== 'done' && !item.unread)) return
    setVisitedDoneKeys((prev) => {
      if (prev.has(item.key)) return prev
      const next = new Set(prev)
      next.add(item.key)
      return next
    })
  }, [])

  const handleSelectRow = useCallback(
    (item: OverviewWorkItem) => {
      if (selectedKey !== item.key) rememberDoneVisit(item)
      selectItem(selectedKey === item.key ? null : item.key)
    },
    [selectItem, selectedKey, rememberDoneVisit],
  )

  // One function for every render, or each row would be drawn again with the page.
  const handleRequestStop = useCallback((item: OverviewWorkItem) => setStopTargets([item]), [])

  const handleSelectStep = useCallback(
    (item: OverviewWorkItem, stepId: string) => {
      rememberDoneVisit(item)
      selectItem(item.key, stepId)
    },
    [selectItem, rememberDoneVisit],
  )

  const handleOpenInboxSender = useCallback(
    (senderKey: string) => {
      setInboxProjectFilter(null)
      useInboxUiStore.getState().selectSender(senderKey, {
        narrowOpen: true,
        showAllClear: false,
      })
      setTab('inbox')
    },
    [setTab, setInboxProjectFilter],
  )

  const handleAwayWaiting = useCallback(() => {
    setInboxProjectFilter(null)
    const firstInboxWaiting = inboxModel.waiting[0]
    const firstWorkWaiting = model.waitingItems[0]
    const firstKey = firstInboxWaiting?.key ?? firstWorkWaiting?.key ?? null
    if (firstKey) {
      const senderKey = firstInboxWaiting?.senderKey ?? firstWorkWaiting?.inboxSender?.key ?? null
      useInboxUiStore.getState().selectInboxItem(firstKey, {
        senderKey,
        narrowOpen: true,
        showAllClear: false,
      })
    } else {
      useInboxUiStore.getState().selectInboxItem(null, {
        senderKey: null,
        narrowOpen: false,
        showAllClear: false,
      })
    }
    setTab('inbox')
  }, [inboxModel.waiting, model.waitingItems, setInboxProjectFilter, setTab])

  const handleAwaySummary = useCallback(
    (summary: OverviewAwaySummaryItem) => {
      if (summary.itemKey && model.byKey.has(summary.itemKey)) {
        rememberDoneVisit(model.byKey.get(summary.itemKey))
        selectItem(summary.itemKey)
        return
      }
      handleOpenInboxSender(summary.senderKey)
    },
    [model.byKey, rememberDoneVisit, selectItem, handleOpenInboxSender],
  )

  const handleBatchArchive = async () => {
    if (archivingBatch || pickedArchivable.length === 0) return
    setArchivingBatch(true)
    try {
      const sessionIds = pickedArchivable
        .filter((item) => item.kind !== 'flow')
        .map((item) => item.id)
      const taskIds = pickedArchivable.filter((item) => item.kind === 'flow').map((item) => item.id)
      const allOk = await archivePickedWithUndo(sessionIds, taskIds)
      if (allOk) exitPickMode()
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    } finally {
      setArchivingBatch(false)
    }
  }

  const visibleFilterKinds = useMemo(
    () =>
      FILTER_ORDER.filter(
        (k) => k === 'all' || model.counts[k] > 0 || (k === 'chat' && model.idleCount > 0),
      ),
    [model.counts, model.idleCount],
  )

  const filterLabel = (k: OverviewFilterKind): string => {
    switch (k) {
      case 'all':
        return t('overview.filters.all')
      case 'flow':
        return t('overview.filters.flow')
      case 'chat':
        return t('overview.filters.chat')
      case 'bot':
        return t('overview.filters.bot')
      case 'time':
        return t('overview.filters.time')
    }
  }

  const switchTab = (next: OverviewTab) => {
    if (next !== tab) {
      setTab(next)
    }
  }

  const activeInboxProject =
    inboxProjectFilter && inboxModel.projects.some((p) => p.key === inboxProjectFilter)
      ? inboxModel.projects.find((p) => p.key === inboxProjectFilter)!
      : null
  const activeInboxProjectLabel = activeInboxProject
    ? activeInboxProject.isNoProject
      ? t('overview.noProject')
      : (activeInboxProject.name ?? t('overview.noProject'))
    : t('inbox.filter.allProjects')

  const hasAnySelectable = selectableItems.length > 0
  const allSelected =
    selectableItems.length > 0 && selectableItems.every((item) => pickedKeys.includes(item.key))

  const showQuietEmpty = model.groups.length === 0 && !(kind === 'chat' && model.idleCount > 0)

  return (
    <div className="k-ov-page" data-kettu-region="overview" data-narrow={narrow ? '' : undefined}>
      <TopBar className="k-ov-top">
        <SegmentedControl<OverviewTab>
          variant="tray"
          kind="tabs"
          size="md"
          value={tab}
          onChange={switchTab}
          className="k-ov-seg app-region-no-drag"
          aria-label={t('overview.switcherLabel')}
          options={[
            { value: 'overview', label: t('overview.tabs.overview') },
            {
              value: 'inbox',
              label: (
                <span className="k-ov-seg__inbox">
                  <span>{t('overview.tabs.inbox')}</span>
                  {inboxModel.totalWaitingCount > 0 ? (
                    <span className="k-ov-seg__pill">{inboxModel.totalWaitingCount}</span>
                  ) : inboxModel.totalUnreadNewsCount > 0 || inboxBadge.unread > 0 ? (
                    <i className="k-ov-dot" aria-label={t('inbox.status.unread')} />
                  ) : null}
                </span>
              ),
            },
          ]}
        />

        <span className="flex-1" />

        {tab === 'inbox' && inboxModel.totalCount > 0 && (
          <div className="k-ov-top__right app-region-no-drag">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    className="k-ov-pick"
                    aria-label={t('inbox.filter.ariaLabel')}
                    data-overview-inbox-project=""
                  />
                }
              >
                <span className="max-w-40 truncate" dir="auto">
                  {activeInboxProjectLabel}
                </span>
                <Icon icon={ArrowDown01Icon} size={13} stroke={2} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => setInboxProjectFilter(null)}>
                  <span className="flex-1">{t('inbox.filter.allProjects')}</span>
                  <span className="text-tertiary tabular-nums">{inboxModel.totalCount}</span>
                  {activeInboxProject === null && (
                    <span className="ml-1.5 inline-flex text-ink">
                      <Icon icon={Tick02Icon} size={13} stroke={2.4} />
                    </span>
                  )}
                </DropdownMenuItem>
                {inboxModel.projects.map((proj) => {
                  const label = proj.isNoProject
                    ? t('overview.noProject')
                    : (proj.name ?? t('overview.noProject'))
                  const selected = activeInboxProject?.key === proj.key
                  return (
                    <DropdownMenuItem
                      key={proj.key}
                      onClick={() => setInboxProjectFilter(proj.key)}
                    >
                      <span className="flex-1 truncate" dir="auto">
                        {label}
                      </span>
                      <span className="text-tertiary tabular-nums">{proj.count}</span>
                      {selected && (
                        <span className="ml-1.5 inline-flex text-ink">
                          <Icon icon={Tick02Icon} size={13} stroke={2.4} />
                        </span>
                      )}
                    </DropdownMenuItem>
                  )
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}

        {tab === 'overview' && (
          <div className="k-ov-top__right app-region-no-drag">
            {visibleFilterKinds.length > 1 && !narrow && (
              <div
                className="k-ov-kinds"
                role="tablist"
                aria-label={t('overview.filters.ariaLabel')}
              >
                {visibleFilterKinds.map((k) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={kind === k}
                    data-overview-filter={k}
                    onClick={() => setKind(k)}
                  >
                    {filterLabel(k)}
                    <span>{model.counts[k]}</span>
                  </button>
                ))}
              </div>
            )}

            {visibleFilterKinds.length > 1 && narrow && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button type="button" className="k-ov-pick" data-overview-filter-menu="" />
                  }
                >
                  <span>{filterLabel(kind)}</span>
                  <Icon icon={ArrowDown01Icon} size={13} stroke={2} />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {visibleFilterKinds.map((k) => (
                    <DropdownMenuItem key={k} onClick={() => setKind(k)}>
                      <span className="flex-1">{filterLabel(k)}</span>
                      <span className="text-tertiary tabular-nums">{model.counts[k]}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            {(hasAnySelectable || pickMode) && (
              <button
                type="button"
                className="k-ov-pick"
                data-overview-pick=""
                onClick={() => (pickMode ? exitPickMode() : enterPickMode())}
              >
                {pickMode ? t('overview.actions.cancelSelect') : t('overview.actions.select')}
              </button>
            )}
          </div>
        )}
      </TopBar>

      {tab === 'inbox' ? (
        <div className="k-ov-two" data-kettu-region="overview-inbox">
          <PartBoundary>
            <OverviewInboxView model={inboxModel} narrow={narrow} />
          </PartBoundary>
        </div>
      ) : (
        <div
          className="k-ov-main"
          data-open={selectedItem ? '' : undefined}
          data-pick={pickMode ? '' : undefined}
          data-one={!model.showHost ? '' : undefined}
        >
          {!(narrow && selectedItem) && (
            <div className="k-ov-list">
              <div ref={OVERVIEW_ROWS_GLIDE} className="k-ov-in">
                {awayCard && (
                  <OverviewAwayCard
                    away={awayCard}
                    returnedAt={returnedAt ?? now}
                    selectedKey={selectedKey}
                    onHandleWaiting={handleAwayWaiting}
                    onOpenSummary={handleAwaySummary}
                    onDismiss={() => dismissAwayBatch(awayCard.batchIds)}
                  />
                )}

                {showQuietEmpty ? (
                  <div className="k-ov-empty" data-kettu-region="overview-empty">
                    <span className="k-ov-empty__icon" aria-hidden="true">
                      <Icon icon={CheckmarkCircle02Icon} size={20} stroke={1.8} />
                    </span>
                    <b>{t('overview.empty.title')}</b>
                    <p>{t('overview.empty.body')}</p>
                    {model.quietProjectsCount > 0 && (
                      <small>
                        {t('overview.quietProjects', { count: model.quietProjectsCount })}
                      </small>
                    )}
                  </div>
                ) : (
                  <>
                    {model.groups.map((group) => {
                      const shut = Boolean(foldedProjects[group.key])
                      const heading = group.isNoProject
                        ? t('overview.noProject')
                        : (group.name ?? t('overview.noProject'))
                      return (
                        <section
                          key={group.key}
                          className="k-ov-group"
                          data-shut={shut ? '' : undefined}
                          aria-label={heading}
                        >
                          <button
                            type="button"
                            className="k-ov-gh"
                            aria-expanded={!shut}
                            onClick={() => toggleProject(group.key)}
                          >
                            <Icon icon={ArrowDown01Icon} size={13} stroke={2} />
                            <b dir="auto">{heading}</b>
                            <span>{group.items.length}</span>
                            {shut && group.waitingCount > 0 && (
                              <em>{t('overview.group.waiting', { count: group.waitingCount })}</em>
                            )}
                            {shut && group.runningCount > 0 && (
                              <small>
                                {t('overview.group.running', { count: group.runningCount })}
                              </small>
                            )}
                          </button>

                          {!shut &&
                            group.items.map((item) => (
                              <OverviewRow
                                key={item.key}
                                item={item}
                                selected={selectedItem?.key === item.key}
                                selectedStepId={
                                  selectedItem?.key === item.key ? selectedStepId : null
                                }
                                pickMode={pickMode}
                                picked={pickedKeys.includes(item.key)}
                                subsExpanded={Boolean(expandedSubs[item.key])}
                                paneOpen={selectedItem !== null}
                                narrow={narrow}
                                showHost={model.showHost}
                                expandedFlowMode={kind === 'flow'}
                                now={now}
                                onSelect={handleSelectRow}
                                onSelectStep={handleSelectStep}
                                onTogglePick={togglePicked}
                                onToggleSubs={toggleSubs}
                                onRequestStop={handleRequestStop}
                                onRequestDelete={setDeleteTarget}
                              />
                            ))}
                        </section>
                      )
                    })}

                    {/* Idle ordinary sessions foldable section under Sessions filter */}
                    {kind === 'chat' && model.idleCount > 0 && (
                      <section
                        className="k-ov-group k-ov-group--idle"
                        data-shut={!idleExpanded ? '' : undefined}
                        aria-label={t('overview.idleSessions')}
                      >
                        <button
                          type="button"
                          className="k-ov-gh"
                          aria-expanded={idleExpanded}
                          onClick={() => setIdleExpanded(!idleExpanded)}
                        >
                          <Icon icon={ArrowDown01Icon} size={13} stroke={2} />
                          <b>{t('overview.idleSessions')}</b>
                          <span>{model.idleCount}</span>
                        </button>
                        {idleExpanded &&
                          model.idleSessions.map((item) => (
                            <OverviewRow
                              key={item.key}
                              item={item}
                              selected={selectedItem?.key === item.key}
                              selectedStepId={null}
                              pickMode={pickMode}
                              picked={pickedKeys.includes(item.key)}
                              subsExpanded={Boolean(expandedSubs[item.key])}
                              paneOpen={selectedItem !== null}
                              narrow={narrow}
                              showHost={model.showHost}
                              expandedFlowMode={false}
                              now={now}
                              onSelect={handleSelectRow}
                              onSelectStep={handleSelectStep}
                              onTogglePick={togglePicked}
                              onToggleSubs={toggleSubs}
                              onRequestStop={handleRequestStop}
                              onRequestDelete={setDeleteTarget}
                            />
                          ))}
                      </section>
                    )}

                    {/* Collapsed quiet projects footer line */}
                    {kind === 'all' && model.quietProjectsCount > 0 && (
                      <div className="k-ov-rest">
                        <Icon icon={Folder01Icon} size={15} stroke={1.7} />
                        <span>
                          {t('overview.quietProjects', { count: model.quietProjectsCount })}
                        </span>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}

          {selectedItem && (
            <OverviewDetailPane
              key={selectedItem.key}
              item={selectedItem}
              selectedStepId={selectedStepId}
              narrow={narrow}
              requests={requests}
              onSelectStep={selectStep}
              onClose={() => {
                selectItem(null)
              }}
              onOpenInboxSender={handleOpenInboxSender}
              onRequestStop={handleRequestStop}
            />
          )}

          {/* Floating multi-select batch bar */}
          {pickMode && (
            <div className="k-ov-bar" role="toolbar" data-kettu-region="overview-batch-bar">
              <span>
                {pickedItems.length > 0
                  ? t('overview.batch.selected', { count: pickedItems.length })
                  : t('overview.batch.hint')}
              </span>
              <button
                type="button"
                onClick={() =>
                  setPicked(allSelected ? [] : selectableItems.map((item) => item.key))
                }
              >
                {allSelected ? t('overview.batch.clearAll') : t('overview.batch.selectAll')}
              </button>
              <i aria-hidden="true" />
              <button
                type="button"
                disabled={pickedStoppable.length === 0}
                onClick={() => setStopTargets(pickedStoppable)}
              >
                <Icon icon={StopCircleIcon} size={15} stroke={1.7} />
                <span>
                  {pickedStoppable.length > 0
                    ? t('overview.batch.stopCount', { count: pickedStoppable.length })
                    : t('overview.actions.stop')}
                </span>
              </button>
              <button
                type="button"
                disabled={pickedArchivable.length === 0 || archivingBatch}
                onClick={() => void handleBatchArchive()}
              >
                <Icon icon={Archive03Icon} size={15} stroke={1.7} />
                <span>
                  {pickedArchivable.length > 0
                    ? t('overview.batch.archiveCount', { count: pickedArchivable.length })
                    : t('overview.actions.archive')}
                </span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Confirmation dialogs (single workflow stop, batch stop, delete session, delete workflow) */}
      <OverviewStopDialog
        targets={stopTargets ?? []}
        open={stopTargets !== null && stopTargets.length > 0}
        onOpenChange={(open) => !open && setStopTargets(null)}
        onSettled={() => {
          if (pickMode) exitPickMode()
        }}
      />

      {deleteTarget && deleteTarget.kind === 'flow' && deleteTarget.activityTask && (
        <DeleteTasksDialog
          tasks={[deleteTarget.activityTask.task]}
          open
          onOpenChange={(open) => !open && setDeleteTarget(null)}
          onDeleted={() => {
            if (selectedKey === deleteTarget.key) selectItem(null)
            setDeleteTarget(null)
          }}
        />
      )}

      {deleteTarget && deleteTarget.kind !== 'flow' && deleteTarget.kind !== 'time' && (
        <DeleteSessionDialog
          sessionId={deleteTarget.id}
          title={deleteTarget.title}
          open
          onOpenChange={(open) => !open && setDeleteTarget(null)}
          onDeleted={() => {
            if (selectedKey === deleteTarget.key) selectItem(null)
            setDeleteTarget(null)
          }}
        />
      )}
    </div>
  )
}
