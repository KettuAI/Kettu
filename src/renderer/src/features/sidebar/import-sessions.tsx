import '@renderer/styles/session-import.css'
import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  GitBranchIcon,
  InboxDownloadIcon,
  RefreshIcon as RefreshGlyph,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import type { DiscoveredImportSession, SessionImportPreview } from '@shared/session-import'
import type { AgentId, PromptCache } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { RefreshIcon } from '@renderer/components/refresh-icon'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { Bar } from '@renderer/components/ui/bar'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogClose, DialogDescription, DialogTitle } from '@renderer/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useCacheLeft } from '@renderer/features/prompt-cache/cache-phase'
import { useMigrationAvailability } from '@renderer/features/migration/use-migration-availability'
import { SettingsDialogContent } from '@renderer/features/settings/settings-dialog'
import { SETTINGS_CORE_STYLES } from '@renderer/features/settings/settings-styles'
import { glideRef } from '@renderer/lib/row-glide'
import { usePersistentStyles } from '@renderer/lib/persistent-styles'
import { isMac, isMod } from '@renderer/lib/platform'
import { closeSessionImportDialog, useSessionImportStore } from '@renderer/stores/session-import'
import {
  compactSessionAgo,
  formatImportCwd,
  harnessDisplayName,
  isSessionPickable,
  sessionAgo,
  splitInlineCode,
  type BatchImportItemState,
  type ImportScope,
} from './import-sessions-model'
import { useImportSessions } from './use-import-sessions'

export interface ImportSessionsDialogProps {
  /** Controlled open state; omits to follow the global `useSessionImportStore`. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  initialScope?: ImportScope
  initialProjectPath?: string | null
  hostId?: string | null
  requestId?: number
}

const attachSessionsGlide = glideRef({
  // The gap between two rows keeps the fill; a project's heading and the space around hide it.
  resolve: (target) =>
    target.closest('.kettu-imp__row') ??
    (target.closest('.kettu-imp__group-rows') ? undefined : null),
  ownsFill: (row) => row.matches('[data-picked]'),
})

const attachBatchGlide = glideRef({
  resolve: (target) => target.closest('.kettu-imp__batch-row[data-clickable]'),
})

/**
 * Global Session Import 2.0 modal: unified read-only local CLI discovery, text-only Agent filter
 * chips, split on-demand preview (collapsing cleanly below ~680px), hover one-click Import & open,
 * inline Fork copy for terminal-held rows, and bounded-concurrency batch import.
 */
export function ImportSessionsDialog(props: ImportSessionsDialogProps = {}) {
  const storeOpen = useSessionImportStore((s) => s.open)
  const storeRequestId = useSessionImportStore((s) => s.requestId)
  const storeScope = useSessionImportStore((s) => s.scope)
  const storeProjectPath = useSessionImportStore((s) => s.projectPath)
  const storeNoProject = useSessionImportStore((s) => s.noProject)
  const storeHostId = useSessionImportStore((s) => s.hostId)

  const isControlled = props.open !== undefined
  const open = isControlled ? props.open! : storeOpen
  const requestId = isControlled ? (props.requestId ?? 0) : storeRequestId
  const initialScope = isControlled ? (props.initialScope ?? 'all') : storeScope
  const initialProjectPath = isControlled ? (props.initialProjectPath ?? null) : storeProjectPath
  const noProject = isControlled ? false : storeNoProject
  const hostId = isControlled ? (props.hostId ?? null) : storeHostId
  const onOpenChange = isControlled
    ? (props.onOpenChange ?? (() => undefined))
    : (next: boolean) => {
        if (!next) closeSessionImportDialog()
      }

  usePersistentStyles(SETTINGS_CORE_STYLES)

  const { t } = useTranslation(['sidebar', 'common'])
  const searchRef = useRef<HTMLInputElement>(null)
  const listPointerDownRef = useRef(false)
  const listId = useId()
  const [keyboardFocus, setKeyboardFocus] = useState(false)

  const state = useImportSessions({
    open,
    requestId,
    initialScope,
    initialProjectPath,
    noProject,
    hostId,
    onOpenChange,
  })
  const migration = useMigrationAvailability(hostId, open && state.viewState === 'empty')

  // Cmd/Ctrl+F focuses the dialog search input while open.
  useEffect(() => {
    if (!open || state.batchActive) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isMod(event) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, state.batchActive])

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setKeyboardFocus(true)
      state.moveFocusBy(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setKeyboardFocus(true)
      state.moveFocusBy(-1)
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      setKeyboardFocus(true)
      state.expandFocused(event.key === 'ArrowRight')
    } else if (event.key === ' ' && event.target === event.currentTarget) {
      event.preventDefault()
      setKeyboardFocus(true)
      state.toggleFocusedSelection()
    }
  }

  const optionIndexByKey = new Map(
    state.orderedVisibleSessions.map((session, index) => [session.dedupeKey, index]),
  )
  const optionIdFor = (dedupeKey: string): string | undefined => {
    const index = optionIndexByKey.get(dedupeKey)
    return index === undefined ? undefined : `${listId}-opt-${index}`
  }
  const activeOptionId = state.effectiveFocusedKey
    ? optionIdFor(state.effectiveFocusedKey)
    : undefined

