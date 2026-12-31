// Sidebar footer card and attached details popover for cross-computer updates.
// Uses a calm neutral surface (single 7px status dot, no full-card orange ring or icon `!` badge),
// concrete single-item / multi-item copy, an embedded 24x24px top-right close button backed by
// stable `dismissedTaskIds` anti-bounce state with an undoable toast, and direct routing into the
// global `Settings › Updates` section with pulse-focus.

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { Progress as ProgressPrimitive } from '@base-ui/react/progress'
import { Cancel01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { deriveBrowserExtensionUpdateOffer } from '@shared/browser-extension-updates'
import {
  deriveFleetPopoverSections,
  shouldMountFleetSidebarSurface,
} from '@shared/fleet-harness-updates'
import { resolveFleetTargetReleaseNotesTarget, skippableVersion } from '@shared/updates'
import { harnessOf } from '@shared/thread'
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
import { undoToast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { WaveFill } from '@renderer/components/wave-fill'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  openFleetUpdatesSettings,
  openHostSettingsItem,
} from '@renderer/features/settings/host-sections'
import { openProxySettings } from '@renderer/features/settings/proxy-action'
import { i18n } from '@renderer/lib/i18n'
import { Glyph } from '@renderer/features/shell/glyph'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  cancelFleetBatch,
  confirmPendingHostCommands,
  dismissFleetTasks,
  dismissPendingConfirmHarnesses,
  reconnectFleetNode,
  resetFleetCompleted,
  restartFleetNodeNow,
  restartLocalToFinish,
  restoreFleetDismissed,
  retryFleetNode,
  skipFleetNode,
  startFleetUpdateAllWithHarnesses,
  syncRemoteHostUpdates,
  useFleetUpdatesStore,
  type FleetSidebarState,
} from '@renderer/stores/fleet-updates'
import {
  dismissBrowserExtensionUpdate,
  openBrowserExtensionUpdateDialog,
} from '@renderer/stores/browser-extension-updates'
import {
  openReleaseNotes,
  registerUpdateListSurface,
  useUpdatesStore,
} from '@renderer/stores/updates'
import { deriveFleetViewModel, type FleetTaskItem, type FleetViewModel } from './fleet-view-model'
import {
  retryFleetHarnessUpdate,
  skipFailedFleetHarness,
  skipFleetHarnessUpdates,
} from './harness-updates'
import { skipVersionOn } from './skip-version'
import { CARD_BUTTON } from './update-actions'
import { BetaMiniPill } from './beta-verification-well'
import { BrowserExtensionMark, UpdateMark } from './update-parts'

const BESIDE_SIDEBAR = 18
const DONE_AUTO_HIDE_MS = 3500
const DISMISS_TOAST_MS = 3500
const MINUTE = 60_000
const WATER_WIDTH = 254

const TASK_DOT_TONE: Record<FleetTaskItem['tone'], string> = {
  bad: 'bg-danger',
  warn: 'bg-(--attention-dot)',
  new: 'bg-(--control-on)',
}

