// Sidebar footer card and attached details popover for cross-computer updates.
// Renders pending attention tasks with in-place Retry/Skip controls, jumps to local Settings ›
// Remote access focused on `fleet-update`, and unmounts ProtectedSurface once dismissed or clear.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Cancel01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  deriveFleetPopoverSections,
  shouldMountFleetSidebarSurface,
} from '@shared/fleet-harness-updates'
import { BrandIcon } from '@renderer/components/brand'
import { CommandLine } from '@renderer/components/command-line'
import { Button } from '@renderer/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  openFleetUpdatesSettings,
  openHostSettingsItem,
} from '@renderer/features/settings/host-sections'
import { Glyph } from '@renderer/features/shell/glyph'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  confirmPendingHostCommands,
  dismissFleetBanner,
  dismissPendingConfirmHarnesses,
  reconnectFleetNode,
  resetFleetCompleted,
  restartFleetNodeNow,
  restartLocalToFinish,
  retryFleetNode,
  skipFleetNode,
  startFleetUpdateAllWithHarnesses,
  syncRemoteHostUpdates,
  useFleetUpdatesStore,
  type FleetSidebarState,
} from '@renderer/stores/fleet-updates'
import { openReleaseNotes, useUpdatesStore } from '@renderer/stores/updates'
import { deriveFleetViewModel, type FleetTaskItem, type FleetViewModel } from './fleet-view-model'
import {
  retryFleetHarnessUpdate,
  skipFailedFleetHarness,
  skipFleetHarnessUpdates,
} from './harness-updates'
import { CARD_BUTTON } from './update-actions'
import { UpdateMark } from './update-parts'

const BESIDE_SIDEBAR = 18
const DONE_AUTO_HIDE_MS = 3500
const MINUTE = 60_000
const LOCAL_DISMISS_FALLBACK = '__dismissed__'

const TASK_DOT_TONE: Record<FleetTaskItem['tone'], string> = {
  bad: 'bg-danger',
  warn: 'bg-warning',
  new: 'bg-(--control-on)',
}

