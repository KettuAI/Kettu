// Sidebar footer card and attached review popover for multi-host client & harness updates.
// Replaces the single-host UpdateCard whenever remote clients or remote harnesses participate so
// the sidebar never stacks a second update card. Uses 3x3 TurnDots / BackgroundDots for activity.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Cancel01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { FleetHarnessItem, FleetHarnessSummary } from '@shared/fleet-harness-updates'
import {
  FLEET_RESTART_INCOMPLETE_ERROR,
  type FleetNodeSnapshot,
  type FleetSummary,
} from '@shared/fleet-updates'
import { BrandIcon } from '@renderer/components/brand'
import { Button } from '@renderer/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { DeviceTile, HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { i18n } from '@renderer/lib/i18n'
import { cn } from '@renderer/lib/utils'
import {
  dismissFleetBanner,
  resetFleetCompleted,
  restartFleetNodeNow,
  restartLocalToFinish,
  retryFleetNode,
  startFleetUpdateAllWithHarnesses,
  updateFleetNode,
  type FleetSidebarState,
} from '@renderer/stores/fleet-updates'
import { openReleaseNotes, useUpdatesStore } from '@renderer/stores/updates'
import { openSettings } from '@renderer/stores/view'
import {
  closeFleetHarnessFailure,
  forgetFleetHarnessUpdate,
  requestFleetHarnessUpdates,
  retryFleetHarnessUpdate,
  skipFleetHarnessUpdates,
  stopFleetHarnessUpdate,
  unskipFleetHarnessUpdate,
} from './harness-updates'
import { CARD_BUTTON } from './update-actions'
import { UpdateMark, UpdateNowDialog } from './update-parts'

const BESIDE_SIDEBAR = 18
const DONE_AUTO_HIDE_MS = 3500

function uniqueHarnessNames(items: readonly FleetHarnessItem[]): string {
  const names: string[] = []
  for (const item of items) {
    if (!names.includes(item.name)) names.push(item.name)
  }
  return names.join(i18n.t('sidebar:footer.listSeparator'))
}

