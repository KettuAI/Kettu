// On-demand 36px system alert strip for Overview: stays completely unmounted (0px) when healthy,
// surfacing only actionable alerts (expired sign-in, offline host with waiting work, plan limit
// >= 85%, or downloaded Kettu update ready to install).

import { useMemo, useState } from 'react'
import { Alert02Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { isActivelyRunning } from '@shared/agent-host'
import { selectOverviewSignInAgents } from '@shared/home-inbox'
import { isLimitExhausted } from '@shared/plan-limits'
import { isActiveRun } from '@shared/routines'
import { userWaitingCount } from '@shared/session-groups'
import { isUpdateSkipped } from '@shared/updates'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { openComputerSettings } from '@renderer/features/settings/host-sections'
import { planResetShort } from '@renderer/features/sidebar/plan-usage'
import { errorMessage, routineHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { accountAgents, tightestAccountOf } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import {
  useAgentProvidersStore,
  withOfficialDisabledAgents,
} from '@renderer/stores/agent-providers'
import { agentsOn, listedAgents, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import { useConnectionStore } from '@renderer/stores/connection'
import { isAway, otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSignInNotice } from '@renderer/stores/sign-in-notice'
import { useTasksStore } from '@renderer/stores/tasks'
import { openUpdateDialog, useUpdatesStore } from '@renderer/stores/updates'
import { openAgentSettings, openSettings, openUsage, THIS_COMPUTER } from '@renderer/stores/view'
import { matchesOverviewHostFilter, useOverviewUiStore } from './use-overview'

const QUOTA_ALERT_PERCENT = 85

interface SystemAlertItem {
  id: string
  tone: 'warning' | 'danger'
  text: string
  actionLabel?: string
  onAction?: () => void
}

export function OverviewAlertStrip({ hostFilter }: { hostFilter: string | null }) {
  const { t } = useTranslation('overview')
  const now = useNow()
  const dismissedAlerts = useOverviewUiStore((s) => s.dismissedAlerts)
  const dismissAlert = useOverviewUiStore((s) => s.dismissAlert)
  const [reconnecting, setReconnecting] = useState(false)

  // 1. Local agent host connection health.
  const agentHostState = useConnectionStore((s) => s.agentHost)

  // 2. Agents needing sign-in across hosts matching `hostFilter` (respecting local sidebar dismissals).
  const remotes = useHostsStore(otherHosts)
  const hostIds = useMemo<(string | null)[]>(() => {
    if (hostFilter === THIS_COMPUTER) return [null]
    if (hostFilter !== null) return [hostFilter]
    return [null, ...remotes.map((h) => h.id)]
  }, [hostFilter, remotes])
  const hostAgentLists = useAgentsStore(useShallow((s) => hostIds.map((id) => agentsOn(s, id))))
  const dismissedSignIn = useSignInNotice((s) => s.dismissed)
  const signInAgents = useMemo(() => {
    const remoteById = new Map(remotes.map((h) => [h.id, h]))
    return selectOverviewSignInAgents({
      hostFilter,
      hosts: hostIds.map((hostId, idx) => ({
        hostId,
        online: hostId === null || !isAway(remoteById.get(hostId)?.connection ?? null),
        agents: hostAgentLists[idx] ? listedAgents(hostAgentLists[idx]!) : [],
      })),
      dismissedLocalAgentIds: dismissedSignIn,
    })
  }, [hostFilter, remotes, hostIds, hostAgentLists, dismissedSignIn])

  // 3. Offline remote computers that have tasks, routines, or waiting sessions depending on them.
  const sessionsById = useSessionsStore((s) => s.byId)
  const tasksById = useTasksStore((s) => s.summaries)
  const routinesById = useRoutinesStore((s) => s.byId)

  const offlineHostsWithWork = useMemo(() => {
    const awayRemotes = remotes.filter(
      (h) =>
        isAway(h.connection) &&
        !(
          h.connection.state === 'offline' &&
          (h.connection.disconnected || h.connection.wslPaused || h.connection.sshPaused)
        ) &&
        matchesOverviewHostFilter(h.id, hostFilter),
    )
    if (awayRemotes.length === 0) return []
    const busyHostIds = new Set<string>()
    for (const session of Object.values(sessionsById)) {
      if (session.archivedAt !== null) continue
      const hid = hostOfPath(session.projectPath)
      if (!hid) continue
      if (
        userWaitingCount(session) > 0 ||
        isActivelyRunning(session) ||
        session.status === 'starting' ||
        session.interrupted
      ) {
        busyHostIds.add(hid)
      }
    }
    for (const task of Object.values(tasksById)) {
      if (task.archivedAt !== null || task.status !== 'running') continue
      const hid = hostOfPath(task.projectPath)
      if (hid) busyHostIds.add(hid)
    }
    for (const routine of Object.values(routinesById)) {
      const hid =
        (routine.projectPath ? hostOfPath(routine.projectPath) : null) ?? routineHost(routine.id)
      if (!hid) continue
      if (routine.enabled || (routine.activeRun && isActiveRun(routine.activeRun.status))) {
        busyHostIds.add(hid)
      }
    }
    return awayRemotes.filter((h) => busyHostIds.has(h.id))
  }, [remotes, hostFilter, sessionsById, tasksById, routinesById])

  // 4. Plan limit window >= 85% across visible hosts.
  const readings = usePlanReadings()
  const providersByHost = useAgentProvidersStore((s) => s.byHost)

  const highQuota = useMemo(() => {
    const accounts = accountAgents(
      hostIds.map((hostId, idx) => ({
        hostId,
        agents: withOfficialDisabledAgents(
          listedAgents(hostAgentLists[idx]!),
          providersByHost,
          hostId,
        ),
      })),
      readings,
    )
    const tightest = tightestAccountOf(
      accounts,
      now,
      hostFilter === THIS_COMPUTER ? null : hostFilter,
    )
    if (!tightest || tightest.limit.extraUsage) return null
    const pct = Math.round(tightest.limit.usedPercent ?? 0)
    const reached = isLimitExhausted(tightest.limit, now)
    if (!reached && pct < QUOTA_ALERT_PERCENT) return null
    return {
      key: `${tightest.account.key}:${tightest.limit.window}:${pct >= 100 ? 'max' : Math.floor(pct / 5)}`,
      name: tightest.account.name,
      percent: pct,
      reached,
      resetsAt: tightest.limit.resetsAt ?? null,
    }
  }, [hostIds, hostAgentLists, providersByHost, readings, now, hostFilter])

  // 5. Downloaded Kettu update ready to install.
  const readyUpdateVersion = useUpdatesStore((s) =>
    s.status?.state.kind === 'ready' && !isUpdateSkipped(s.status, s.status.state.version)
      ? s.status.state.version
      : null,
  )

  const alerts = useMemo<SystemAlertItem[]>(() => {
    const list: SystemAlertItem[] = []

    if (agentHostState !== 'connected') {
      list.push({
        id: 'agent-host-disconnected',
        tone: 'danger',
        text: t('workbench.alerts.agentHostDisconnected'),
      })
    }

    if (signInAgents.length > 0) {
      const ids = signInAgents.map((a) => `${a.hostId ?? 'local'}:${a.agent.id}`).join(',')
      list.push({
        id: `sign-in:${ids}`,
        tone: 'warning',
        text:
          signInAgents.length === 1
            ? t('workbench.alerts.signInOne', { name: signInAgents[0]!.agent.name })
            : t('workbench.alerts.signInMany', { count: signInAgents.length }),
        actionLabel: t('workbench.alerts.signInAction'),
        onAction: () => {
          const uniqueHosts = new Set(signInAgents.map((a) => a.hostId))
          if (uniqueHosts.size === 1) {
            const onlyHost = signInAgents[0]!.hostId
            if (onlyHost === null) {
              if (signInAgents.length === 1) openAgentSettings(signInAgents[0]!.agent.id)
              else openSettings('agents')
            } else {
              openComputerSettings(onlyHost)
            }
          } else if (uniqueHosts.has(null)) {
            openSettings('agents')
          } else {
            openSettings('hosts')
          }
        },
      })
    }

    if (offlineHostsWithWork.length > 0) {
      const ids = offlineHostsWithWork.map((h) => h.id).join(',')
      list.push({
        id: `host-offline:${ids}`,
        tone: 'warning',
        text:
          offlineHostsWithWork.length === 1
            ? t('workbench.alerts.hostOfflineOne', { name: offlineHostsWithWork[0]!.name })
            : t('workbench.alerts.hostOfflineMany', { count: offlineHostsWithWork.length }),
        ...(!isWeb
          ? {
              actionLabel: t('workbench.alerts.hostReconnect'),
              onAction: () => {
                if (reconnecting) return
                setReconnecting(true)
                void Promise.allSettled(
                  offlineHostsWithWork.map((h) => window.kettu.hosts.reconnect(h.id)),
                )
                  .catch((err: unknown) => toast(errorMessage(err)))
                  .finally(() => setReconnecting(false))
              },
            }
          : {}),
      })
    }

    if (highQuota) {
      const resetText = highQuota.resetsAt ? planResetShort(highQuota.resetsAt, now) : null
      list.push({
        id: `quota:${highQuota.key}`,
        tone: highQuota.reached || highQuota.percent >= 95 ? 'danger' : 'warning',
        text: highQuota.reached
          ? t('workbench.alerts.quotaReached', { name: highQuota.name })
          : resetText
            ? t('workbench.alerts.quotaHighReset', {
                name: highQuota.name,
                percent: highQuota.percent,
                reset: resetText,
              })
            : t('workbench.alerts.quotaHigh', {
                name: highQuota.name,
                percent: highQuota.percent,
              }),
        actionLabel: t('workbench.alerts.quotaAction'),
        onAction: openUsage,
      })
    }

    if (readyUpdateVersion && !isWeb) {
      list.push({
        id: `update:${readyUpdateVersion}`,
        tone: 'warning',
        text: t('workbench.alerts.updateReady', { version: readyUpdateVersion }),
        actionLabel: t('workbench.alerts.updateAction'),
        onAction: () => openUpdateDialog(true),
      })
    }

    return list.filter((item) => !dismissedAlerts.includes(item.id))
  }, [
    agentHostState,
    signInAgents,
    offlineHostsWithWork,
    highQuota,
    readyUpdateVersion,
    dismissedAlerts,
    reconnecting,
    now,
    t,
  ])

  if (alerts.length === 0) return null

  const primary = alerts[0]!
  const secondary = alerts[1] ?? null

  return (
    <div className="k-ov-alert" data-tone={primary.tone} role="status" aria-live="polite">
      <div className="k-ov-alert__left">
        <span className="k-ov-alert__icon" aria-hidden="true">
          <Icon icon={Alert02Icon} size={15} />
        </span>
        <span className="k-ov-alert__text">
          <strong>{primary.text}</strong>
          {secondary && (
            <>
              <span aria-hidden="true">{t('separator')}</span>
              <span>{secondary.text}</span>
            </>
          )}
        </span>
      </div>
      <div className="k-ov-alert__actions">
        {primary.actionLabel && primary.onAction && (
          <Button variant="outline" size="xs" disabled={reconnecting} onClick={primary.onAction}>
            {primary.actionLabel}
          </Button>
        )}
        {secondary?.actionLabel && secondary.onAction && (
          <Button variant="outline" size="xs" disabled={reconnecting} onClick={secondary.onAction}>
            {secondary.actionLabel}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('workbench.alerts.dismiss')}
          title={t('workbench.alerts.dismiss')}
          onClick={() => {
            dismissAlert(primary.id)
            if (secondary) dismissAlert(secondary.id)
          }}
        >
          <Icon icon={Cancel01Icon} size={13} />
        </Button>
      </div>
    </div>
  )
}