  const completedBatchCount = state.batchItems.filter(
    (item) => item.status === 'imported' || item.status === 'error' || item.status === 'stopped',
  ).length
  const importedBatchCount = state.batchItems.filter((item) => item.status === 'imported').length
  const failedBatchCount = state.batchItems.filter((item) => item.status === 'error').length
  const stoppedBatchCount = state.batchItems.filter((item) => item.status === 'stopped').length
  const batchProgress =
    state.batchItems.length > 0 ? completedBatchCount / state.batchItems.length : 0

  const subtitle = state.batchActive
    ? t(state.batchNoProject ? 'import.batchSubtitleNoProject' : 'import.batchSubtitle')
    : state.viewState === 'empty'
      ? t('import.emptySubtitle')
      : state.remoteHostName
        ? t('import.subtitleRemote', { host: state.remoteHostName })
        : t('import.subtitle')

  const showToolbar = !state.batchActive
  const showChips =
    showToolbar && state.harnessSummary.total > 0 && state.harnessSummary.chips.length > 0

  return (
    <Dialog open={open} onOpenChange={state.handleOpenChange}>
      <SettingsDialogContent data-session-import-dialog="" className="kettu-imp-dialog">
        <div className="kettu-imp__head">
          <div className="kettu-imp__head-row">
            <DialogTitle className="kettu-imp__title">
              {state.batchActive
                ? t('import.batchTitle', {
                    done: completedBatchCount,
                    total: state.batchItems.length,
                  })
                : noProject
                  ? t('import.title', { project: t('project.noProject') })
                  : t('import.dialogTitle')}
            </DialogTitle>
            <DialogClose
              render={
                <button
                  type="button"
                  className="ui-as-icon-btn"
                  aria-label={t('common:actions.close')}
                />
              }
            >
              <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} className="size-4" />
            </DialogClose>
          </div>
          <DialogDescription className="kettu-imp__subtitle">{subtitle}</DialogDescription>
        </div>

        {state.batchActive && (
          <Bar
            className="kettu-imp__progress"
            value={batchProgress * 100}
            least={4}
            label={t('import.dialogTitle')}
            now={completedBatchCount}
            max={state.batchItems.length}
          />
        )}