/** Single sidebar card for multi-host client & harness updates, opening a review popover beside it. */
export function FleetSidebarCard({ fleet }: { fleet: FleetSidebarState }) {
  const { t } = useTranslation('updates')
  const [open, setOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const listAsked = useUpdatesStore((s) => s.listAsked)
  const asked = useRef(listAsked)

  useEffect(() => {
    if (listAsked === asked.current) return
    asked.current = listAsked
    setOpen(true)
  }, [listAsked])

  const { summary, harnesses, combined } = fleet
  const { primaryNodes, highestTargetVersion, counts } = summary
  const { overallPhase, totalTriggerable, totalAttention, totalUpdated, totalScope, totalWaiting } =
    combined

  const hasClientTriggerable = counts.triggerable > 0
  const hasHarnessTriggerable = harnesses.counts.triggerable > 0
  const hasClientsInScope = primaryNodes.length > 0
  const hasHarnessesInScope = harnesses.items.some((item) => !item.skipped)

  // Auto-settle the completion state after a short moment so it fades out cleanly.
  useEffect(() => {
    if (overallPhase !== 'done' || open) return
    const timer = setTimeout(resetFleetCompleted, DONE_AUTO_HIDE_MS)
    return () => clearTimeout(timer)
  }, [overallPhase, open])

  let icon: ReactNode
  let title: ReactNode
  let note: ReactNode
  let action: ReactNode = null
  let below: ReactNode = null
  let onClose: (() => void) | undefined
  let attentionRing = false

  switch (overallPhase) {
    case 'available': {
      const singleHarness =
        !hasClientTriggerable && harnesses.triggerableItems.length === 1
          ? harnesses.triggerableItems[0]!
          : null
      const badgeCount = totalTriggerable > 0 ? totalTriggerable : harnesses.counts.manual
      icon = singleHarness ? (
        <span className="relative flex size-6 shrink-0 items-center justify-center">
          <UpdateMark agentId={singleHarness.agentId} size={22} />
        </span>
      ) : (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-(--control-on) px-1 text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)] tabular">
            {badgeCount}
          </span>
        </span>
      )

      if (hasClientTriggerable && hasHarnessTriggerable) {
        title = t('fleet.sidebarTitleMixedAvailable', { count: totalTriggerable })
        note = t('fleet.sidebarNoteMixedAvailable', {
          version: highestTargetVersion ?? '',
          harnesses: harnesses.counts.triggerable,
        })
      } else if (hasClientTriggerable) {
        title = t('fleet.sidebarTitleAvailable', { count: counts.triggerable })
        note = t('fleet.sidebarNoteAvailable', { version: highestTargetVersion ?? '' })
      } else if (singleHarness) {
        const hostLabel = singleHarness.isSelf ? t('fleet.selfBadge') : singleHarness.hostName
        title = t('harness.offer', { name: singleHarness.name, version: singleHarness.to })
        note = `${singleHarness.versions} · ${hostLabel}`
      } else if (hasHarnessTriggerable) {
        title = t('fleet.sidebarTitleHarnessesAvailable', { count: harnesses.counts.triggerable })
        note = t('fleet.sidebarNoteHarnessesAvailable', {
          names: uniqueHarnessNames(harnesses.triggerableItems),
        })
      } else {
        title = t('fleet.sidebarTitleManualHarnesses', { count: harnesses.counts.manual })
        note = t('fleet.sidebarNoteManualHarnesses')
      }

      action =
        totalTriggerable > 0 ? (
          <Button
            size="xs"
            onClick={(event) => {
              event.stopPropagation()
              void startFleetUpdateAllWithHarnesses()
            }}
            className={CARD_BUTTON}
          >
            {t('fleet.updateAllShort')}
          </Button>
        ) : (
          <Button
            size="xs"
            variant="outline"
            onClick={(event) => {
              event.stopPropagation()
              openSettings('hosts')
            }}
            className={CARD_BUTTON}
          >
            {t('fleet.aboutOpenHosts')}
          </Button>
        )
      onClose = () => dismissFleetBanner(combined.dismissKey, true)
      break
    }

    case 'running': {
      const installingHarness = harnesses.items.find((item) => item.phase === 'installing')
      icon = <TurnDots phase="working" className="size-3.5" />
      title =
        hasClientsInScope && hasHarnessesInScope
          ? t('fleet.sidebarTitleRunningMixed', { done: totalUpdated, total: totalScope })
          : hasClientsInScope
            ? t('fleet.sidebarTitleRunning', { done: counts.updated, total: primaryNodes.length })
            : t('fleet.sidebarTitleRunningHarnesses', { done: totalUpdated, total: totalScope })
      note =
        totalWaiting > 0
          ? t('fleet.sidebarNoteRunning', { waiting: totalWaiting })
          : installingHarness
            ? t('fleet.sidebarNoteRunningInstalling', {
                name: installingHarness.name,
                host: installingHarness.isSelf ? t('fleet.selfBadge') : installingHarness.hostName,
              })
            : t('fleet.sidebarNoteRunningParallel')
      below = (
        <div className="relative h-0.75 w-full overflow-hidden rounded-full bg-border-default">
          <div
            className="h-full rounded-full bg-(--control-on) transition-[width] duration-(--duration-morph)"
            style={{ width: `${Math.max(6, combined.progressPercent)}%` }}
          />
        </div>
      )
      break
    }

    case 'attention':
      attentionRing = true
      icon = (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid size-3.5 place-items-center rounded-full bg-(--attention-dot) text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)]">
            !
          </span>
        </span>
      )
      title = (
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-(--attention-dot)" />
          <span className="truncate">
            {harnesses.counts.failed > 0
              ? t('fleet.sidebarTitleAttentionMixed', { count: totalAttention })
              : t('fleet.sidebarTitleAttention', { count: totalAttention })}
          </span>
        </span>
      )
      note = t('fleet.sidebarNoteAttention')
      action = (
        <Button
          size="xs"
          variant="outline"
          onClick={(event) => {
            event.stopPropagation()
            openSettings('hosts')
          }}
          className={CARD_BUTTON}
        >
          {t('fleet.aboutOpenHosts')}
        </Button>
      )
      break

    case 'self_ready':
      icon = (
        <span className="relative flex size-6 shrink-0">
          <BrandIcon size={24} />
          <span className="absolute -right-1 -bottom-0.75 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-success px-1 text-[9.5px] font-bold text-(--on-fill) shadow-[0_0_0_1.5px_var(--shell-card)] tabular">
            {totalUpdated + totalWaiting}
          </span>
        </span>
      )
      title = t('fleet.sidebarTitleSelfReady')
      note = t('fleet.sidebarNoteSelfReady', { version: highestTargetVersion ?? '' })
      action = (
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
      )
      break

    default:
      icon = (
        <span className="grid size-5.5 shrink-0 place-items-center rounded-full bg-(--success-tint) text-success">
          <Glyph icon={Tick02Icon} size={12} />
        </span>
      )
      if (hasClientsInScope && harnesses.counts.updated > 0) {
        title = t('fleet.sidebarTitleDoneMixed', { count: totalUpdated })
        note = t('fleet.sidebarNoteDone', { version: highestTargetVersion ?? '' })
      } else if (hasClientsInScope) {
        title = t('fleet.sidebarTitleDone', { count: counts.updated })
        note = t('fleet.sidebarNoteDone', { version: highestTargetVersion ?? '' })
      } else {
        title = t('fleet.sidebarTitleDoneHarnesses', { count: harnesses.counts.updated })
        note = t('fleet.sidebarNoteDoneHarnesses')
      }
      onClose = resetFleetCompleted
      break
  }

  return (
    <ProtectedSurface surface="update" elevated={overallPhase !== 'done'}>
      <Popover open={open} onOpenChange={setOpen}>
        <div
          ref={cardRef}
          role="group"
          aria-label={typeof title === 'string' ? title : t('fleet.titleRunning')}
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
                aria-label={t('several.details')}
                className="absolute inset-0 rounded-xl outline-none focus-visible:focus-ring"
              />
            }
          />
          <div className="pointer-events-none relative flex min-h-11 items-center gap-2.5 py-2 pr-2 pl-2.5">
            <span className="pointer-events-auto relative flex shrink-0">{icon}</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-control font-medium text-(--shell-ink)">{title}</span>
              <span className="truncate text-small text-(--shell-muted)">{note}</span>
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
                    onClick={onClose}
                    className="absolute -top-1.5 -right-1.5 size-4.5 rounded-full text-(--shell-faint) opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/card:opacity-100 group-hover/card:opacity-100 hover:text-(--shell-ink) focus-visible:opacity-100 no-hover:opacity-100 [&_svg:not([class*=size-])]:size-3"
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
          <FleetReviewPopover
            summary={summary}
            harnesses={harnesses}
            overallPhase={overallPhase}
            totalTriggerable={totalTriggerable}
            onClose={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>
    </ProtectedSurface>
  )
}