/** Single sidebar card for cross-computer updates, opening a details & tasks popover beside it. */
export function FleetSidebarCard({ fleet }: { fleet: FleetSidebarState }) {
  const { t } = useTranslation('updates')
  const [open, setOpen] = useState(false)
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const listAsked = useUpdatesStore((s) => s.listAsked)
  const asked = useRef(listAsked)
  const hadTasksRef = useRef(false)
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE

  useEffect(() => {
    if (listAsked === asked.current) return
    asked.current = listAsked
    setOpen(true)
  }, [listAsked])

  const view = deriveFleetViewModel(fleet, { now, t })
  const currentKey = fleet.combined.dismissKey ?? LOCAL_DISMISS_FALLBACK
  const locallyDismissed = dismissedKey !== null && dismissedKey === currentKey

  // Once all pending attention tasks clear out, close the popover and settle the batch so the
  // ProtectedSurface wrapper unmounts cleanly instead of lingering with reserved footer height.
  useEffect(() => {
    if (view.tasks.length > 0) {
      hadTasksRef.current = true
      return
    }
    if (hadTasksRef.current && view.state === 'done') {
      hadTasksRef.current = false
      setOpen(false)
      resetFleetCompleted()
    }
  }, [view.tasks.length, view.state])

  // Auto-settle the completion state after a short moment so it fades out cleanly.
  useEffect(() => {
    if (view.state !== 'done' || open) return
    const timer = setTimeout(resetFleetCompleted, DONE_AUTO_HIDE_MS)
    return () => clearTimeout(timer)
  }, [view.state, open])

  const shouldMount = shouldMountFleetSidebarSurface({
    shouldShowSidebar: fleet.combined.shouldShowSidebar,
    viewState: view.state,
    taskCount: view.tasks.length,
    programCount: view.programs.length,
    totalUpdated: fleet.combined.totalUpdated,
    dismissed: locallyDismissed,
  })

  if (!shouldMount) return null

  const dismissCard = (resetOnly = false): void => {
    setOpen(false)
    setDismissedKey(currentKey)
    if (resetOnly) {
      resetFleetCompleted()
    } else {
      dismissFleetBanner(fleet.combined.dismissKey, true)
    }
  }

  let icon: ReactNode
  let titleNode: ReactNode = view.title
  let action: ReactNode = null
  let below: ReactNode = null
  let onClose: (() => void) | undefined
  let attentionRing = false

  switch (view.state) {
    case 'available': {
      const onlyHarness = view.programs.length === 1 && view.programs[0]?.agentId != null
      icon = onlyHarness ? (
        <span className="relative flex size-6 shrink-0 items-center justify-center">
          <UpdateMark agentId={view.programs[0]!.agentId} size={22} />
        </span>
      ) : (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-(--control-on) px-1 text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)] tabular">
            {view.programs.length}
          </span>
        </span>
      )
      action = (
        <Button
          size="xs"
          onClick={(event) => {
            event.stopPropagation()
            void startFleetUpdateAllWithHarnesses()
          }}
          className={CARD_BUTTON}
        >
          {t('fleet.updateAll')}
        </Button>
      )
      onClose = () => dismissCard(false)
      break
    }

    case 'updating':
      icon = <TurnDots phase="working" className="size-3.5" />
      below = (
        <div className="relative h-0.75 w-full overflow-hidden rounded-full bg-border-default">
          <div
            className="h-full rounded-full bg-(--control-on) transition-[width] duration-(--duration-morph)"
            style={{ width: `${Math.max(6, view.progressPercent)}%` }}
          />
        </div>
      )
      break

    case 'attention':
      attentionRing = !view.onlyRestartSelf
      icon = view.onlyRestartSelf ? (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-(--control-on) px-1 text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)] tabular">
            1
          </span>
        </span>
      ) : (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid size-3.5 place-items-center rounded-full bg-(--attention-dot) text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)]">
            !
          </span>
        </span>
      )
      if (!view.onlyRestartSelf) {
        titleNode = (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--attention-dot)" />
            <span className="truncate">{view.title}</span>
          </span>
        )
      }
      action = view.onlyRestartSelf ? (
        <Button
          size="xs"
          onClick={(event) => {
            event.stopPropagation()
            restartLocalToFinish()
          }}
          className={CARD_BUTTON}
        >
          {t('app.restart')}
        </Button>
      ) : (
        <Button
          size="xs"
          variant="outline"
          onClick={(event) => {
            event.stopPropagation()
            setOpen(false)
            openFleetUpdatesSettings()
          }}
          className={CARD_BUTTON}
        >
          {t('fleet.openComputers')}
        </Button>
      )
      onClose = () => dismissCard(false)
      break

    default:
      icon = (
        <span className="grid size-5.5 shrink-0 place-items-center rounded-full bg-(--success-tint) text-success">
          <Glyph icon={Tick02Icon} size={12} />
        </span>
      )
      onClose = () => dismissCard(true)
      break
  }

  return (
    <ProtectedSurface surface="update" elevated={view.state !== 'done'}>
      <Popover open={open} onOpenChange={setOpen}>
        <div
          ref={cardRef}
          role="group"
          aria-label={view.title}
          data-update-card=""
          className={cn(
            'group/card relative rounded-xl bg-(--shell-card) transition-shadow duration-(--duration-fast)',
            attentionRing
              ? 'ring-1 ring-(--attention) shadow-(--shell-card-shadow)'
              : open
                ? 'shadow-(--shell-card-shadow-hover)'
                : 'shadow-(--shell-card-shadow) hover:shadow-(--shell-card-shadow-hover)',
          )}
        >
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={t('fleet.details')}
                className="absolute inset-0 rounded-xl outline-none focus-visible:focus-ring"
              />
            }
          />
          <div className="pointer-events-none relative flex min-h-11 items-center gap-2.5 py-2 pr-2 pl-2.5">
            <span className="pointer-events-auto relative flex shrink-0">{icon}</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-control font-medium text-(--shell-ink)">
                {titleNode}
              </span>
              <span className="truncate text-small text-(--shell-muted)">{view.sub}</span>
            </span>
            {action && <span className="pointer-events-auto relative flex shrink-0">{action}</span>}
          </div>
          {below && <div className="relative px-2.5 pb-2.25">{below}</div>}
          {onClose && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="outline"
                    size="icon-xs"
                    aria-label={t('close')}
                    onClick={(event) => {
                      event.stopPropagation()
                      onClose()
                    }}
                    className="absolute -top-1.5 -right-1.5 z-10 size-4.5 rounded-full bg-(--shell-card) text-(--shell-faint) opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/card:opacity-100 group-hover/card:opacity-100 hover:text-(--shell-ink) focus-visible:opacity-100 no-hover:opacity-100 [&_svg:not([class*=size-])]:size-3"
                  />
                }
              >
                <Glyph icon={Cancel01Icon} size={12} />
              </TooltipTrigger>
              <TooltipContent>{t('close')}</TooltipContent>
            </Tooltip>
          )}
        </div>

        <PopoverContent
          anchor={cardRef}
          side="right"
          align="end"
          sideOffset={BESIDE_SIDEBAR}
          className="w-92.5 max-w-[calc(100vw-2rem)] gap-0 overflow-hidden p-0"
        >
          <FleetReviewPopover fleet={fleet} view={view} onClose={() => setOpen(false)} />
        </PopoverContent>
      </Popover>
    </ProtectedSurface>
  )
}