        {showToolbar && (
          <div className="kettu-imp__toolbar">
            <div className="kettu-imp__toolbar-row">
              <div className="kettu-imp__search">
                <HugeiconsIcon
                  icon={Search01Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="kettu-imp__search-icon size-3.5"
                />
                <input
                  ref={searchRef}
                  type="text"
                  value={state.query}
                  onChange={(event) => state.setQuery(event.target.value)}
                  placeholder={t('import.unifiedSearchPlaceholder')}
                  aria-label={t('import.unifiedSearchPlaceholder')}
                  className="kettu-imp__search-input"
                />
                {state.query !== '' ? (
                  <button
                    type="button"
                    className="kettu-imp__search-clear"
                    aria-label={t('import.clearSearch')}
                    onClick={() => state.setQuery('')}
                  >
                    <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} className="size-3" />
                  </button>
                ) : (
                  <kbd className="kettu-imp__search-kbd" aria-hidden>
                    {isMac ? '⌘F' : 'Ctrl+F'}
                  </kbd>
                )}
              </div>

              {!noProject && (
                <SegmentedControl
                  size="small"
                  value={state.scope}
                  onChange={state.changeScope}
                  aria-label={t('import.scopeLabel')}
                  className="kettu-imp__scope"
                  segments={[
                    { value: 'all', label: t('import.scopeAll') },
                    {
                      value: 'project',
                      label: t('import.scopeProject'),
                      disabled: !state.canScopeToProject,
                      tooltip: !state.canScopeToProject
                        ? t('import.scopeProjectDisabled')
                        : undefined,
                    },
                  ]}
                />
              )}

              <Tooltip>
                <TooltipTrigger
                  delay={400}
                  render={
                    <button
                      type="button"
                      className="kettu-imp__refresh"
                      aria-label={t('import.rescan')}
                      disabled={state.refreshPhase === 'turning'}
                      onClick={state.rescan}
                    />
                  }
                >
                  <RefreshIcon phase={state.refreshPhase} className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('import.rescan')}</TooltipContent>
              </Tooltip>
            </div>

            {showChips && (
              <div
                className="kettu-imp__chips"
                role="group"
                aria-label={t('import.agentFilterLabel')}
              >
                <button
                  type="button"
                  className="kettu-imp__chip"
                  data-active={state.selectedHarnesses.size === 0 ? 'true' : undefined}
                  aria-pressed={state.selectedHarnesses.size === 0}
                  onClick={() => state.toggleHarness(null)}
                >
                  <span>{t('import.filterAll')}</span>
                  <span className="kettu-imp__chip-count">{state.harnessSummary.total}</span>
                </button>
                {state.harnessSummary.chips.map((chip) => {
                  const active = state.selectedHarnesses.has(chip.harnessId)
                  return (
                    <button
                      key={chip.harnessId}
                      type="button"
                      className="kettu-imp__chip"
                      data-active={active ? 'true' : undefined}
                      aria-pressed={active}
                      onClick={() => state.toggleHarness(chip.harnessId)}
                    >
                      <span>{chip.label}</span>
                      <span className="kettu-imp__chip-count">{chip.count}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {state.viewState === 'batch' ? (
          <BatchImportBody
            items={state.batchItems}
            titleOf={state.sessionTitle}
            onRetry={(key) => void state.retryBatchItem(key)}
            onOpenImported={state.openBatchImportedSession}
          />
        ) : state.viewState === 'loading' ? (
          <LoadingSplitSkeleton />
        ) : state.viewState === 'error' ? (
          <div className="kettu-imp__center">
            <div className="kettu-imp__icon-tile">
              <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.9} className="size-5 text-danger" />
            </div>
            <h3 className="kettu-imp__center-title">{t('import.discoveryErrorTitle')}</h3>
            <p className="kettu-imp__center-desc">{state.discoveryError}</p>
            <div className="kettu-imp__center-actions">
              <Button variant="outline" size="md" onClick={state.rescan}>
                <HugeiconsIcon icon={RefreshGlyph} strokeWidth={1.9} className="size-3.5" />
                {t('common:actions.retry')}
              </Button>
            </div>
          </div>
        ) : state.viewState === 'empty' ? (
          <div className="kettu-imp__center">
            <div className="kettu-imp__icon-tile">
              <HugeiconsIcon icon={InboxDownloadIcon} strokeWidth={1.9} className="size-5" />
            </div>
            <h3 className="kettu-imp__center-title">
              {state.scope === 'project' && state.scopedProjectName
                ? t('import.emptyProjectTitle', { project: state.scopedProjectName })
                : t('import.emptyTitle')}
            </h3>
            {migration === 'available' && (
              <p className="kettu-imp__center-desc">{t('import.emptyDescription')}</p>
            )}
            {migration === 'unavailable' && (
              <p className="kettu-imp__center-desc">{t('import.migrationUnavailable')}</p>
            )}
            <div className="kettu-imp__center-actions">
              <Button variant="outline" size="md" onClick={state.rescan}>
                <HugeiconsIcon icon={RefreshGlyph} strokeWidth={1.9} className="size-3.5" />
                {t('import.rescan')}
              </Button>
              {state.scope === 'project' && (
                <Button variant="outline" size="md" onClick={() => state.changeScope('all')}>
                  {t('import.browseAllFolders')}
                </Button>
              )}
              {migration === 'available' && (
                <Button variant="default" size="md" onClick={state.openMigrationSettings}>
                  {t('import.migrateFromAnotherTool')}
                </Button>
              )}
            </div>
            <UnreadableNote count={state.unreadableCount} />
          </div>
        ) : state.viewState === 'search_error' ? (
          <div className="kettu-imp__center" role="alert">
            <div className="kettu-imp__icon-tile">
              <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.9} className="size-5 text-danger" />
            </div>
            <h3 className="kettu-imp__center-title">
              {t('import.searchErrorTitle', { query: state.query.trim() })}
            </h3>
            <p className="kettu-imp__center-desc">{state.searchError}</p>
            <div className="kettu-imp__center-actions">
              <Button variant="outline" size="md" onClick={state.clearFilters}>
                {t('import.clearSearch')}
              </Button>
              <Button variant="default" size="md" onClick={state.retrySearch}>
                {t('common:actions.retry')}
              </Button>
            </div>
          </div>
        ) : state.viewState === 'searching_more' ? (
          <div className="kettu-imp__center" role="status">
            <div className="kettu-imp__icon-tile">
              <Spinner className="size-5" />
            </div>
            <h3 className="kettu-imp__center-title">
              {state.query.trim()
                ? t('import.stillLookingTitle', { query: state.query.trim() })
                : t('import.stillLookingFilterTitle')}
            </h3>
            <p className="kettu-imp__center-desc">{t('import.stillLookingDescription')}</p>
          </div>
        ) : state.viewState === 'no_match' ? (
          <div className="kettu-imp__center">
            <div className="kettu-imp__icon-tile">
              <HugeiconsIcon icon={Search01Icon} strokeWidth={1.9} className="size-5" />
            </div>
            <h3 className="kettu-imp__center-title">
              {state.query.trim()
                ? t(state.hasMore ? 'import.noMatchYetTitle' : 'import.noMatchTitle', {
                    query: state.query.trim(),
                  })
                : t(state.hasMore ? 'import.noFilterMatchYetTitle' : 'import.noFilterMatchTitle')}
            </h3>
            <p className="kettu-imp__center-desc">
              {t(state.hasMore ? 'import.noMatchYetDescription' : 'import.noMatchDescription')}
            </p>
            <div className="kettu-imp__center-actions">
              {state.scope === 'project' && (
                <Button variant="outline" size="md" onClick={() => state.changeScope('all')}>
                  {t('import.browseAllFolders')}
                </Button>
              )}
              <Button variant="outline" size="md" onClick={state.clearFilters}>
                {t('import.clearSearch')}
              </Button>
              {state.hasMore && (
                <Button variant="default" size="md" onClick={state.showMore}>
                  {t('import.showMore')}
                </Button>
              )}
            </div>
            <UnreadableNote count={state.unreadableCount} />
          </div>
        ) : (
          <div className="kettu-imp__split">
            <div
              ref={attachSessionsGlide}
              className="kettu-imp__list-col"
              role="listbox"
              aria-label={t('import.sessionListLabel')}
              aria-multiselectable="true"
              aria-activedescendant={activeOptionId}
              data-keyboard-focus={keyboardFocus ? 'true' : undefined}
              tabIndex={0}
              onKeyDown={handleListKeyDown}
              onPointerDown={() => {
                listPointerDownRef.current = true
                setKeyboardFocus(false)
              }}
              onFocus={(event) => {
                const fromPointer = listPointerDownRef.current
                listPointerDownRef.current = false
                if (
                  !fromPointer &&
                  event.target === event.currentTarget &&
                  event.currentTarget.matches(':focus-visible')
                ) {
                  setKeyboardFocus(true)
                }
              }}
              onBlur={() => {
                listPointerDownRef.current = false
                setKeyboardFocus(false)
              }}
            >
              {state.searchError !== null && (
                <div className="kettu-imp__notice-card kettu-imp__incomplete" role="alert">
                  <span>{t('import.searchIncomplete', { reason: state.searchError })}</span>
                  <Button variant="outline" size="xs" onClick={state.retrySearch}>
                    {t('common:actions.retry')}
                  </Button>
                </div>
              )}
              {state.projectGroups.map((group) => (
                <section key={group.key} className="kettu-imp__group" aria-label={group.name}>
                  <div className="kettu-imp__group-head">
                    <div className="kettu-imp__group-title-wrap">
                      <span className="kettu-imp__group-name" title={group.path ?? undefined}>
                        {group.name}
                      </span>
                      {!group.registered && group.path && !noProject && (
                        <span className="kettu-imp__auto-add-pill">
                          {t('import.autoAddToSidebar')}
                        </span>
                      )}
                    </div>
                    <span className="kettu-imp__group-count">
                      {t('import.groupCount', { count: group.rows.length })}
                    </span>
                  </div>
                  <div className="kettu-imp__group-rows">
                    {group.rows.map((row) => {
                      const expanded =
                        row.session.versionGroup !== undefined &&
                        state.expandedVersions.has(row.session.versionGroup)
                      const candidate = (session: DiscoveredImportSession, nested: boolean) => {
                        const focused = session.dedupeKey === state.effectiveFocusedKey
                        return (
                          <SessionCandidateRow
                            key={session.dedupeKey}
                            id={optionIdFor(session.dedupeKey)}
                            session={session}
                            title={state.sessionTitle(session)}
                            nested={nested}
                            versions={
                              !nested && row.earlier.length > 0
                                ? {
                                    count: row.earlier.length,
                                    expanded,
                                    picked: row.earlier.some((s) =>
                                      state.selectedKeys.has(s.dedupeKey),
                                    ),
                                    onToggle: () => state.toggleVersions(row),
                                  }
                                : null
                            }
                            tier={state.importTier(session)}
                            focused={focused}
                            picked={state.selectedKeys.has(session.dedupeKey)}
                            busy={state.busyRowKey === session.dedupeKey}
                            locked={state.busyRowKey !== null}
                            inlinePreviewText={
                              focused
                                ? (state.preview?.firstPrompt ?? session.firstPrompt ?? null)
                                : null
                            }
                            onSelectRow={(event) =>
                              state.handleRowClick(session, { shiftKey: event.shiftKey })
                            }
                            onImportAndOpen={() => void state.importAndOpen(session)}
                            onFork={() => void state.forkSession(session)}
                            onOpenImported={() => state.openImportedSession(session)}
                          />
                        )
                      }
                      return (
                        <Fragment key={row.session.dedupeKey}>
                          {candidate(row.session, false)}
                          {expanded && row.earlier.map((session) => candidate(session, true))}
                        </Fragment>
                      )
                    })}
                  </div>
                </section>
              ))}
              {state.hasMore && state.searchError === null && (
                <div className="kettu-imp__more">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={state.loadingMore}
                    onClick={state.showMore}
                  >
                    {state.loadingMore && <Spinner className="size-3" />}
                    {t('import.showMore')}
                  </Button>
                </div>
              )}
              <UnreadableNote count={state.unreadableCount} />
            </div>

            <aside className="kettu-imp__preview-col" aria-label={t('import.previewLabel')}>
              {state.focusedSession && (
                <SessionPreviewPane
                  session={state.focusedSession}
                  title={state.sessionTitle(state.focusedSession)}
                  preview={state.preview}
                  loading={state.previewLoading}
                  error={state.previewError}
                  tier={state.importTier(state.focusedSession)}
                  noProject={
                    noProject ||
                    !(state.focusedSession.attributedProjectPath ?? state.focusedSession.cwd)
                  }
                  projectName={state.projectDisplayName(
                    noProject
                      ? null
                      : (state.focusedSession.attributedProjectPath ?? state.focusedSession.cwd),
                  )}
                  continueAgents={state.continueAgents}
                  continuingAgent={state.continuingAgent}
                  registeringConfigDir={state.registeringConfigDir}
                  onRetryPreview={state.retryPreview}
                  onRegisterConfigDir={() => void state.registerConfigDir(state.focusedSession!)}
                  onContinueWithAgent={(targetAgentId) =>
                    void state.continueWithAgent(state.focusedSession!, targetAgentId)
                  }
                />
              )}
            </aside>
          </div>
        )}

        {state.batchActive ? (
          <div className="kettu-imp__foot">
            <div className="kettu-imp__foot-status">
              <span>
                {state.batchRunning
                  ? t('import.batchStatusRunning', {
                      done: completedBatchCount,
                      total: state.batchItems.length,
                    })
                  : failedBatchCount > 0
                    ? t('import.batchStatusAttention', { count: failedBatchCount })
                    : stoppedBatchCount > 0
                      ? t('import.batchStatusStopped', {
                          imported: importedBatchCount,
                          stopped: stoppedBatchCount,
                        })
                      : t('import.batchStatusDone', { count: importedBatchCount })}
              </span>
              {state.batchRunning && (
                <span className="kettu-imp__foot-note">{t('import.batchBackground')}</span>
              )}
            </div>
            <div className="kettu-imp__foot-actions">
              {state.batchItems.some((item) => item.status === 'pending') && (
                <Button variant="outline" size="md" onClick={state.stopRemainingBatch}>
                  {t('import.stopRemaining')}
                </Button>
              )}
              <Button
                variant="default"
                size="md"
                disabled={state.batchRunning}
                onClick={() => state.handleOpenChange(false)}
              >
                {t('common:actions.done')}
              </Button>
            </div>
          </div>
        ) : state.viewState !== 'empty' ? (
          <div className="kettu-imp__foot">
            <div className="kettu-imp__foot-status">
              {state.selectedCount > 0 ? (
                <>
                  <span className="kettu-imp__foot-count">
                    {t('import.selected', { count: state.selectedCount })}
                  </span>
                  <span className="kettu-imp__foot-note">
                    {state.unaddedSelectedProjectCount > 0
                      ? t('import.footerWithAutoAdd', {
                          count: state.unaddedSelectedProjectCount,
                        })
                      : t('import.footerClickHint')}
                  </span>
                </>
              ) : (
                <span className="kettu-imp__foot-note">{t('import.footerEmptyHint')}</span>
              )}
            </div>
            <div className="kettu-imp__foot-actions">
              <Button variant="outline" size="md" onClick={() => state.handleOpenChange(false)}>
                {t('common:actions.cancel')}
              </Button>
              <Button
                variant="default"
                size="md"
                disabled={state.selectedCount === 0 || state.busyRowKey !== null}
                onClick={() => void state.startBatchImport()}
              >
                {state.selectedCount > 0
                  ? t('import.importCount', { count: state.selectedCount })
                  : t('import.import')}
              </Button>
            </div>
          </div>
        ) : null}
      </SettingsDialogContent>
    </Dialog>
  )
}

function UnreadableNote({ count }: { count: number }) {
  const { t } = useTranslation('sidebar')
  if (count === 0) return null
  return <p className="kettu-imp__unreadable">{t('import.unreadable', { count })}</p>
}

function SessionCandidateRow({
  id,
  session,
  title,
  nested,
  versions,
  tier,
  focused,
  picked,
  busy,
  locked,
  inlinePreviewText,
  onSelectRow,
  onImportAndOpen,
  onFork,
  onOpenImported,
}: {
  id?: string
  session: DiscoveredImportSession
  title: string
  /** Shown under the newer version it was folded into. */
  nested: boolean
  /** The earlier versions folded under this row, if any. */
  versions: { count: number; expanded: boolean; picked: boolean; onToggle: () => void } | null
  tier: DiscoveredImportSession['tier']
  focused: boolean
  picked: boolean
  busy: boolean
  locked: boolean
  inlinePreviewText: string | null
  onSelectRow: (event: MouseEvent<HTMLDivElement>) => void
  onImportAndOpen: () => void
  onFork: () => void
  onOpenImported: () => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const pickable = isSessionPickable(session)
  const held = !session.imported && session.held === true
  const updatedMs = session.updatedAt ? Date.parse(session.updatedAt) : NaN
  const ageFull = Number.isFinite(updatedMs) ? sessionAgo(updatedMs) : null
  const ageCompact = Number.isFinite(updatedMs) ? compactSessionAgo(updatedMs) : null
  const markAgent: AgentId = session.agentId ?? session.harnessId

  return (
    <div
      id={id}
      role="option"
      aria-selected={picked}
      data-active={focused ? 'true' : undefined}
      data-picked={picked ? 'true' : undefined}
      data-pickable={pickable ? 'true' : undefined}
      data-busy={busy ? 'true' : undefined}
      data-imported={session.imported ? 'true' : undefined}
      data-nested={nested ? 'true' : undefined}
      className="kettu-imp__row"
      onClick={onSelectRow}
    >
      <div className="kettu-imp__row-top">
        <AgentMark agent={markAgent} size={14} dot={session.agentId ? undefined : null} />
        <span className="kettu-imp__row-title">{title}</span>

        {held ? (
          <Button
            variant="outline"
            size="xs"
            disabled={locked}
            onClick={(event) => {
              event.stopPropagation()
              onFork()
            }}
          >
            {busy ? (
              <Spinner className="size-3" />
            ) : (
              <HugeiconsIcon icon={Copy01Icon} strokeWidth={1.9} className="size-3" />
            )}
            {t('import.forkCopy')}
          </Button>
        ) : session.imported ? (
          <span className="kettu-imp__row-trail">
            <span className="kettu-imp__pill kettu-imp__pill--muted">{t('import.imported')}</span>
            {session.importedSessionId && (
              <Button
                variant="outline"
                size="xs"
                onClick={(event) => {
                  event.stopPropagation()
                  onOpenImported()
                }}
              >
                {t('import.openExisting')}
              </Button>
            )}
          </span>
        ) : (
          <>
            <span className="kettu-imp__row-trail">
              {ageFull && (
                <span className="kettu-imp__row-age kettu-imp__row-age--full">{ageFull}</span>
              )}
              {ageCompact && (
                <span className="kettu-imp__row-age kettu-imp__row-age--compact">{ageCompact}</span>
              )}
              {picked && (
                <HugeiconsIcon
                  icon={Tick02Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="kettu-imp__row-tick size-3.5"
                />
              )}
            </span>
            {pickable && (
              <div className="kettu-imp__row-quick">
                <Button
                  variant="outline"
                  size="xs"
                  disabled={locked}
                  onClick={(event) => {
                    event.stopPropagation()
                    onImportAndOpen()
                  }}
                >
                  {busy && <Spinner className="size-3" />}
                  {t('import.importAndOpen')}
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      <div className="kettu-imp__row-meta">
        {versions && (
          <button
            type="button"
            className="kettu-imp__versions"
            aria-expanded={versions.expanded}
            // Focus would keep the row's quick action showing after the pointer leaves.
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation()
              versions.onToggle()
            }}
          >
            <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={1.9} aria-hidden />
            {t('import.earlierVersions', { count: versions.count })}
            {versions.picked && !versions.expanded && (
              <HugeiconsIcon
                icon={Tick02Icon}
                strokeWidth={1.9}
                aria-hidden
                className="kettu-imp__row-tick"
              />
            )}
          </button>
        )}
        {(nested || session.earlierVersion) && (
          <span className="kettu-imp__pill kettu-imp__pill--muted">
            {t('import.earlierVersion')}
          </span>
        )}
        {held ? (
          <>
            <span className="kettu-imp__pill kettu-imp__pill--held">
              <HugeiconsIcon
                icon={ComputerTerminal01Icon}
                strokeWidth={1.9}
                aria-hidden
                className="size-3"
              />
              {t('import.terminalActive')}
            </span>
            <span className="kettu-imp__meta-text">
              {[ageFull, t('import.terminalActiveHint')].filter(Boolean).join(' · ')}
            </span>
          </>
        ) : (
          <>
            {session.worktreeBranch && (
              <span
                className="kettu-imp__pill kettu-imp__pill--branch"
                title={session.worktreeBranch}
              >
                <HugeiconsIcon
                  icon={GitBranchIcon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3 shrink-0"
                />
                <span className="truncate">{session.worktreeBranch}</span>
              </span>
            )}
            {session.cache?.ttl ? <HotCachePill cache={session.cache} /> : null}
            {session.externalWorktree && (
              <span className="kettu-imp__meta-text">{t('import.externalWorktree')}</span>
            )}
            {session.tier === 'resumable' && (
              <>
                <span className="kettu-imp__pill kettu-imp__pill--tier">
                  {t('import.resumeViaCli')}
                </span>
                {session.historyInOriginalTool && (
                  <span className="kettu-imp__meta-text">{t('import.noLocalTranscript')}</span>
                )}
              </>
            )}
            {session.unregisteredConfigDir && (
              <span className="kettu-imp__pill kettu-imp__pill--muted">
                {t('import.unregisteredProfile')}
              </span>
            )}
            {session.tooLarge && !session.imported && (
              <span className="kettu-imp__pill kettu-imp__pill--danger">
                {t('import.tooLarge')}
              </span>
            )}
            {!session.cwdExists && session.cwd && (
              <span className="kettu-imp__pill kettu-imp__pill--danger">
                {t('import.folderMissing')}
              </span>
            )}
            {!session.externalWorktree &&
              session.tier !== 'resumable' &&
              !session.unregisteredConfigDir &&
              session.cwdExists && (
                <span className="kettu-imp__meta-text">
                  {[
                    !session.worktreeBranch ? t('import.mainFolder') : null,
                    session.messageCount != null && session.messageCount > 0
                      ? t('import.turnCount', { count: session.messageCount })
                      : null,
                    !session.worktreeBranch && tier === 'native' && !session.tooLarge
                      ? t('import.nativeHotResume')
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              )}
            {session.cwd && (
              <span className="kettu-imp__meta-cwd" title={session.cwd}>
                {formatImportCwd(session.cwd)}
              </span>
            )}
          </>
        )}
      </div>

      {inlinePreviewText && (
        <div className="kettu-imp__inline-preview">
          <div className="kettu-imp__inline-preview-text">{inlinePreviewText}</div>
        </div>
      )}
    </div>
  )
}

function HotCachePill({ cache }: { cache: PromptCache }) {
  const { t } = useTranslation('sidebar')
  const expiresAt = cache.ttl ? cache.lastRequestAt + cache.ttl : null
  const minutes = useCacheLeft(expiresAt, (left) => Math.ceil(left / 60_000))
  if (!minutes) return null
  return (
    <span className="kettu-imp__pill kettu-imp__pill--cache">
      <span className="kettu-imp__cache-dot" aria-hidden />
      {t('import.hotCacheShort', { count: minutes })}
    </span>
  )
}

function PreviewCacheStatus({
  tier,
  cache,
}: {
  tier: DiscoveredImportSession['tier']
  cache: PromptCache | null | undefined
}) {
  const { t } = useTranslation('sidebar')
  const expiresAt = cache?.ttl ? cache.lastRequestAt + cache.ttl : null
  const minutes = useCacheLeft(expiresAt, (left) => Math.ceil(left / 60_000))
  if (tier === 'resumable') {
    return <span>{t('import.modeResumable')}</span>
  }
  if (tier === 'replica') {
    return <span>{t('import.modeReplica')}</span>
  }
  if (minutes) {
    return (
      <span className="kettu-imp__fact-mode">
        <span className="kettu-imp__cache-dot" aria-hidden />
        <span>{t('import.modeNativeHotCache', { count: minutes })}</span>
      </span>
    )
  }
  return <span>{t('import.modeNative')}</span>
}

function SessionPreviewPane({
  session,
  title,
  tier,
  noProject,
  preview,
  loading,
  error,
  projectName,
  continueAgents,
  continuingAgent,
  registeringConfigDir,
  onRetryPreview,
  onRegisterConfigDir,
  onContinueWithAgent,
}: {
  session: DiscoveredImportSession
  title: string
  tier: DiscoveredImportSession['tier']
  /** The session goes to No project, where it works in a scratch folder. */
  noProject: boolean
  preview: SessionImportPreview | null
  loading: boolean
  error: string | null
  projectName: string
  continueAgents: readonly AgentStatus[]
  continuingAgent: boolean
  registeringConfigDir: boolean
  onRetryPreview: () => void
  onRegisterConfigDir: () => void
  onContinueWithAgent: (agentId: AgentId) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const displayTitle = preview?.title ?? title
  const execCwd = preview?.cwd ?? session.cwd
  const model = preview?.model ?? session.model
  const configDir = preview?.configDir ?? session.configDir
  const sourceLine = [
    harnessDisplayName(session.harnessId),
    model,
    configDir ? formatImportCwd(configDir) : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const turnCount = preview?.turnCount ?? preview?.messageCount ?? session.messageCount
  const firstPrompt = preview?.firstPrompt ?? session.firstPrompt
  const latestReply = preview?.latestReply ?? null

  return (
    <>
      <div className="kettu-imp__preview-scroll">
        <h3 className="kettu-imp__preview-title">{displayTitle}</h3>

        <dl className="kettu-imp__facts">
          <dt>{t('import.factProject')}</dt>
          <dd>
            <span className="kettu-imp__fact-strong">{projectName}</span>
            {session.externalWorktree && !noProject && (
              <span className="kettu-imp__fact-muted"> {t('import.fromExternalWorktree')}</span>
            )}
          </dd>

          <dt>{t('import.factExecDir')}</dt>
          {noProject ? (
            <dd>{t('import.noProjectFolder')}</dd>
          ) : (
            <dd className="kettu-imp__fact-mono" title={execCwd ?? undefined}>
              {execCwd ? formatImportCwd(execCwd) : t('import.unknownPath')}
            </dd>
          )}

          <dt>{t('import.factSafety')}</dt>
          <dd>
            {session.externalWorktree && !noProject
              ? t('import.safetyWorktree')
              : t('import.safetyReadOnly')}
          </dd>

          <dt>{t('import.factSource')}</dt>
          <dd className="kettu-imp__fact-single" title={sourceLine}>
            {sourceLine}
          </dd>

          <dt>{t('import.factMode')}</dt>
          <dd>
            <PreviewCacheStatus tier={tier} cache={preview?.cache ?? session.cache} />
          </dd>
        </dl>

        {session.unregisteredConfigDir && session.configDir && (
          <div className="kettu-imp__notice-card">
            <span>
              {t('import.unregisteredConfigHint', {
                agent: harnessDisplayName(session.harnessId),
                dir: formatImportCwd(session.configDir),
              })}
            </span>
            {session.canRegisterConfigDir && (
              <div className="kettu-imp__notice-actions">
                <Button
                  variant="outline"
                  size="xs"
                  disabled={registeringConfigDir}
                  onClick={onRegisterConfigDir}
                >
                  {registeringConfigDir && <Spinner className="size-3" />}
                  {t('import.registerAsAgent')}
                </Button>
              </div>
            )}
          </div>
        )}

        {session.tooLarge && (
          <div className="kettu-imp__notice-card">{t('import.tooLargeHint')}</div>
        )}

        <div className="kettu-imp__block">
          <div className="kettu-imp__block-head">
            <span className="kettu-imp__block-label">{t('import.firstPrompt')}</span>
            <span className="kettu-imp__block-hint">{t('import.readOnDemandHint')}</span>
          </div>
          {loading && !firstPrompt ? (
            <div className="kettu-imp__bubble flex flex-col gap-2">
              <Skeleton className="h-3 w-11/12" />
              <Skeleton className="h-3 w-3/4" />
            </div>
          ) : error && !firstPrompt ? (
            <div className="kettu-imp__bubble flex items-center justify-between gap-2">
              <span className="text-danger">{error}</span>
              <Button variant="outline" size="xs" onClick={onRetryPreview}>
                {t('common:actions.retry')}
              </Button>
            </div>
          ) : firstPrompt ? (
            <div className="kettu-imp__bubble" data-selectable="">
              {firstPrompt}
            </div>
          ) : (
            <div className="kettu-imp__bubble kettu-imp__bubble--muted">
              {session.historyInOriginalTool
                ? t('import.historyInOriginalToolNote')
                : t('import.noFirstPrompt')}
            </div>
          )}
        </div>

        <div className="kettu-imp__block">
          <div className="kettu-imp__block-head">
            <span className="kettu-imp__block-label">{t('import.latestReplySummary')}</span>
            {turnCount != null && turnCount > 0 && (
              <span className="kettu-imp__block-hint">
                {t('import.totalTurns', { count: turnCount })}
              </span>
            )}
          </div>
          {loading && !latestReply ? (
            <div className="kettu-imp__bubble flex flex-col gap-2">
              <Skeleton className="h-3 w-10/12" />
              <Skeleton className="h-3 w-4/5" />
            </div>
          ) : latestReply ? (
            <div className="kettu-imp__bubble" data-selectable="">
              <FormattedPreviewText text={latestReply} />
            </div>
          ) : (
            <div className="kettu-imp__bubble kettu-imp__bubble--muted">
              {session.historyInOriginalTool
                ? t('import.historyInOriginalToolNote')
                : t('import.noLatestReply')}
            </div>
          )}
        </div>
      </div>

      {continueAgents.length > 0 && !session.tooLarge && (
        <div className="kettu-imp__preview-foot">
          <span>{t('import.switchAgentPrompt')}</span>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  disabled={continuingAgent}
                  className="kettu-imp__continue-link"
                />
              }
            >
              {continuingAgent && <Spinner className="size-3" />}
              <span>{t('import.continueWithAnotherAgent')}</span>
              <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={1.9} className="size-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {continueAgents.map((agent) => (
                <DropdownMenuItem key={agent.id} onClick={() => onContinueWithAgent(agent.id)}>
                  <AgentMark agent={agent.id} size={14} />
                  <span>{agent.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </>
  )
}

function FormattedPreviewText({ text }: { text: string }) {
  const parts = splitInlineCode(text)
  return (
    <>
      {parts.map((part, idx) =>
        part.code ? (
          <code key={idx} className="kettu-imp__inline-code">
            {part.text}
          </code>
        ) : (
          <span key={idx}>{part.text}</span>
        ),
      )}
    </>
  )
}

function BatchImportBody({
  items,
  titleOf,
  onRetry,
  onOpenImported,
}: {
  items: readonly BatchImportItemState[]
  titleOf: (session: DiscoveredImportSession) => string
  onRetry: (key: string) => void
  onOpenImported: (item: BatchImportItemState) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  return (
    <div className="kettu-imp__batch-body">
      <div ref={attachBatchGlide} className="kettu-imp__batch-list" role="list">
        {items.map((item) => {
          const title = titleOf(item.session)
          const clickable = item.status === 'imported' && Boolean(item.importedSessionId)
          return (
            <div
              key={item.key}
              role="listitem"
              data-clickable={clickable ? 'true' : undefined}
              className="kettu-imp__batch-row"
              onClick={clickable ? () => onOpenImported(item) : undefined}
            >
              {item.status === 'imported' ? (
                <HugeiconsIcon
                  icon={CheckmarkCircle02Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="kettu-imp__batch-icon--ok size-4"
                />
              ) : item.status === 'running' ? (
                <Spinner className="size-4 shrink-0 text-control-on" />
              ) : item.status === 'error' ? (
                <HugeiconsIcon
                  icon={Alert02Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="kettu-imp__batch-icon--err size-4"
                />
              ) : (
                <span className="kettu-imp__batch-dot" aria-hidden />
              )}

              <div className="kettu-imp__batch-main">
                <span className="kettu-imp__batch-title">{title}</span>
                {item.status === 'error' && item.error && (
                  <span className="kettu-imp__batch-err">
                    {item.error.needsOverrideCwd && item.error.missingCwd
                      ? t('import.missingFolderDetail', { path: item.error.missingCwd })
                      : item.error.message}
                  </span>
                )}
              </div>

              {item.status === 'imported' ? (
                <span className="kettu-imp__batch-badge kettu-imp__batch-badge--ok">
                  {t('import.imported')}
                </span>
              ) : item.status === 'running' ? (
                <span className="kettu-imp__batch-badge kettu-imp__batch-badge--muted">
                  {t('import.writingIndex')}
                </span>
              ) : item.status === 'stopped' ? (
                <span className="kettu-imp__batch-badge kettu-imp__batch-badge--muted">
                  {t('import.batchStopped')}
                </span>
              ) : item.status === 'pending' ? (
                <span className="kettu-imp__batch-badge kettu-imp__batch-badge--muted">
                  {t('import.batchQueued')}
                </span>
              ) : (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={(event) => {
                    event.stopPropagation()
                    onRetry(item.key)
                  }}
                >
                  {item.error?.needsOverrideCwd
                    ? t('import.chooseFolderAndRetry')
                    : t('common:actions.retry')}
                </Button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function LoadingSplitSkeleton() {
  return (
    <div className="kettu-imp__split">
      <div className="kettu-imp__list-col">
        {[0.65, 0.52, 0.72, 0.45, 0.6].map((width) => (
          <div key={width} className="flex flex-col gap-2 px-2 py-2">
            <div className="flex items-center gap-2">
              <Skeleton className="size-3.5 rounded-sm" />
              <Skeleton className="h-3.5" style={{ width: `${width * 100}%` }} />
            </div>
            <Skeleton className="ml-5.5 h-3 w-36" />
          </div>
        ))}
      </div>
      <div className="kettu-imp__preview-col">
        <div className="kettu-imp__preview-scroll">
          <Skeleton className="h-5 w-3/4" />
          <Skeleton className="h-28 w-full rounded-lg" />
          <Skeleton className="h-20 w-full rounded-lg" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
      </div>
    </div>
  )
}