function FleetReviewPopover({
  summary,
  harnesses,
  overallPhase,
  totalTriggerable,
  onClose,
}: {
  summary: FleetSummary
  harnesses: FleetHarnessSummary
  overallPhase: FleetSidebarState['combined']['overallPhase']
  totalTriggerable: number
  onClose: () => void
}) {
  const { t } = useTranslation('updates')
  const currentVersion = useUpdatesStore((s) => s.status?.current ?? null)
  const { primaryNodes, highestTargetVersion } = summary

  const footerCaption =
    overallPhase === 'self_ready'
      ? t('fleet.sidebarNoteSelfReady', { version: highestTargetVersion ?? '' })
      : harnesses.counts.manual > 0 && totalTriggerable > 0
        ? t('fleet.manualExcludedNote', { count: harnesses.counts.manual })
        : primaryNodes.length > 0
          ? t('fleet.subAvailableWithSelf')
          : t('review.note')

  return (
    <div className="flex flex-col">
      <div className="flex items-center px-3 py-2.5 shadow-[inset_0_calc(var(--hairline)*-1)_0_var(--border-subtle)]">
        <PopoverTitle className="flex flex-1 items-center gap-2 text-control leading-4 font-semibold">
          {overallPhase === 'running' && <TurnDots phase="working" />}
          {t('review.title')}
        </PopoverTitle>
        <div className="flex items-center gap-2.5">
          {highestTargetVersion && primaryNodes.length > 0 && (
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
            onClick={() => {
              onClose()
              openSettings('hosts')
            }}
            className="cursor-pointer border-0 bg-transparent p-0 text-small text-tertiary hover:text-secondary"
          >
            {t('fleet.manageInSettings')}
          </button>
        </div>
      </div>

      <div className="max-h-96 overflow-y-auto">
        {primaryNodes.length > 0 && (
          <>
            <div className="flex items-center justify-between px-3 pt-2 pb-1 text-[11px] font-semibold text-tertiary">
              <span>{t('fleet.reviewSection', { count: primaryNodes.length })}</span>
              {highestTargetVersion && (
                <span className="font-mono font-normal">{highestTargetVersion}</span>
              )}
            </div>
            <ul className="flex flex-col">
              {primaryNodes.map((node) => (
                <FleetPopoverRow key={node.id ?? '__self__'} node={node} onClose={onClose} />
              ))}
            </ul>
          </>
        )}

        {harnesses.items.length > 0 && (
          <div className={cn(primaryNodes.length > 0 && 'border-t border-border-subtle')}>
            <div className="flex items-center justify-between px-3 pt-2 pb-1 text-[11px] font-semibold text-tertiary">
              <span>{t('fleet.reviewHarnessSection', { count: harnesses.items.length })}</span>
              {harnesses.groups.length > 1 && (
                <span className="font-normal">
                  {t('fleet.harnessesSectionMeta', {
                    count: harnesses.items.length,
                    hosts: harnesses.groups.length,
                  })}
                </span>
              )}
            </div>
            <ul className="flex flex-col">
              {harnesses.items.map((item) => (
                <FleetHarnessPopoverRow key={item.key} item={item} onClose={onClose} />
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 bg-subtle px-3 py-2.25 shadow-[inset_0_var(--hairline)_0_var(--border-subtle)]">
        <span className="truncate text-caption text-tertiary">{footerCaption}</span>
        {overallPhase === 'self_ready' ? (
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
        ) : (
          <Button
            size="xs"
            disabled={totalTriggerable === 0}
            onClick={() => void startFleetUpdateAllWithHarnesses()}
            className={CARD_BUTTON}
          >
            {t('fleet.updateAll', { count: totalTriggerable })}
          </Button>
        )}
      </div>
    </div>
  )
}

function FleetHarnessPopoverRow({
  item,
  onClose,
}: {
  item: FleetHarnessItem
  onClose: () => void
}) {
  const { t } = useTranslation('updates')
  const [askingNow, setAskingNow] = useState(false)
  const hostLabel = item.isSelf ? t('fleet.selfBadge') : item.hostName
  const target = { hostId: item.hostId, agentId: item.agentId }

  let note: string
  let noteClass = ''
  let right: ReactNode

  switch (item.phase) {
    case 'installing':
      note = item.output.at(-1) ?? t('review.updating')
      right = (
        <div className="flex items-center gap-1.5">
          <TurnDots phase="working" />
          <Button
            size="xs"
            variant="ghost"
            onClick={() => stopFleetHarnessUpdate(item.hostId, item.agentId)}
            className={CARD_BUTTON}
          >
            {t('harness.stop')}
          </Button>
        </div>
      )
      break
    case 'queued':
      note = `${hostLabel} · ${t('review.queued')}`
      right = <span className="text-caption text-tertiary">{t('review.queued')}</span>
      break
    case 'waiting':
      note = `${hostLabel} · ${t('review.waits', { count: Math.max(item.running, 1) })}`
      noteClass = 'text-warning'
      right = (
        <>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => forgetFleetHarnessUpdate(item.hostId, item.agentId)}
            className={CARD_BUTTON}
          >
            {t('harness.dontWait')}
          </Button>
          <Button
            size="xs"
            variant="secondary"
            onClick={() => setAskingNow(true)}
            className={CARD_BUTTON}
          >
            {t('harness.now')}
          </Button>
        </>
      )
      break
    case 'updated':
      note = `${hostLabel} · ${t('review.updatedNote')}`
      noteClass = 'text-success'
      right = (
        <span className="inline-flex items-center gap-1 text-caption text-success">
          <Glyph icon={Tick02Icon} size={12} />
          {t('review.updated')}
        </span>
      )
      break
    case 'failed':
      note = `${hostLabel} · ${item.failure?.error ?? t('fleet.failedGeneric')}`
      noteClass = 'text-danger'
      right = (
        <>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => closeFleetHarnessFailure(item.hostId, item.agentId)}
            className={CARD_BUTTON}
          >
            {t('close')}
          </Button>
          {item.failure && (
            <Button
              size="xs"
              variant="secondary"
              onClick={() =>
                retryFleetHarnessUpdate(item.hostId, item.agentId, item.failure!.retry)
              }
              className={CARD_BUTTON}
            >
              {t('harness.retry')}
            </Button>
          )}
        </>
      )
      break
    case 'skipped':
      note = `${hostLabel} · ${t('review.skipped')}`
      right = (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => unskipFleetHarnessUpdate(item.hostId, item.agentId)}
          className={CARD_BUTTON}
        >
          {t('review.undo')}
        </Button>
      )
      break
    case 'manual':
      note = t('fleet.manualUpdateNote', { host: hostLabel })
      right = (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            onClose()
            openHostSettingsItem(item.hostId, 'harnesses', item.harnessId)
          }}
          className={CARD_BUTTON}
        >
          {t('fleet.openHostHarnesses')}
        </Button>
      )
      break
    default: {
      const detail =
        item.running > 0
          ? t('review.waits', { count: item.running })
          : item.requiresConfirm
            ? t('fleet.confirmCommandNote')
            : t('review.background')
      note = `${hostLabel} · ${detail}`
      if (item.running > 0) noteClass = 'text-warning'
      right = (
        <>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => skipFleetHarnessUpdates([target])}
            className={cn(
              CARD_BUTTON,
              'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 no-hover:opacity-100',
            )}
          >
            {t('review.skip')}
          </Button>
          <Button
            size="xs"
            variant="secondary"
            onClick={() => void requestFleetHarnessUpdates([target])}
            className={CARD_BUTTON}
          >
            {t('harness.update')}
          </Button>
        </>
      )
      break
    }
  }

  return (
    <>
      <li className="group/row flex items-center gap-2.5 px-3 py-2 not-last:shadow-[inset_0_calc(var(--hairline)*-1)_0_var(--border-subtle)]">
        <span className={cn('flex shrink-0', item.skipped && 'opacity-45 grayscale')}>
          <UpdateMark agentId={item.agentId} size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <div
            className={cn(
              'truncate text-control leading-4',
              item.skipped ? 'text-tertiary' : 'text-primary',
            )}
          >
            {item.name}{' '}
            <span className="font-mono text-caption text-tertiary [font-variant-ligatures:none]">
              {item.versions}
            </span>
          </div>
          <div
            title={item.command ?? note}
            className={cn('mt-px truncate text-caption leading-3.5 text-tertiary', noteClass)}
          >
            {note}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">{right}</div>
      </li>
      {askingNow && (
        <UpdateNowDialog
          agentId={item.agentId}
          name={item.name}
          hostId={item.hostId}
          hostName={item.hostName}
          open={askingNow}
          onOpenChange={setAskingNow}
        />
      )}
    </>
  )
}

function FleetPopoverRow({ node, onClose }: { node: FleetNodeSnapshot; onClose: () => void }) {
  const { t } = useTranslation('updates')
  const versions =
    node.targetVersion && node.targetVersion !== node.currentVersion && node.phase !== 'updated'
      ? `${node.currentVersion} → ${node.targetVersion}`
      : node.currentVersion

  let note = node.isSelf ? t('fleet.lastRestartBadge') : ''
  let noteClass = ''
  let right: ReactNode = null

  switch (node.phase) {
    case 'available':
      note =
        node.busySessions > 0
          ? t('fleet.busySessions', { count: node.busySessions })
          : node.isSelf
            ? t('fleet.lastRestartBadge')
            : t('app.updateNote')
      if (node.busySessions > 0) noteClass = 'text-warning'
      right = (
        <Button
          size="xs"
          variant="secondary"
          onClick={() => void updateFleetNode(node.id, { joinBatch: false })}
          className={CARD_BUTTON}
        >
          {t('fleet.updateOne')}
        </Button>
      )
      break
    case 'downloading':
      note = t('app.downloadingRow', { percent: node.progress ?? 0 })
      right = <TurnDots phase="working" />
      break
    case 'ready_self_hold':
      note = t('fleet.readyHoldBadge')
      right = (
        <Button
          size="xs"
          variant="secondary"
          onClick={() => {
            onClose()
            restartLocalToFinish()
          }}
          className={CARD_BUTTON}
        >
          {t('app.restart')}
        </Button>
      )
      break
    case 'ready':
      note = t('app.readyRow')
      right = (
        <Button
          size="xs"
          variant="secondary"
          onClick={() => {
            if (node.isSelf) {
              onClose()
              restartLocalToFinish()
            } else if (node.id) {
              void restartFleetNodeNow(node.id)
            }
          }}
          className={CARD_BUTTON}
        >
          {t('app.restart')}
        </Button>
      )
      break
    case 'waiting_idle':
      note = t('fleet.waitingIdle', { count: Math.max(node.busySessions, 1) })
      noteClass = 'text-warning'
      right = <BackgroundDots />
      break
    case 'awaiting_host':
    case 'awaiting_confirmation':
      note =
        node.unsavedFiles > 0
          ? t('fleet.pausedUnsavedBadge')
          : node.backgroundTerminals > 0
            ? t('fleet.pausedBackgroundBadge', { count: node.backgroundTerminals })
            : node.phase === 'awaiting_confirmation'
              ? t('fleet.needsConfirmBadge')
              : t('fleet.needsAuthBadge')
      noteClass =
        node.unsavedFiles > 0 || node.backgroundTerminals > 0 ? 'text-danger' : 'text-(--attention)'
      right = (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            onClose()
            openSettings('hosts')
          }}
          className={CARD_BUTTON}
        >
          {t('fleet.aboutOpenHosts')}
        </Button>
      )
      break
    case 'restarting':
      note = t('fleet.restarting')
      right = <TurnDots phase="working" />
      break
    case 'failed':
      note =
        node.error === 'update_foreground'
          ? t('fleet.failedForeground')
          : node.error === FLEET_RESTART_INCOMPLETE_ERROR
            ? t('fleet.failedRestartIncomplete')
            : node.error || t('fleet.failedGeneric')
      noteClass = 'text-danger'
      right = (
        <Button
          size="xs"
          variant="secondary"
          onClick={() => void retryFleetNode(node.id)}
          className={CARD_BUTTON}
        >
          {t('harness.retry')}
        </Button>
      )
      break
    case 'updated':
      note = t('fleet.updatedTo', { version: node.currentVersion })
      noteClass = 'text-success'
      right = <Glyph icon={Tick02Icon} size={13} className="text-success" />
      break
  }

  return (
    <li className="flex items-center gap-2.5 px-3 py-2 not-last:shadow-[inset_0_calc(var(--hairline)*-1)_0_var(--border-subtle)]">
      <DeviceTile icon={<HostIcon platform={node.platform} />} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-control leading-4 text-primary">
          {node.name}{' '}
          <span className="font-mono text-caption text-tertiary [font-variant-ligatures:none]">
            {versions}
          </span>
        </div>
        <div className={cn('mt-px truncate text-caption leading-3.5 text-tertiary', noteClass)}>
          {note}
        </div>
      </div>
      <div className="flex shrink-0 items-center">{right}</div>
    </li>
  )
}
