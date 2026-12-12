// Multi-host client & harness update orchestration UI for Settings › Computers and Settings › About.
// Follows Kettu's neutral surface styling, light-blue primary controls, smooth grid-row folds,
// and 3x3 TurnDots / BackgroundDots activity indicators (never circular spinners).

import { useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  AlertCircleIcon,
  ArrowDown01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  Copy01Icon,
  InformationCircleIcon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { FleetHarnessHostGroup, FleetHarnessItem } from '@shared/fleet-harness-updates'
import {
  FLEET_RESTART_INCOMPLETE_ERROR,
  type FleetNodeSnapshot,
  type FleetUpdateStrategy,
} from '@shared/fleet-updates'
import { Icon } from '@renderer/components/affect/app-shell'
import { BrandIcon } from '@renderer/components/brand'
import { CommandLine } from '@renderer/components/command-line'
import { Button } from '@renderer/components/ui/button'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { Pill, SetButton } from '@renderer/features/settings/controls'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { platformName } from '@renderer/features/settings/host-text'
import { DeviceTile, HostIcon } from '@renderer/features/settings/remote-parts'
import { cn } from '@renderer/lib/utils'
import {
  cancelFleetBatch,
  checkAllFleetUpdates,
  confirmFleetNode,
  reconnectFleetNode,
  resetFleetCompleted,
  restartFleetNodeNow,
  restartLocalToFinish,
  retryAllFailedFleetNodes,
  retryFleetNode,
  setFleetStrategy,
  skipFleetNode,
  startFleetUpdateAllWithHarnesses,
  updateFleetHarnessesForHost,
  updateFleetNode,
  useFleetCombinedView,
  useFleetUpdatesStore,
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
import { UpdateMark, UpdateNowDialog } from './update-parts'

const STRATEGIES: readonly {
  value: FleetUpdateStrategy
  labelKey: 'fleet.strategyWhenIdle' | 'fleet.strategyNow' | 'fleet.strategyDownloadOnly'
}[] = [
  { value: 'whenIdle', labelKey: 'fleet.strategyWhenIdle' },
  { value: 'now', labelKey: 'fleet.strategyNow' },
  { value: 'downloadOnly', labelKey: 'fleet.strategyDownloadOnly' },
]

/** Heading button in Settings › Computers to check client and harness updates across online hosts. */
export function CheckAllUpdatesButton() {
  const { t } = useTranslation('updates')
  const checking = useFleetUpdatesStore((s) => s.checkingAll)
  return (
    <SetButton
      disabled={checking}
      icon={checking ? <BackgroundDots /> : <Icon icon={RefreshIcon} size={14} />}
      onClick={() => void checkAllFleetUpdates()}
    >
      {checking ? t('fleet.checkingAll') : t('fleet.checkAll')}
    </SetButton>
  )
}

/** Compact inline version/status pills rendered beside a host row in Settings › Computers. */
export function HostFleetUpdatePill({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('updates')
  const { summary, harnesses } = useFleetCombinedView()
  const node = summary.nodes.find((n) => n.id === hostId)
  const harnessGroup = harnesses.groups.find((g) => g.hostId === hostId) ?? null

  let clientPill: ReactNode = null
  if (node) {
    switch (node.phase) {
      case 'available':
        clientPill = node.targetVersion ? (
          <Pill className="font-mono">
            {t('fleet.rowBadgeAvailable', { version: node.targetVersion })}
          </Pill>
        ) : null
        break
      case 'downloading':
        clientPill = (
          <Pill className="font-mono">
            {t('fleet.rowBadgeDownloading', { percent: node.progress ?? 0 })}
          </Pill>
        )
        break
      case 'waiting_idle':
        clientPill = <Pill tone="warning">{t('fleet.rowBadgeWaiting')}</Pill>
        break
      case 'awaiting_host':
        clientPill = <Pill tone="attention">{t('fleet.rowBadgeAuth')}</Pill>
        break
      case 'awaiting_confirmation':
        clientPill = (
          <Pill
            tone={node.backgroundTerminals > 0 || node.unsavedFiles > 0 ? 'warning' : 'attention'}
          >
            {t('fleet.rowBadgeConfirm')}
          </Pill>
        )
        break
      case 'restarting':
        clientPill = <Pill>{t('fleet.rowBadgeRestarting')}</Pill>
        break
      case 'failed':
        clientPill = <Pill tone="warning">{t('fleet.rowBadgeFailed')}</Pill>
        break
      case 'updated':
        clientPill = <Pill tone="success">{t('fleet.rowBadgeUpdated')}</Pill>
        break
      default:
        clientPill = null
    }
  }

  let harnessPill: ReactNode = null
  if (harnessGroup) {
    if (harnessGroup.activeCount > 0) {
      harnessPill = <Pill>{t('fleet.rowBadgeHarnessesUpdating')}</Pill>
    } else if (harnessGroup.failedCount > 0) {
      harnessPill = <Pill tone="warning">{t('fleet.rowBadgeHarnessesFailed')}</Pill>
    } else if (harnessGroup.waitingCount > 0) {
      harnessPill = <Pill tone="warning">{t('fleet.rowBadgeWaiting')}</Pill>
    } else if (harnessGroup.triggerableCount > 0) {
      harnessPill = (
        <Pill tone="attention">
          {t('fleet.rowBadgeHarnesses', { count: harnessGroup.triggerableCount })}
        </Pill>
      )
    } else if (harnessGroup.manualCount > 0) {
      harnessPill = (
        <Pill>{t('fleet.rowBadgeHarnessesManual', { count: harnessGroup.manualCount })}</Pill>
      )
    }
  }

  if (!clientPill && !harnessPill) return null
  return (
    <>
      {clientPill}
      {harnessPill}
    </>
  )
}

/**
 * Multi-host update orchestration card shown at the top of Settings › Computers whenever
 * multiple computers exist and at least one client or harness update, active orchestration, or
 * check is present.
 */
export function FleetUpdateCard() {
  const { t } = useTranslation('updates')
  const { summary, harnesses, combined } = useFleetCombinedView()
  const currentVersion = useUpdatesStore((s) => s.status?.current ?? null)
  const strategy = useFleetUpdatesStore((s) => s.strategy)
  const pendingActions = useFleetUpdatesStore((s) => s.pendingActions)
  const [skippedOpen, setSkippedOpen] = useState(false)
  const [openLogs, setOpenLogs] = useState<Record<string, boolean>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const hasRemoteHosts = summary.nodes.some((n) => !n.isSelf)
  if (!hasRemoteHosts || !combined.shouldShowSettingsCard) return null

  const { primaryNodes, skippedNodes, highestTargetVersion, counts } = summary
  const { overallPhase, totalTriggerable, totalFailed, totalAttention, totalUpdated, totalScope } =
    combined
  const hasSelfInPrimary = primaryNodes.some((n) => n.isSelf)
  const hasClientTriggerable = counts.triggerable > 0
  const hasHarnessTriggerable = harnesses.counts.triggerable > 0
  const hasClients = primaryNodes.length > 0
  const hasHarnesses = harnesses.groups.length > 0
  const needsRing = overallPhase === 'attention'

  let title: ReactNode
  let subtitle: ReactNode
  let headerActions: ReactNode = null

  switch (overallPhase) {
    case 'checking':
      title = (
        <span className="inline-flex items-center gap-2">
          <BackgroundDots />
          {t('fleet.titleChecking')}
        </span>
      )
      subtitle = t('fleet.subRunning')
      break
    case 'available':
      if (hasClientTriggerable && hasHarnessTriggerable) {
        title = t('fleet.titleAvailableMixed', { count: totalTriggerable })
        subtitle = t('fleet.subAvailableMixed')
      } else if (hasClientTriggerable) {
        title = t('fleet.titleAvailable', {
          count: counts.triggerable,
          version: highestTargetVersion ?? '',
        })
        subtitle = hasSelfInPrimary
          ? t('fleet.subAvailableWithSelf')
          : t('fleet.subAvailableRemoteOnly')
      } else if (hasHarnessTriggerable) {
        title = t('fleet.titleAvailableHarnesses', { count: harnesses.counts.triggerable })
        subtitle = t('fleet.subAvailableHarnesses')
      } else {
        title = t('fleet.titleAvailableManualHarnesses', { count: harnesses.counts.manual })
        subtitle = t('fleet.subAvailableManualOnly')
      }
      headerActions = (
        <>
          {highestTargetVersion && hasClients && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                openReleaseNotes({
                  version: highestTargetVersion,
                  fromVersion:
                    currentVersion && currentVersion !== highestTargetVersion
                      ? currentVersion
                      : null,
                  context: 'about',
                  overDialog: true,
                })
              }
            >
              {t('whatsNew')}
            </Button>
          )}
          {totalTriggerable > 0 && (
            <Button size="xs" onClick={() => void startFleetUpdateAllWithHarnesses()}>
              {t('fleet.updateAll', { count: totalTriggerable })}
            </Button>
          )}
        </>
      )
      break
    case 'running':
      title = (
        <span className="inline-flex items-center gap-2">
          <TurnDots phase="working" />
          <span>
            {hasClients && hasHarnesses
              ? t('fleet.titleRunningMixed')
              : hasClients
                ? t('fleet.titleRunning')
                : t('fleet.titleRunningHarnesses')}
          </span>
          <span className="font-mono text-caption font-normal text-tertiary tabular">
            {totalUpdated}/{totalScope}
          </span>
        </span>
      )
      subtitle = t('fleet.subRunning')
      headerActions = (
        <Button size="xs" variant="outline" onClick={() => void cancelFleetBatch()}>
          {t('fleet.cancelRemaining')}
        </Button>
      )
      break
    case 'attention':
      title = (
        <span className="inline-flex items-center gap-2">
          <TurnDots phase="working" />
          <span className="text-(--attention)">
            {harnesses.counts.failed > 0
              ? t('fleet.titleAttentionMixed', { count: totalAttention })
              : t('fleet.titleAttention', { count: totalAttention })}
          </span>
        </span>
      )
      subtitle = t('fleet.subAttention')
      headerActions =
        totalFailed > 0 ? (
          <Button size="xs" variant="outline" onClick={() => void retryAllFailedFleetNodes()}>
            {t('fleet.retryFailed', { count: totalFailed })}
          </Button>
        ) : null
      break
    case 'self_ready':
      title = t('fleet.titleSelfReady')
      subtitle = t('fleet.subSelfReady')
      headerActions = (
        <Button size="xs" onClick={restartLocalToFinish}>
          {t('fleet.restartSelf')}
        </Button>
      )
      break
    case 'done':
      title = (
        <span className="inline-flex items-center gap-1.5">
          <Glyph icon={Tick02Icon} size={14} className="text-success" />
          <span>
            {hasClients && harnesses.counts.updated > 0
              ? t('fleet.titleDoneMixed', { count: totalUpdated })
              : hasClients
                ? t('fleet.titleDone', {
                    count: counts.updated,
                    version: highestTargetVersion ?? '',
                  })
                : t('fleet.titleDoneHarnesses', { count: harnesses.counts.updated })}
          </span>
        </span>
      )
      subtitle = hasClients ? t('fleet.subDone') : t('fleet.subDoneHarnesses')
      headerActions = (
        <Button size="xs" variant="ghost" onClick={resetFleetCompleted}>
          {t('fleet.dismiss')}
        </Button>
      )
      break
    default:
      title = t('fleet.titleAvailable', {
        count: counts.triggerable,
        version: highestTargetVersion ?? '',
      })
      subtitle = t('fleet.subAvailableRemoteOnly')
  }

  const showProgressBar =
    overallPhase === 'running' ||
    overallPhase === 'attention' ||
    overallPhase === 'self_ready' ||
    overallPhase === 'done'

  const copyCommand = (id: string, command: string): void => {
    void navigator.clipboard?.writeText(command).catch(() => {})
    setCopiedId(id)
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800)
  }

  return (
    <section
      aria-label={t('fleet.titleRunning')}
      className={cn(
        'mb-5 overflow-hidden rounded-xl border bg-surface',
        needsRing ? 'border-(--attention)' : 'border-border-default',
      )}
    >
      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-3.5">
        <BrandIcon size={32} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-ui font-semibold text-(--shell-ink)">{title}</div>
          <div className="mt-0.5 truncate text-caption text-secondary">{subtitle}</div>
        </div>
        {headerActions && <div className="flex shrink-0 items-center gap-2">{headerActions}</div>}
      </div>

      {/* Slim progress rail */}
      {showProgressBar && (
        <div className="relative h-0.5 w-full bg-border-subtle">
          <div
            className={cn(
              'h-full transition-[width] duration-(--duration-morph)',
              overallPhase === 'done'
                ? 'bg-success'
                : overallPhase === 'attention'
                  ? 'bg-(--attention-dot)'
                  : 'bg-(--control-on)',
            )}
            style={{ width: `${Math.max(4, combined.progressPercent)}%` }}
          />
        </div>
      )}

      {/* Strategy selector when client batch can still be started */}
      {overallPhase === 'available' && hasClients && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle px-4 py-2 text-caption text-secondary">
          <span className="inline-flex items-center gap-1.5">
            <Glyph icon={Clock01Icon} size={13} className="text-tertiary" />
            {t('fleet.strategyLabel')}
          </span>
          <div
            role="radiogroup"
            aria-label={t('fleet.strategyLabel')}
            className="inline-flex items-center gap-0.5 rounded-lg border border-border-subtle bg-subtle p-0.5"
          >
            {STRATEGIES.map((item) => {
              const active = strategy === item.value
              return (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setFleetStrategy(item.value)}
                  className={cn(
                    'cursor-pointer rounded-md border-0 px-2.5 py-1 text-caption font-medium transition-colors',
                    active
                      ? 'bg-raised text-(--shell-ink) shadow-(--elevation-raised)'
                      : 'bg-transparent text-secondary hover:text-primary',
                  )}
                >
                  {t(item.labelKey)}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Kettu Clients section */}
      {hasClients && (
        <>
          {hasHarnesses && (
            <div className="flex items-center justify-between border-t border-border-subtle bg-subtle px-4 py-1.5 text-[11px] font-semibold text-tertiary">
              <span>{t('fleet.reviewSection', { count: primaryNodes.length })}</span>
              {highestTargetVersion && (
                <span className="font-mono font-normal">{highestTargetVersion}</span>
              )}
            </div>
          )}
          <div className="divide-y divide-border-subtle border-t border-border-subtle">
            {primaryNodes.map((node) => {
              const key = node.id ?? '__self__'
              return (
                <FleetNodeRow
                  key={key}
                  node={node}
                  busy={Boolean(pendingActions[key])}
                  logOpen={Boolean(openLogs[key])}
                  onToggleLog={() => setOpenLogs((prev) => ({ ...prev, [key]: !prev[key] }))}
                />
              )
            })}
          </div>
        </>
      )}

      {/* Cross-host Harnesses section */}
      {hasHarnesses && (
        <div className="border-t border-border-subtle">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-subtle px-4 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-caption text-secondary">
              <span className="text-[11px] font-semibold text-tertiary">
                {t('fleet.reviewHarnessSection', { count: harnesses.items.length })}
              </span>
              {harnesses.versionSkewHarnesses.length > 0 && (
                <Pill tone="warning">
                  {t('fleet.versionSkewNote', { count: harnesses.versionSkewHarnesses.length })}
                </Pill>
              )}
              {harnesses.counts.manual > 0 && (
                <span className="text-caption text-tertiary">
                  {t('fleet.manualExcludedNote', { count: harnesses.counts.manual })}
                </span>
              )}
            </div>
            {hasClients && harnesses.counts.triggerable > 0 && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void updateFleetHarnessesForHost()}
              >
                {t('fleet.updateHarnessesOnly', { count: harnesses.counts.triggerable })}
              </Button>
            )}
          </div>

          <div className="divide-y divide-border-subtle border-t border-border-subtle">
            {harnesses.groups.map((group) => (
              <FleetHarnessHostSection
                key={group.hostId ?? '__self__'}
                group={group}
                openLogs={openLogs}
                onToggleLog={(key) => setOpenLogs((prev) => ({ ...prev, [key]: !prev[key] }))}
              />
            ))}
          </div>
        </div>
      )}

      {/* Smoothly folding skipped / non-updatable nodes */}
      {skippedNodes.length > 0 && (
        <div className="border-t border-border-subtle">
          <button
            type="button"
            aria-expanded={skippedOpen}
            onClick={() => setSkippedOpen((open) => !open)}
            className="flex w-full cursor-pointer items-center justify-between border-0 bg-transparent px-4 py-2 text-left text-caption text-tertiary transition-colors hover:bg-hover hover:text-primary"
          >
            <span>{t('fleet.skippedSummary', { count: skippedNodes.length })}</span>
            <Glyph
              icon={ArrowDown01Icon}
              size={14}
              className={cn(
                'transition-transform duration-(--duration-frame-rise)',
                skippedOpen && 'rotate-180',
              )}
            />
          </button>
          <div
            className={cn(
              'grid transition-[grid-template-rows] duration-(--duration-frame-rise) ease-out',
              skippedOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
            )}
          >
            <div className="overflow-hidden">
              <div className="divide-y divide-border-subtle border-t border-border-subtle">
                {skippedNodes.map((node) => {
                  const key = node.id ?? '__self__'
                  return (
                    <div
                      key={key}
                      className="flex items-center gap-2.5 px-4 py-2 text-caption text-tertiary"
                    >
                      <span className={cn(node.skipReason === 'offline' && 'opacity-45')}>
                        <DeviceTile icon={<HostIcon platform={node.platform} />} />
                      </span>
                      <div className="min-w-0 flex-1 truncate">
                        <span className="font-medium text-secondary">{node.name}</span>
                        <span className="mx-1.5">·</span>
                        <span>{platformName(node.platform)}</span>
                        {node.currentVersion && (
                          <>
                            <span className="mx-1.5">·</span>
                            <span className="font-mono">{node.currentVersion}</span>
                          </>
                        )}
                      </div>
                      {node.manualCommand && (
                        <button
                          type="button"
                          onClick={() => copyCommand(key, node.manualCommand!)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-(--bg-code-inline) px-2 py-0.5 font-mono text-[11px] text-(--code-inline)"
                        >
                          <Glyph icon={copiedId === key ? Tick02Icon : Copy01Icon} size={11} />
                          {copiedId === key ? t('fleet.copiedCommand') : node.manualCommand}
                        </button>
                      )}
                      <Pill tone={node.skipReason === 'uptodate' ? 'success' : 'neutral'}>
                        {skipReasonText(t, node.skipReason)}
                      </Pill>
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Safe self-restart handoff footer once all remote hosts settle */}
      {overallPhase === 'self_ready' && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle bg-(--control-on-tint) px-4 py-2.5 text-caption text-primary">
          <span>{t('fleet.selfFooter')}</span>
          <div className="flex shrink-0 items-center gap-2">
            <Button size="xs" variant="outline" onClick={resetFleetCompleted}>
              {t('fleet.restartSelfLater')}
            </Button>
            <Button size="xs" onClick={restartLocalToFinish}>
              {t('fleet.restartSelf')}
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}

function FleetHarnessHostSection({
  group,
  openLogs,
  onToggleLog,
}: {
  group: FleetHarnessHostGroup
  openLogs: Record<string, boolean>
  onToggleLog: (key: string) => void
}) {
  const { t } = useTranslation('updates')
  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-between gap-2 bg-subtle/50 px-4 py-2">
        <div className="flex min-w-0 items-center gap-2 text-caption text-secondary">
          <span className="flex shrink-0 text-tertiary">
            <HostIcon platform={group.platform} />
          </span>
          <span className="truncate font-medium text-(--shell-ink)">
            {group.isSelf ? group.hostName || t('fleet.selfBadge') : group.hostName}
          </span>
          {group.isSelf && <Pill>{t('fleet.selfBadge')}</Pill>}
          <span className="text-tertiary">
            {t('fleet.harnessHostSummary', { count: group.items.length })}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => openHostSettingsItem(group.hostId, 'harnesses', null)}
          >
            {t('fleet.openHostHarnesses')}
          </Button>
          {group.triggerableCount > 0 && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => void updateFleetHarnessesForHost(group.hostId)}
            >
              {t('fleet.updateHostHarnesses', { count: group.triggerableCount })}
            </Button>
          )}
        </div>
      </div>

      <div className="divide-y divide-border-subtle border-t border-border-subtle">
        {group.items.map((item) => {
          const logKey = `harness:${item.key}`
          return (
            <FleetHarnessSettingsRow
              key={item.key}
              item={item}
              logOpen={Boolean(openLogs[logKey])}
              onToggleLog={() => onToggleLog(logKey)}
            />
          )
        })}
      </div>
    </div>
  )
}

function FleetHarnessSettingsRow({
  item,
  logOpen,
  onToggleLog,
}: {
  item: FleetHarnessItem
  logOpen: boolean
  onToggleLog: () => void
}) {
  const { t } = useTranslation('updates')
  const [askingNow, setAskingNow] = useState(false)
  const target = { hostId: item.hostId, agentId: item.agentId }
  const hostLabel = item.isSelf ? t('fleet.selfBadge') : item.hostName

  let right: ReactNode = null
  let banner: ReactNode = null

  switch (item.phase) {
    case 'available':
      right = (
        <>
          {item.requiresConfirm && <Pill>{t('fleet.confirmCommandBadge')}</Pill>}
          {item.running > 0 && (
            <Pill tone="warning">{t('fleet.busySessions', { count: item.running })}</Pill>
          )}
          <Button size="xs" variant="ghost" onClick={() => skipFleetHarnessUpdates([target])}>
            {t('review.skip')}
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void requestFleetHarnessUpdates([target])}
          >
            {t('fleet.updateOne')}
          </Button>
        </>
      )
      break
    case 'manual':
      right = (
        <>
          <Pill>{t('fleet.manualUpdateBadge')}</Pill>
          <Button
            size="xs"
            variant="outline"
            onClick={() => openHostSettingsItem(item.hostId, 'harnesses', item.harnessId)}
          >
            {t('fleet.openHostHarnesses')}
          </Button>
        </>
      )
      break
    case 'waiting':
      right = (
        <>
          <span className="inline-flex items-center gap-1.5 text-caption font-medium text-warning">
            <BackgroundDots />
            {t('fleet.waitingIdle', { count: Math.max(item.running, 1) })}
          </span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => forgetFleetHarnessUpdate(item.hostId, item.agentId)}
          >
            {t('harness.dontWait')}
          </Button>
          <Button size="xs" variant="outline" onClick={() => setAskingNow(true)}>
            {t('harness.now')}
          </Button>
        </>
      )
      break
    case 'queued':
      right = (
        <>
          <span className="text-caption text-tertiary">{t('review.queued')}</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => forgetFleetHarnessUpdate(item.hostId, item.agentId)}
          >
            {t('fleet.skipNode')}
          </Button>
        </>
      )
      break
    case 'installing':
      right = (
        <>
          <span className="inline-flex items-center gap-1.5 text-caption text-secondary">
            <TurnDots phase="working" />
            {t('review.updating')}
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => stopFleetHarnessUpdate(item.hostId, item.agentId)}
          >
            {t('harness.stop')}
          </Button>
        </>
      )
      break
    case 'updated':
      right = (
        <span className="inline-flex items-center gap-1 text-caption font-medium text-success">
          <Glyph icon={Tick02Icon} size={13} />
          {t('review.updated')}
        </span>
      )
      break
    case 'skipped':
      right = (
        <>
          <Pill>{t('review.skipped')}</Pill>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => unskipFleetHarnessUpdate(item.hostId, item.agentId)}
          >
            {t('review.undo')}
          </Button>
        </>
      )
      break
    case 'failed': {
      const failure = item.failure
      const hasLog = Boolean(failure && (failure.output.length > 0 || failure.command))
      right = (
        <>
          <span className="text-caption font-medium text-danger">{t('fleet.failedGeneric')}</span>
          {hasLog && (
            <Button size="xs" variant="outline" onClick={onToggleLog}>
              {logOpen ? t('fleet.hideLog') : t('fleet.viewLog')}
            </Button>
          )}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => closeFleetHarnessFailure(item.hostId, item.agentId)}
          >
            {t('close')}
          </Button>
          {failure && (
            <Button
              size="xs"
              onClick={() => retryFleetHarnessUpdate(item.hostId, item.agentId, failure.retry)}
            >
              {t('harness.retry')}
            </Button>
          )}
        </>
      )
      if (failure) {
        banner = (
          <div className="flex flex-col gap-1.5 rounded-lg border border-(--danger-border) bg-(--danger-tint) px-3 py-2 text-caption text-primary">
            <div className="flex items-start gap-2">
              <Glyph icon={AlertCircleIcon} size={14} className="mt-0.5 shrink-0 text-danger" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-(--shell-ink)">{failure.error}</div>
                <div className="mt-0.5 text-secondary">{t('fleet.failedIsolated')}</div>
              </div>
            </div>
            {hasLog && (
              <div
                className={cn(
                  'grid transition-[grid-template-rows] duration-(--duration-frame-rise) ease-out',
                  logOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
                )}
              >
                <div className="flex flex-col gap-1.5 overflow-hidden">
                  {failure.command && <CommandLine command={failure.command} wrap />}
                  {failure.output.length > 0 && (
                    <pre className="max-h-40 overflow-auto rounded-md bg-code-block p-2 font-mono text-code leading-4 whitespace-pre-wrap text-secondary">
                      {failure.output.join('\n')}
                    </pre>
                  )}
                </div>
              </div>
            )}
          </div>
        )
      }
      break
    }
  }

  const subtitle =
    item.phase === 'installing' && item.output.length > 0
      ? item.output.at(-1)
      : item.phase === 'manual'
        ? t('fleet.manualUpdateNote', { host: hostLabel })
        : item.requiresConfirm && item.phase === 'available'
          ? t('fleet.confirmCommandNote')
          : null

  return (
    <>
      <div className="flex flex-col gap-2 px-4 py-2.5">
        <div className="flex items-center gap-3">
          <span className={cn('flex shrink-0', item.skipped && 'opacity-45 grayscale')}>
            <UpdateMark agentId={item.agentId} size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <div
              className={cn(
                'flex items-center gap-1.5 text-control font-medium',
                item.skipped ? 'text-tertiary' : 'text-(--shell-ink)',
              )}
            >
              <span className="truncate">{item.name}</span>
              <span className="font-mono text-caption font-normal text-tertiary [font-variant-ligatures:none]">
                {item.versions}
              </span>
            </div>
            {subtitle && (
              <div
                title={item.command ?? subtitle}
                className="mt-0.5 truncate text-caption text-tertiary"
              >
                {subtitle}
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">{right}</div>
        </div>
        {banner}
      </div>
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

function FleetNodeRow({
  node,
  busy,
  logOpen,
  onToggleLog,
}: {
  node: FleetNodeSnapshot
  busy: boolean
  logOpen: boolean
  onToggleLog: () => void
}) {
  const { t } = useTranslation('updates')
  const versionSpan =
    node.phase === 'updated'
      ? node.currentVersion
      : node.targetVersion && node.targetVersion !== node.currentVersion
        ? `${node.currentVersion} → ${node.targetVersion}`
        : node.currentVersion

  let right: ReactNode = null
  let banner: ReactNode = null

  switch (node.phase) {
    case 'available':
      right = (
        <>
          {node.isSelf && <Pill>{t('fleet.lastRestartBadge')}</Pill>}
          {node.busySessions > 0 && (
            <Pill tone="warning">{t('fleet.busySessions', { count: node.busySessions })}</Pill>
          )}
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void updateFleetNode(node.id, { joinBatch: false })}
          >
            {t('fleet.updateOne')}
          </Button>
        </>
      )
      break
    case 'downloading':
      right = (
        <span className="inline-flex items-center gap-2.5">
          <span className="h-1 w-20 overflow-hidden rounded-full bg-border-default">
            <span
              className="block h-full rounded-full bg-(--control-on) transition-[width] duration-(--duration-frame-rise)"
              style={{ width: `${node.progress ?? 0}%` }}
            />
          </span>
          <span className="w-8 text-right font-mono text-caption text-secondary tabular">
            {node.progress ?? 0}%
          </span>
          <TurnDots phase="working" />
        </span>
      )
      break
    case 'ready':
      right = (
        <>
          <Pill tone="success">{t('fleet.readyBadge')}</Pill>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() =>
              node.isSelf
                ? restartLocalToFinish()
                : node.id
                  ? void restartFleetNodeNow(node.id)
                  : undefined
            }
          >
            {t('fleet.restartNow')}
          </Button>
        </>
      )
      break
    case 'ready_self_hold':
      right = (
        <>
          <Pill>{t('fleet.readyHoldBadge')}</Pill>
          <Button size="xs" variant="outline" onClick={restartLocalToFinish}>
            {t('fleet.restartNow')}
          </Button>
        </>
      )
      break
    case 'waiting_idle': {
      const waitLabel =
        node.busySessions > 0 && node.busyTerminals > 0
          ? t('fleet.waitingIdleTerminals', {
              sessions: node.busySessions,
              terminals: node.busyTerminals,
            })
          : node.busySessions > 0
            ? t('fleet.waitingIdle', { count: node.busySessions })
            : node.busyTerminals > 0
              ? t('fleet.waitingIdleTerminalsOnly', { count: node.busyTerminals })
              : t('fleet.waitingIdleSoon')
      right = (
        <>
          <span className="inline-flex items-center gap-1.5 text-caption font-medium text-warning">
            <BackgroundDots />
            {waitLabel}
          </span>
          {node.id && (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void restartFleetNodeNow(node.id!)}
            >
              {t('fleet.restartNow')}
            </Button>
          )}
        </>
      )
      break
    }
    case 'awaiting_host': {
      const hostConfirm = node.hostConfirmation
      const authMessage =
        hostConfirm?.kind === 'windows_system' || hostConfirm?.platform === 'win32'
          ? t('fleet.hostAuthWindows', { name: node.name })
          : hostConfirm?.kind === 'macos_authorization' || hostConfirm?.platform === 'darwin'
            ? t('fleet.hostAuthMac', { name: node.name })
            : t('fleet.hostAuthGeneric', { name: node.name })
      right = (
        <span className="inline-flex items-center gap-1.5 text-caption font-medium text-(--attention)">
          <TurnDots phase="working" />
          {t('fleet.needsAuthBadge')}
        </span>
      )
      banner = (
        <div className="flex items-start gap-2 rounded-lg border border-(--attention) bg-surface px-3 py-2 text-caption text-primary">
          <Glyph icon={Alert02Icon} size={14} className="mt-0.5 shrink-0 text-(--attention)" />
          <span>{authMessage}</span>
        </div>
      )
      break
    }
    case 'awaiting_confirmation': {
      const conf = node.confirmation
      const hasUnsaved = node.unsavedFiles > 0
      const hasBackgroundTerminals = node.backgroundTerminals > 0
      const hasTerminals = node.busyTerminals > 0 || node.terminalDetails.length > 0
      const canAnswer = Boolean(node.id && conf && conf.initiator.kind === 'remote')
      const remainingTerminals = Math.max(0, node.busyTerminals - node.terminalDetails.length)
      const terminalSummaryList =
        node.terminalDetails.length > 0 ? (
          <ul className="ml-5.5 flex flex-col gap-1 rounded-md border border-border-subtle bg-surface/80 px-2.5 py-1.5 text-caption">
            {node.terminalDetails.map((detail, index) => {
              const project = detail.projectPath
                ? detail.projectPath.split(/[\\/]/).filter(Boolean).at(-1)
                : null
              return (
                <li
                  key={`${detail.pid ?? 'term'}-${index}-${detail.title}`}
                  className="flex items-center gap-2 text-primary"
                >
                  <Glyph
                    icon={ComputerTerminal01Icon}
                    size={12}
                    className="shrink-0 text-tertiary"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                    {detail.title}
                  </span>
                  {project && (
                    <span className="max-w-24 shrink-0 truncate text-[11px] text-tertiary">
                      {project}
                    </span>
                  )}
                  {detail.pid && (
                    <span className="shrink-0 font-mono text-[11px] text-tertiary tabular">
                      PID {detail.pid}
                    </span>
                  )}
                  <span
                    className={cn(
                      'shrink-0 text-[11px]',
                      detail.background ? 'font-medium text-danger' : 'text-tertiary',
                    )}
                  >
                    {detail.background ? t('fleet.backgroundTag') : t('fleet.terminalTag')}
                  </span>
                </li>
              )
            })}
            {remainingTerminals > 0 && (
              <li className="pl-5 text-[11px] text-tertiary">
                {t('fleet.moreTerminals', { count: remainingTerminals })}
              </li>
            )}
          </ul>
        ) : null

      const confirmTitle = hasBackgroundTerminals
        ? t('fleet.confirmBackgroundTitle', { name: node.name })
        : hasTerminals && node.busySessions === 0
          ? t('fleet.confirmTerminalTitle', { name: node.name })
          : t('fleet.confirmBusyTitle', { name: node.name })

      const confirmBody = !canAnswer
        ? t('fleet.otherInitiator', {
            initiator: conf?.initiator.deviceName || node.name,
            name: node.name,
          })
        : hasBackgroundTerminals
          ? node.systemdCgroupKill
            ? t('fleet.confirmBackgroundCgroupBody', { count: node.backgroundTerminals })
            : t('fleet.confirmBackgroundBody', {
                name: node.name,
                count: node.backgroundTerminals,
              })
          : hasTerminals
            ? t('fleet.confirmBusyWithTerminalsBody')
            : t('fleet.confirmBusyBody')

      right = (
        <Pill tone={hasUnsaved || hasBackgroundTerminals ? 'warning' : 'attention'}>
          {hasUnsaved
            ? t('fleet.pausedUnsavedBadge')
            : hasBackgroundTerminals
              ? t('fleet.pausedBackgroundBadge', { count: node.backgroundTerminals })
              : t('fleet.needsConfirmBadge')}
        </Pill>
      )
      banner = hasUnsaved ? (
        <div className="flex flex-col gap-2 rounded-lg border border-(--danger-border) bg-(--danger-tint) px-3 py-2 text-caption text-primary">
          <div className="flex items-start gap-2">
            <Glyph icon={AlertCircleIcon} size={14} className="mt-0.5 shrink-0 text-danger" />
            <div>
              <div className="font-medium text-(--shell-ink)">{t('fleet.unsavedTitle')}</div>
              <div className="mt-0.5 text-secondary">
                {t('fleet.unsavedBody', { name: node.name, count: node.unsavedFiles })}
              </div>
            </div>
          </div>
          {terminalSummaryList}
          {canAnswer && node.id && conf && (
            <div className="flex items-center gap-2 pl-5.5">
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void skipFleetNode(node.id!)}
              >
                {t('fleet.skipNode')}
              </Button>
              {conf.choices.includes('now') && (
                <Button
                  size="xs"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => void confirmFleetNode(node.id!, conf.requestId, 'now')}
                >
                  {t('fleet.restartWithoutSaving')}
                </Button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div
          className={cn(
            'flex flex-col gap-2 rounded-lg border px-3 py-2 text-caption text-primary',
            hasBackgroundTerminals
              ? 'border-(--danger-border) bg-(--danger-tint)'
              : 'border-border-default bg-(--warning-tint)',
          )}
        >
          <div className="flex items-start gap-2">
            <Glyph
              icon={hasBackgroundTerminals ? Alert02Icon : InformationCircleIcon}
              size={14}
              className={cn(
                'mt-0.5 shrink-0',
                hasBackgroundTerminals ? 'text-danger' : 'text-warning',
              )}
            />
            <div>
              <div className="font-medium text-(--shell-ink)">{confirmTitle}</div>
              <div className="mt-0.5 text-secondary">{confirmBody}</div>
            </div>
          </div>
          {terminalSummaryList}
          {canAnswer && node.id && conf && (
            <div className="flex items-center gap-2 pl-5.5">
              {conf.choices.includes('whenIdle') && (
                <Button
                  size="xs"
                  disabled={busy}
                  onClick={() => void confirmFleetNode(node.id!, conf.requestId, 'whenIdle')}
                >
                  {t('fleet.restartWhenIdle')}
                </Button>
              )}
              {conf.choices.includes('now') && (
                <Button
                  size="xs"
                  variant={hasBackgroundTerminals ? 'destructive' : 'outline'}
                  disabled={busy}
                  onClick={() => void confirmFleetNode(node.id!, conf.requestId, 'now')}
                >
                  {hasBackgroundTerminals ? t('fleet.stopAndRestartNow') : t('fleet.restartNow')}
                </Button>
              )}
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void skipFleetNode(node.id!)}
              >
                {t('fleet.skipNode')}
              </Button>
            </div>
          )}
        </div>
      )
      break
    }
    case 'restarting':
      right = (
        <span className="inline-flex items-center gap-1.5 text-caption text-secondary">
          <TurnDots phase="working" />
          {t('fleet.restarting')}
        </span>
      )
      if (node.restartTimedOut && node.id) {
        banner = (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border-default bg-(--warning-tint) px-3 py-2 text-caption text-primary">
            <div className="flex items-start gap-2">
              <Glyph icon={Clock01Icon} size={14} className="mt-0.5 shrink-0 text-warning" />
              <div>
                <div className="font-medium text-(--shell-ink)">
                  {t('fleet.restartTimeoutTitle')}
                </div>
                <div className="text-secondary">
                  {t('fleet.restartTimeoutBody', { name: node.name })}
                </div>
              </div>
            </div>
            <Button size="xs" variant="outline" onClick={() => void reconnectFleetNode(node.id!)}>
              {t('fleet.reconnectNow')}
            </Button>
          </div>
        )
      }
      break
    case 'failed':
      right = (
        <>
          <span className="text-caption font-medium text-danger">{t('fleet.failedGeneric')}</span>
          {node.logDetail && (
            <Button size="xs" variant="outline" onClick={onToggleLog}>
              {logOpen ? t('fleet.hideLog') : t('fleet.viewLog')}
            </Button>
          )}
          <Button size="xs" disabled={busy} onClick={() => void retryFleetNode(node.id)}>
            {t('harness.retry')}
          </Button>
        </>
      )
      banner = (
        <div className="flex flex-col gap-1.5 rounded-lg border border-(--danger-border) bg-(--danger-tint) px-3 py-2 text-caption text-primary">
          <div className="flex items-start gap-2">
            <Glyph icon={AlertCircleIcon} size={14} className="mt-0.5 shrink-0 text-danger" />
            <div className="min-w-0 flex-1">
              <div className="font-medium text-(--shell-ink)">
                {node.error === 'update_foreground'
                  ? t('fleet.failedForeground')
                  : node.error === FLEET_RESTART_INCOMPLETE_ERROR
                    ? t('fleet.failedRestartIncomplete')
                    : node.error || t('fleet.failedGeneric')}
              </div>
              <div className="mt-0.5 text-secondary">{t('fleet.failedIsolated')}</div>
            </div>
          </div>
          {node.logDetail && (
            <div
              className={cn(
                'grid transition-[grid-template-rows] duration-(--duration-frame-rise) ease-out',
                logOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
              )}
            >
              <div className="overflow-hidden">
                <pre className="mt-1.5 max-h-40 overflow-auto rounded-md bg-code-block p-2 font-mono text-code leading-4 whitespace-pre-wrap text-secondary">
                  {node.logDetail}
                </pre>
              </div>
            </div>
          )}
        </div>
      )
      break
    case 'updated':
      right = (
        <span className="inline-flex items-center gap-1 text-caption font-medium text-success">
          <Glyph icon={Tick02Icon} size={13} />
          {t('fleet.updatedTo', { version: node.currentVersion })}
        </span>
      )
      break
    case 'checking':
      right = <BackgroundDots />
      break
  }

  return (
    <div className="flex flex-col gap-2 px-4 py-2.5">
      <div className="flex items-center gap-3">
        <DeviceTile icon={<HostIcon platform={node.platform} />} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-control font-medium text-(--shell-ink)">
            <span className="truncate">{node.name}</span>
            {node.isSelf && <Pill>{t('fleet.selfBadge')}</Pill>}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-caption text-tertiary">
            <span>{platformName(node.platform)}</span>
            <span>·</span>
            <span className="font-mono">{versionSpan}</span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">{right}</div>
      </div>
      {banner}
    </div>
  )
}

/** Subtle linkage row under Settings › About when other online computers have client or harness updates. */
export function AboutCrossHostBanner() {
  const { t } = useTranslation('updates')
  const { summary, harnesses, combined } = useFleetCombinedView()
  const remoteClients = summary.primaryNodes.filter((n) => !n.isSelf && n.canTrigger).length
  const remoteHarnesses = harnesses.counts.remoteTriggerable
  if (remoteClients === 0 && remoteHarnesses === 0) return null

  const title =
    remoteClients > 0 && remoteHarnesses > 0
      ? t('fleet.aboutCrossHostMixed', { clients: remoteClients, harnesses: remoteHarnesses })
      : remoteClients > 0 && summary.highestTargetVersion
        ? t('fleet.aboutCrossHost', {
            count: remoteClients,
            version: summary.highestTargetVersion,
          })
        : t('fleet.aboutCrossHostHarnesses', { count: remoteHarnesses })

  return (
    <div className="k-line border-t border-border-subtle">
      <span className="ui-sg-label">
        <b className="k-row-title">{title}</b>
        <small>{t('fleet.aboutCrossHostNote')}</small>
      </span>
      <span className="ui-sg-control">
        <SetButton onClick={() => openSettings('hosts')}>{t('fleet.aboutOpenHosts')}</SetButton>
        <SetButton variant="primary" onClick={() => void startFleetUpdateAllWithHarnesses()}>
          {t('fleet.updateAll', { count: combined.totalTriggerable })}
        </SetButton>
      </span>
    </div>
  )
}

function skipReasonText(
  t: ReturnType<typeof useTranslation<'updates'>>['t'],
  reason: FleetNodeSnapshot['skipReason'],
): string {
  switch (reason) {
    case 'offline':
      return t('fleet.skippedOffline')
    case 'uptodate':
      return t('fleet.skippedUpToDate')
    case 'development':
      return t('fleet.skippedDevelopment')
    case 'package_manager':
      return t('fleet.skippedPackageManager')
    case 'link_only':
      return t('fleet.skippedLinkOnly')
    case 'old_daemon':
      return t('fleet.skippedOldDaemon')
    default:
      return t('fleet.skippedUpToDate')
  }
}