/** Single sidebar card for cross-computer updates, opening a details & tasks popover beside it. */
export function FleetSidebarCard({ fleet }: { fleet: FleetSidebarState }) {
  const { t } = useTranslation('updates')
  const [open, setOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const hadTasksRef = useRef(false)
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE

  const view = deriveFleetViewModel(fleet, { now, t })
  // Settling forgets the batch and its errors, which a check must not do.
  const done = view.state === 'done' && fleet.combined.canSettle

  const shouldMount = shouldMountFleetSidebarSurface({
    shouldShowSidebar: fleet.combined.shouldShowSidebar,
    viewState: view.state,
    taskCount: view.tasks.length,
    programCount: view.programs.length,
    totalUpdated: fleet.combined.totalUpdated,
    dismissed: false,
  })

  useEffect(() => {
    if (!shouldMount) return
    return registerUpdateListSurface(() => setOpen(true))
  }, [shouldMount])

  // Once all pending attention tasks clear out, close the popover and settle the batch so the
  // ProtectedSurface wrapper unmounts cleanly instead of lingering with reserved footer height.
  useEffect(() => {
    if (view.tasks.length > 0) {
      hadTasksRef.current = true
      return
    }
    if (hadTasksRef.current && done) {
      hadTasksRef.current = false
      setOpen(false)
      resetFleetCompleted()
    }
  }, [view.tasks.length, done])

  // Auto-settle the completion state after a short moment so it fades out cleanly.
  useEffect(() => {
    if (!done || open) return
    const timer = setTimeout(resetFleetCompleted, DONE_AUTO_HIDE_MS)
    return () => clearTimeout(timer)
  }, [done, open])

  if (!shouldMount) return null

  const dismissCard = (resetOnly = false): void => {
    setOpen(false)
    if (resetOnly) {
      resetFleetCompleted()
      return
    }
    const extOffer = deriveBrowserExtensionUpdateOffer(fleet.browserExtension)
    const dismissedExtensionVersion = extOffer && !extOffer.skipped ? extOffer.version : null
    if (dismissedExtensionVersion) {
      void dismissBrowserExtensionUpdate(dismissedExtensionVersion)
    }
    const snapshot = dismissFleetTasks(fleet.combined.activeDismissIds, {
      dismissKey: fleet.combined.dismissKey,
      markDot: true,
    })
    undoToast(
      {
        title: t('fleet.dismissedToast'),
        description: t('fleet.dismissedToastDesc'),
      },
      {
        label: t('review.undo'),
        onClick: () => {
          restoreFleetDismissed(snapshot)
          if (dismissedExtensionVersion) {
            void dismissBrowserExtensionUpdate(null)
          }
        },
      },
      { id: 'fleet-update-dismissed', duration: DISMISS_TOAST_MS },
    )
  }

  const runDirectTask = (task: FleetTaskItem): void => {
    const { action } = task
    setOpen(false)
    switch (action.kind) {
      case 'restart-self':
        restartLocalToFinish()
        return
      case 'restart-remote':
        void restartFleetNodeNow(action.hostId)
        return
      case 'retry-client':
        void retryFleetNode(action.hostId)
        return
      case 'retry-harness':
        retryFleetHarnessUpdate(action.hostId, action.agentId, action.route)
        return
      case 'confirm-commands':
        void confirmPendingHostCommands(action.items)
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
      case 'open-harness-settings':
        openHostSettingsItem(action.hostId, 'harnesses', harnessOf(action.agentId))
        return
      default:
        openFleetUpdatesSettings({ focusRow: task.focusRow })
        return
    }
  }

  let icon: ReactNode
  let action: ReactNode = null
  let fill: ReactNode = null
  let onClose: (() => void) | undefined
  let closeLabel = t('close')

  switch (view.state) {
    case 'available': {
      const onlyHarness = view.programs.length === 1 && view.programs[0]?.agentId != null
      icon = onlyHarness ? (
        <UpdateMark agentId={view.programs[0]!.agentId} size={20} />
      ) : (
        <BrandIcon size={20} />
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
          {t('app.update')}
        </Button>
      )
      onClose = () => dismissCard(false)
      break
    }

    case 'updating': {
      icon = <TurnDots phase="working" className="size-3.5" />
      fill = (
        <ProgressPrimitive.Root
          value={view.progressPercent}
          max={100}
          aria-label={view.sidebarTitle}
          className="kettu-update-water pointer-events-none absolute inset-0 overflow-hidden rounded-xl"
        >
          <WaveFill
            percent={Math.max(8, view.progressPercent)}
            width={WATER_WIDTH}
            settleMs={600}
            style={
              {
                '--wave-level-duration': 'calc(900ms * var(--motion-scale))',
                '--wave-level-ease': 'var(--ease-out-quint)',
              } as CSSProperties
            }
          />
        </ProgressPrimitive.Root>
      )
      if (view.updatingAside) {
        action = (
          <span className="shrink-0 text-small font-medium text-(--control-on) tabular">
            {view.updatingAside}
          </span>
        )
      }
      onClose = () => {
        setOpen(false)
        void cancelFleetBatch()
      }
      closeLabel = t('fleet.stop')
      break
    }

    case 'attention': {
      const single = view.tasks.length === 1 ? view.tasks[0]! : null
      icon = <BrandIcon size={20} />
      if (single) {
        const isPrimary = Boolean(single.primary) || single.directOnCard
        action = (
          <Button
            size="xs"
            variant={isPrimary ? 'default' : 'outline'}
            title={single.cardActionLabel}
            onClick={(event) => {
              event.stopPropagation()
              if (single.directOnCard) {
                runDirectTask(single)
              } else {
                setOpen(false)
                openFleetUpdatesSettings({ focusRow: single.focusRow })
              }
            }}
            className={cn(CARD_BUTTON, 'max-w-full')}
          >
            <span className="truncate">{single.cardActionLabel}</span>
          </Button>
        )
      } else {
        action = (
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
      }
      onClose = () => dismissCard(false)
      break
    }

    default:
      icon = (
        <span className="grid size-5 shrink-0 place-items-center rounded-full bg-(--success-tint) text-success">
          <Glyph icon={Tick02Icon} size={11} />
        </span>
      )
      onClose = () => dismissCard(true)
      break
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!onClose || (event.key !== 'Backspace' && event.key !== 'Delete')) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (!event.currentTarget.contains(event.target as Node)) return
    event.preventDefault()
    onClose()
  }

  const hasBetaKettuNode =
    view.programs.some((program) => program.id === 'kettu') &&
    fleet.summary.nodes.some(
      (node) =>
        node.status?.channel === 'beta' &&
        (node.phase === 'available' ||
          node.phase === 'downloading' ||
          node.phase === 'ready' ||
          node.phase === 'ready_self_hold' ||
          node.phase === 'restarting' ||
          node.phase === 'updated'),
    )

  return (
    <ProtectedSurface surface="update" elevated={view.state !== 'done'}>
      <Popover open={open} onOpenChange={setOpen}>
        <div
          ref={cardRef}
          role="group"
          aria-label={view.sidebarTitle}
          data-update-card=""
          onKeyDown={onKeyDown}
          className={cn(
            'group/card relative overflow-hidden rounded-xl bg-(--shell-card) transition-shadow duration-(--duration-fast)',
            open
              ? 'shadow-(--shell-card-shadow-hover)'
              : 'shadow-(--shell-card-shadow) hover:shadow-(--shell-card-shadow-hover)',
          )}
        >
          {fill}
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={t('fleet.details')}
                className="absolute inset-0 rounded-xl outline-none focus-visible:focus-ring"
              />
            }
          />
          <div className="pointer-events-none relative flex flex-col gap-1.5 px-2.5 py-2.25">
            <div className="flex items-center gap-2">
              <span className="relative flex size-5 shrink-0 items-center justify-center">
                {icon}
              </span>
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-control leading-4.5 font-medium text-(--shell-ink)">
                {view.sidebarDotTone && (
                  <span
                    aria-hidden
                    className={cn(
                      'size-1.75 shrink-0 rounded-full',
                      TASK_DOT_TONE[view.sidebarDotTone],
                    )}
                  />
                )}
                <span className="truncate">{view.sidebarTitle}</span>
                {hasBetaKettuNode && <BetaMiniPill />}
              </span>
              {onClose && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label={closeLabel}
                        onClick={(event) => {
                          event.stopPropagation()
                          onClose()
                        }}
                        className="pointer-events-auto relative z-10 -my-0.75 -mr-0.75 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-(--shell-faint) transition-colors duration-(--duration-fast) hover:bg-(--shell-hover) hover:text-(--shell-ink) focus-visible:focus-ring"
                      />
                    }
                  >
                    <Glyph icon={Cancel01Icon} size={13} />
                  </TooltipTrigger>
                  <TooltipContent>{closeLabel}</TooltipContent>
                </Tooltip>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 pl-7">
              <span
                title={view.sidebarSub}
                className="min-w-20 flex-1 truncate text-small leading-4 text-(--shell-muted)"
              >
                {view.sidebarSub}
              </span>
              {action && (
                <span className="pointer-events-auto relative z-10 ml-auto flex max-w-full shrink-0">
                  {action}
                </span>
              )}
            </div>
          </div>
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
  const updateStatus = useUpdatesStore((s) => s.status)
  const currentVersion = updateStatus?.current ?? null
  const pendingActions = useFleetUpdatesStore((s) => s.pendingActions)
  const [expandedCommands, setExpandedCommands] = useState<Record<string, boolean>>({})
  const kettuProgram = view.programs.find((p) => p.id === 'kettu') ?? null
  const highestTargetVersion = kettuProgram?.version ?? fleet.summary.highestTargetVersion
  // A computer whose Kettu is too old to skip is left as it is.
  const skippable = fleet.summary.primaryNodes.filter(
    (node) =>
      (node.phase === 'available' || node.phase === 'ready') &&
      skippableVersion(node.status) !== null,
  )
  const sections = deriveFleetPopoverSections({
    viewState: view.state,
    tasks: view.tasks,
    programs: view.programs,
    canUpdateAll: view.canUpdateAll,
    onlyRestartSelf: view.onlyRestartSelf,
  })

  const openUpdatesSettings = (focusRow?: string): void => {
    onClose()
    openFleetUpdatesSettings(focusRow ? { focusRow } : undefined)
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
        openUpdatesSettings(task.focusRow)
        return
      case 'open-harness-settings':
        onClose()
        openHostSettingsItem(action.hostId, 'harnesses', harnessOf(action.agentId))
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
                openReleaseNotes(
                  resolveFleetTargetReleaseNotesTarget({
                    targetVersion: highestTargetVersion,
                    currentVersion,
                    localState: updateStatus?.state ?? null,
                  }),
                )
              }}
              className="cursor-pointer border-0 bg-transparent p-0 text-small text-tertiary hover:text-secondary"
            >
              {t('whatsNew')}
            </button>
          )}
          <button
            type="button"
            onClick={() => openUpdatesSettings()}
            className="cursor-pointer border-0 bg-transparent p-0 text-small text-tertiary hover:text-secondary"
          >
            {t('fleet.openUpdatesSettings')}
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
                    {task.network && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose()
                          openProxySettings(task.hostId)
                        }}
                        className="rounded-xs text-caption text-secondary underline decoration-border-strong underline-offset-2 outline-none hover:text-primary hover:decoration-current focus-visible:focus-ring"
                      >
                        {i18n.t('settings:agents.task.proxySettings')}
                      </button>
                    )}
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
                      title={
                        inlineCommand && commandOpen ? t('fleet.hideCommand') : task.actionLabel
                      }
                      onClick={() => runTask(task)}
                      className={cn(CARD_BUTTON, 'max-w-48')}
                    >
                      <span className="truncate">
                        {inlineCommand && commandOpen ? t('fleet.hideCommand') : task.actionLabel}
                      </span>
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
            <li
              key={program.id}
              className="group/row flex items-center gap-2.5 px-3 py-2.25 text-control"
            >
              {program.id === 'browser-extension' ? (
                <BrowserExtensionMark size={18} />
              ) : (
                <UpdateMark agentId={program.agentId} size={18} />
              )}
              <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <span className="truncate font-medium text-primary">{program.name}</span>
                {(program.versionsText ?? program.version) && (
                  <span className="shrink-0 font-mono text-caption text-tertiary tabular">
                    {program.versionsText ?? program.version}
                  </span>
                )}
              </div>
              {program.id === 'browser-extension' ? (
                <div className="flex shrink-0 items-center gap-1">
                  {program.version && (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => void dismissBrowserExtensionUpdate(program.version)}
                      className={cn(
                        CARD_BUTTON,
                        'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 no-hover:opacity-100',
                      )}
                    >
                      {t('review.skip')}
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      onClose()
                      openBrowserExtensionUpdateDialog(program.extensionTarget)
                    }}
                    className={CARD_BUTTON}
                  >
                    {t('app.update')}
                  </Button>
                </div>
              ) : (
                <>
                  <span className="max-w-36 shrink-0 truncate text-small text-tertiary">
                    {program.hosts.join(t('fleet.hostSeparator'))}
                  </span>
                  {program.id === 'kettu' && skippable.length > 0 && (
                    <Button
                      size="xs"
                      variant="ghost"
                      title={t('version.skipOn', {
                        hosts: skippable
                          .map((node) => (node.isSelf ? t('fleet.thisComputer') : node.name))
                          .join(t('fleet.hostSeparator')),
                      })}
                      onClick={() => {
                        onClose()
                        void skipVersionOn(skippable.map((node) => node.id))
                      }}
                      className={CARD_BUTTON}
                    >
                      {t('review.skip')}
                    </Button>
                  )}
                </>
              )}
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
              onClick={() => openUpdatesSettings()}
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
              {t('fleet.restartSelfAction')}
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