function FleetReviewPopover({
  fleet,
  view,
  onClose,
}: {
  fleet: FleetSidebarState
  view: FleetViewModel
  onClose: () => void
}) {
  const { t } = useTranslation('updates')
  const currentVersion = useUpdatesStore((s) => s.status?.current ?? null)
  const pendingActions = useFleetUpdatesStore((s) => s.pendingActions)
  const [expandedCommands, setExpandedCommands] = useState<Record<string, boolean>>({})
  const kettuProgram = view.programs.find((p) => p.id === 'kettu') ?? null
  const highestTargetVersion = kettuProgram?.version ?? fleet.summary.highestTargetVersion
  const sections = deriveFleetPopoverSections({
    viewState: view.state,
    tasks: view.tasks,
    programs: view.programs,
    canUpdateAll: view.canUpdateAll,
    onlyRestartSelf: view.onlyRestartSelf,
  })

  const openUpdatesSettings = (): void => {
    onClose()
    openFleetUpdatesSettings()
  }

  const runTask = (task: FleetTaskItem): void => {
    const { action } = task
    switch (action.kind) {
      case 'retry-client':
        void retryFleetNode(action.hostId)
        return
      case 'retry-harness':
        retryFleetHarnessUpdate(action.hostId, action.agentId, action.route)
        return
      case 'confirm-commands':
        onClose()
        void confirmPendingHostCommands(action.items)
        return
      case 'restart-self':
        onClose()
        restartLocalToFinish()
        return
      case 'restart-remote':
        void restartFleetNodeNow(action.hostId)
        return
      case 'check-host':
        void syncRemoteHostUpdates(action.hostId)
        return
      case 'reconnect':
        void reconnectFleetNode(action.hostId)
        return
      case 'download-self':
        void window.kettu.updates.download()
        return
      case 'manual-command-dialog':
        setExpandedCommands((prev) => ({ ...prev, [task.id]: !prev[task.id] }))
        return
      case 'confirm-dialog':
      case 'link-only-dialog':
        openUpdatesSettings()
        return
      case 'open-harness-settings':
        onClose()
        openHostSettingsItem(action.hostId, 'harnesses', action.agentId)
        return
    }
  }

  const skipTask = (task: FleetTaskItem): void => {
    const { skipAction } = task
    if (!skipAction) return
    switch (skipAction.kind) {
      case 'skip-client':
        void skipFleetNode(skipAction.hostId)
        return
      case 'skip-failed-harness':
        skipFailedFleetHarness(skipAction.hostId, skipAction.agentId)
        return
      case 'skip-harness':
        skipFleetHarnessUpdates([{ hostId: skipAction.hostId, agentId: skipAction.agentId }])
        return
      case 'skip-confirm-commands':
        dismissPendingConfirmHarnesses(skipAction.items)
        skipFleetHarnessUpdates(
          skipAction.items.map(({ hostId, agentId }) => ({ hostId, agentId })),
        )
        return
    }
  }

  return (
    <div className="flex flex-col">
      <div className="flex items-center px-3 py-2.5 shadow-[inset_0_calc(var(--hairline)*-1)_0_var(--border-subtle)]">
        <PopoverTitle className="flex flex-1 items-center gap-2 text-control leading-4 font-semibold">
          {view.state === 'updating' && <TurnDots phase="working" />}
          {view.title}
        </PopoverTitle>
        <div className="flex items-center gap-2.5">
          {highestTargetVersion && kettuProgram && (
            <button
              type="button"
              onClick={() => {
                onClose()
                openReleaseNotes({
                  version: highestTargetVersion,
                  fromVersion:
                    currentVersion && currentVersion !== highestTargetVersion
                      ? currentVersion
                      : null,
                  context: 'about',
                })
              }}
              className="cursor-pointer border-0 bg-transparent p-0 text-small text-tertiary hover:text-secondary"
            >
              {t('whatsNew')}
            </button>
          )}
          <button
            type="button"
            onClick={openUpdatesSettings}
            className="cursor-pointer border-0 bg-transparent p-0 text-small text-tertiary hover:text-secondary"
          >
            {t('fleet.openSettings')}
          </button>
        </div>
      </div>

      {sections.showTasks && (
        <ul className="max-h-72 divide-y divide-border-subtle overflow-y-auto">
          {sections.tasks.map((task) => {
            const busy = Boolean(task.pendingKey && pendingActions[task.pendingKey])
            const inlineCommand =
              task.action.kind === 'manual-command-dialog'
                ? (task.manualCommand ?? task.action.node.manualCommand ?? 'kettu update')
                : null
            const commandOpen = Boolean(inlineCommand && expandedCommands[task.id])
            return (
              <li key={task.id} className="flex flex-col gap-2 px-3 py-2.5 text-control">
                <div className="flex items-start gap-2.5">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-1.5 size-1.5 shrink-0 rounded-full',
                      TASK_DOT_TONE[task.tone],
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-control leading-4 font-medium text-primary">
                      {task.title}
                    </div>
                    <div
                      title={task.sub}
                      className="mt-0.5 line-clamp-2 text-caption leading-4 text-tertiary"
                    >
                      {task.sub}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {task.skipAction && (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => skipTask(task)}
                        className={CARD_BUTTON}
                      >
                        {t('review.skip')}
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant={task.primary ? 'default' : 'secondary'}
                      disabled={busy}
                      aria-expanded={inlineCommand ? commandOpen : undefined}
                      onClick={() => runTask(task)}
                      className={CARD_BUTTON}
                    >
                      {inlineCommand && commandOpen ? t('fleet.hideCommand') : task.actionLabel}
                    </Button>
                  </div>
                </div>
                {commandOpen && inlineCommand && (
                  <div className="pl-4">
                    <CommandLine command={inlineCommand} wrap />
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {sections.showPrograms && (
        <ul
          className={cn(
            'max-h-80 divide-y divide-border-subtle overflow-y-auto',
            sections.showDividerBetween &&
              'shadow-[inset_0_var(--hairline)_0_var(--border-subtle)]',
          )}
        >
          {sections.programs.map((program) => (
            <li key={program.id} className="flex items-center gap-2.5 px-3 py-2.25 text-control">
              <UpdateMark agentId={program.agentId} size={18} />
              <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span className="truncate font-medium text-primary">{program.name}</span>
                {program.version && (
                  <span className="shrink-0 font-mono text-caption text-tertiary tabular">
                    {program.version}
                  </span>
                )}
              </div>
              <span className="max-w-36 shrink-0 truncate text-small text-tertiary">
                {program.hosts.join(t('fleet.hostSeparator'))}
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-center justify-between gap-2 bg-subtle px-3 py-2.25 shadow-[inset_0_var(--hairline)_0_var(--border-subtle)]">
        <span className="truncate text-caption text-tertiary">{view.sub}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {sections.showViewAll && (
            <Button
              size="xs"
              variant="outline"
              onClick={openUpdatesSettings}
              className={CARD_BUTTON}
            >
              {t('fleet.viewAll')}
            </Button>
          )}
          {sections.showRestartSelf ? (
            <Button
              size="xs"
              onClick={() => {
                onClose()
                restartLocalToFinish()
              }}
              className={CARD_BUTTON}
            >
              {t('app.restart')}
            </Button>
          ) : sections.showUpdateAll ? (
            <Button
              size="xs"
              onClick={() => {
                onClose()
                void startFleetUpdateAllWithHarnesses()
              }}
              className={CARD_BUTTON}
            >
              {t('fleet.updateAll')}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
