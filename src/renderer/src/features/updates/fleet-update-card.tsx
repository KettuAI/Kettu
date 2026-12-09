// Multi-host client update orchestration UI for Settings › Computers and Settings › About.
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
import {
  FLEET_RESTART_INCOMPLETE_ERROR,
  type FleetNodeSnapshot,
  type FleetUpdateStrategy,
} from '@shared/fleet-updates'
import { Icon } from '@renderer/components/affect/app-shell'
import { BrandIcon } from '@renderer/components/brand'
import { Button } from '@renderer/components/ui/button'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { Pill, SetButton } from '@renderer/features/settings/controls'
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
  startFleetUpdateAll,
  updateFleetNode,
  useFleetSummary,
  useFleetUpdatesStore,
} from '@renderer/stores/fleet-updates'
import { openReleaseNotes, useUpdatesStore } from '@renderer/stores/updates'
import { openSettings } from '@renderer/stores/view'

const STRATEGIES: readonly {
  value: FleetUpdateStrategy
  labelKey: 'fleet.strategyWhenIdle' | 'fleet.strategyNow' | 'fleet.strategyDownloadOnly'
}[] = [
  { value: 'whenIdle', labelKey: 'fleet.strategyWhenIdle' },
  { value: 'now', labelKey: 'fleet.strategyNow' },
  { value: 'downloadOnly', labelKey: 'fleet.strategyDownloadOnly' },
]

/** Heading button in Settings › Computers to check updates across this computer and all online hosts. */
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

/** Compact inline version/status pill rendered beside a host row in Settings › Computers. */
export function HostFleetUpdatePill({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('updates')
  const summary = useFleetSummary()
  const node = summary.nodes.find((n) => n.id === hostId)
  if (!node) return null

  switch (node.phase) {
    case 'available':
      return node.targetVersion ? (
        <Pill className="font-mono">
          {t('fleet.rowBadgeAvailable', { version: node.targetVersion })}
        </Pill>
      ) : null
    case 'downloading':
      return (
        <Pill className="font-mono">
          {t('fleet.rowBadgeDownloading', { percent: node.progress ?? 0 })}
        </Pill>
      )
    case 'waiting_idle':
      return <Pill tone="warning">{t('fleet.rowBadgeWaiting')}</Pill>
    case 'awaiting_host':
      return <Pill tone="attention">{t('fleet.rowBadgeAuth')}</Pill>
    case 'awaiting_confirmation':
      return (
        <Pill
          tone={node.backgroundTerminals > 0 || node.unsavedFiles > 0 ? 'warning' : 'attention'}
        >
          {t('fleet.rowBadgeConfirm')}
        </Pill>
      )
    case 'restarting':
      return <Pill>{t('fleet.rowBadgeRestarting')}</Pill>
    case 'failed':
      return <Pill tone="warning">{t('fleet.rowBadgeFailed')}</Pill>
    case 'updated':
      return <Pill tone="success">{t('fleet.rowBadgeUpdated')}</Pill>
    default:
      return null
  }
}

/**
 * Multi-host update orchestration card shown at the top of Settings › Computers whenever
 * multiple computers exist and at least one update, active orchestration, or check is present.
 */
export function FleetUpdateCard() {
  const { t } = useTranslation('updates')
  const summary = useFleetSummary()
  const currentVersion = useUpdatesStore((s) => s.status?.current ?? null)
  const strategy = useFleetUpdatesStore((s) => s.strategy)
  const pendingActions = useFleetUpdatesStore((s) => s.pendingActions)
  const [skippedOpen, setSkippedOpen] = useState(false)
  const [openLogs, setOpenLogs] = useState<Record<string, boolean>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const hasRemoteHosts = summary.nodes.some((n) => !n.isSelf)
  const hasActionable =
    summary.overallPhase !== 'idle' || summary.primaryNodes.length > 0 || summary.counts.manual > 0

  if (!hasRemoteHosts || !hasActionable) return null

  const { overallPhase, primaryNodes, skippedNodes, highestTargetVersion, counts } = summary
  const hasSelfInPrimary = primaryNodes.some((n) => n.isSelf)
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
      title = t('fleet.titleAvailable', {
        count: counts.triggerable,
        version: highestTargetVersion ?? '',
      })
      subtitle = hasSelfInPrimary
        ? t('fleet.subAvailableWithSelf')
        : t('fleet.subAvailableRemoteOnly')
      headerActions = (
        <>
          {highestTargetVersion && (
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
          <Button
            size="xs"
            disabled={counts.triggerable === 0}
            onClick={() => void startFleetUpdateAll()}
          >
            {t('fleet.updateAll', { count: counts.triggerable })}
          </Button>
        </>
      )
      break
    case 'running':
      title = (
        <span className="inline-flex items-center gap-2">
          <TurnDots phase="working" />
          <span>{t('fleet.titleRunning')}</span>
          <span className="font-mono text-caption font-normal text-tertiary tabular">
            {counts.updated}/{primaryNodes.length}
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
            {t('fleet.titleAttention', { count: counts.needsAttention + counts.failed })}
          </span>
        </span>
      )
      subtitle = t('fleet.subAttention')
      headerActions =
        counts.failed > 0 ? (
          <Button size="xs" variant="outline" onClick={() => void retryAllFailedFleetNodes()}>
            {t('fleet.retryFailed', { count: counts.failed })}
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
            {t('fleet.titleDone', {
              count: counts.updated,
              version: highestTargetVersion ?? '',
            })}
          </span>
        </span>
      )
      subtitle = t('fleet.subDone')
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
              'h-full transition-[width] duration-300',
              overallPhase === 'done'
                ? 'bg-success'
                : overallPhase === 'attention'
                  ? 'bg-(--attention-dot)'
                  : 'bg-(--control-on)',
            )}
            style={{ width: `${Math.max(4, summary.progressPercent)}%` }}
          />
        </div>
      )}

      {/* Strategy selector when batch can still be started */}
      {overallPhase === 'available' && primaryNodes.length > 0 && (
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

      {/* Primary node rows */}
      {primaryNodes.length > 0 && (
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
              className={cn('transition-transform duration-200', skippedOpen && 'rotate-180')}
            />
          </button>
          <div
            className={cn(
              'grid transition-[grid-template-rows] duration-200 ease-out',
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
              className="block h-full rounded-full bg-(--control-on) transition-[width] duration-200"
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
                'grid transition-[grid-template-rows] duration-200 ease-out',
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

/** Subtle linkage row under Settings › About when other online computers also have updates. */
export function AboutCrossHostBanner() {
  const { t } = useTranslation('updates')
  const summary = useFleetSummary()
  const remoteUpdatable = summary.primaryNodes.filter((n) => !n.isSelf && n.canTrigger)
  if (remoteUpdatable.length === 0 || !summary.highestTargetVersion) return null

  return (
    <div className="k-line border-t border-border-subtle">
      <span className="ui-sg-label">
        <b className="k-row-title">
          {t('fleet.aboutCrossHost', {
            count: remoteUpdatable.length,
            version: summary.highestTargetVersion,
          })}
        </b>
        <small>{t('fleet.aboutCrossHostNote')}</small>
      </span>
      <span className="ui-sg-control">
        <SetButton onClick={() => openSettings('hosts')}>{t('fleet.aboutOpenHosts')}</SetButton>
        <SetButton variant="primary" onClick={() => void startFleetUpdateAll()}>
          {t('fleet.updateAll', { count: summary.counts.triggerable })}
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
