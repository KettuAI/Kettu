import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { needsAgentSignInPrompt } from '@shared/agent-availability'
import { isAgentAffectedByProxyOutage } from '@shared/proxy-health'
import { deriveBrowserExtensionUpdateOffer } from '@shared/browser-extension-updates'
import { deriveFleetCombinedView } from '@shared/fleet-harness-updates'
import { isBetaVotingOpen, isUpdateSkipped } from '@shared/updates'
import { harnessUpdates } from '@renderer/features/updates/agent-updates'
import { clockTime, subscribeClock } from '@renderer/lib/use-now'
import {
  getHostProviderState,
  hostProviderStateOf,
  useAgentProvidersStore,
} from '@renderer/stores/agent-providers'
import { usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useBrowserExtensionUpdatesStore } from '@renderer/stores/browser-extension-updates'
import {
  computeFleetHarnessSummary,
  computeFleetSummary,
  useFleetUpdatesStore,
} from '@renderer/stores/fleet-updates'
import { useHostsStore } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import {
  harnessRunningByHostKey,
  runningByHostKey,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useProxyHealthStore } from '@renderer/stores/proxy-health'
import { useSignInNotice } from '@renderer/stores/sign-in-notice'
import { useUpdatesStore } from '@renderer/stores/updates'

/** This computer's name, as devices see it: "Studio Mac". */
export function useThisComputerName(): string {
  const { t } = useTranslation('sidebar')
  const custom = useSettingsStore((s) => s.settings.remote.name)
  const remote = useRemoteStore((s) => s.status?.hostName)
  const self = useHostsStore((s) => s.status?.self.name)
  return custom || remote || self || t('hosts.thisComputer')
}

function hasPendingSignIn(): boolean {
  const { order, byId } = useAgentsStore.getState()
  const { dismissed } = useSignInNotice.getState()
  const localProviders = getHostProviderState(null)
  const proxyHealth = useProxyHealthStore.getState().status
  const { proxy, agentProxies } = useSettingsStore.getState().settings
  return order.some((id) => {
    const status = byId[id]
    return (
      status !== undefined &&
      needsAgentSignInPrompt(status, localProviders) &&
      !isAgentAffectedByProxyOutage(status.id, proxyHealth, { proxy, agentProxies }) &&
      !dismissed.includes(status.id)
    )
  })
}

function readSettingsAttention(): boolean {
  if (useProxyHealthStore.getState().status?.state === 'unreachable') return true
  if (hasPendingSignIn()) return true
  const updates = useUpdatesStore.getState()
  if (!updates.settingsDot) return false
  const status = updates.status
  const state = status?.state
  if (
    (state?.kind === 'ready' || state?.kind === 'available') &&
    status?.dismissed === state.version &&
    !isUpdateSkipped(status, state.version)
  ) {
    return true
  }
  const beta = updates.beta
  if (
    beta &&
    beta.cloudEnabled &&
    beta.signedIn &&
    beta.dismissedPrompt &&
    isBetaVotingOpen(beta.status) &&
    beta.status?.myVote === null &&
    beta.activeMinutes >= beta.status.minActiveMinutes
  ) {
    return true
  }
  const agents = useAgentsStore.getState()
  if (
    harnessUpdates(usableAgents(agents.order, agents.byId), agents.taskErrors).offers.some(
      (entry) => entry.skipped,
    )
  ) {
    return true
  }
  const extOffer = deriveBrowserExtensionUpdateOffer(
    useBrowserExtensionUpdatesStore.getState().status,
  )
  if (extOffer && extOffer.skipped) {
    return true
  }
  const fleet = useFleetUpdatesStore.getState()
  const hasRestarts = Object.keys(fleet.restartSessions).length > 0
  const summary = computeFleetSummary(hasRestarts ? clockTime() : 0)
  const harnesses = computeFleetHarnessSummary()
  const combined = deriveFleetCombinedView(summary, harnesses, {
    dismissedKey: fleet.dismissedVersion,
    dismissedTaskIds: fleet.dismissedTaskIds,
    batchActive: fleet.batchActive,
    pendingConfirmKeys: Object.keys(fleet.pendingConfirmHarnesses),
    browserExtension: extOffer ? { version: extOffer.version, dismissed: extOffer.skipped } : null,
  })
  return (
    combined.totalAttention > 0 ||
    combined.totalTriggerable > 0 ||
    harnesses.counts.manual > 0 ||
    harnesses.counts.skipped > 0
  )
}

function subscribeSettingsAttention(onStoreChange: () => void): () => void {
  let current = readSettingsAttention()
  let stopDotListeners: (() => void) | null = null
  let stopClock: (() => void) | null = null

  const syncClock = () => {
    const needClock =
      useUpdatesStore.getState().settingsDot &&
      Object.keys(useFleetUpdatesStore.getState().restartSessions).length > 0
    if (needClock && !stopClock) {
      stopClock = subscribeClock(check)
    } else if (!needClock && stopClock) {
      stopClock()
      stopClock = null
    }
  }

  const check = () => {
    syncClock()
    const next = readSettingsAttention()
    if (next !== current) {
      current = next
      onStoreChange()
    }
  }

  const syncDotListeners = () => {
    const dot = useUpdatesStore.getState().settingsDot
    if (dot && !stopDotListeners) {
      const unsubFleet = useFleetUpdatesStore.subscribe(check)
      const unsubExtUpdates = useBrowserExtensionUpdatesStore.subscribe(check)
      const unsubHosts = useHostsStore.subscribe((state, prev) => {
        if (
          state.status?.self !== prev.status?.self ||
          state.status?.hosts !== prev.status?.hosts ||
          state.sshUpdates !== prev.sshUpdates
        ) {
          check()
        }
      })
      const unsubSessions = useSessionsStore.subscribe((state, prev) => {
        if (
          runningByHostKey(state.byId) !== runningByHostKey(prev.byId) ||
          harnessRunningByHostKey(state.byId) !== harnessRunningByHostKey(prev.byId)
        ) {
          check()
        }
      })
      stopDotListeners = () => {
        unsubFleet()
        unsubExtUpdates()
        unsubHosts()
        unsubSessions()
      }
      syncClock()
    } else if (!dot && stopDotListeners) {
      stopDotListeners()
      stopDotListeners = null
      syncClock()
    }
  }

  syncDotListeners()
  const unsubAgents = useAgentsStore.subscribe(check)
  const unsubProviders = useAgentProvidersStore.subscribe((state, prev) => {
    if (hostProviderStateOf(state.byHost, null) !== hostProviderStateOf(prev.byHost, null)) {
      check()
    }
  })
  const unsubSignIn = useSignInNotice.subscribe(check)
  const unsubProxyHealth = useProxyHealthStore.subscribe((state, prev) => {
    if (state.status !== prev.status) check()
  })
  const unsubSettings = useSettingsStore.subscribe((state, prev) => {
    if (
      state.settings.proxy !== prev.settings.proxy ||
      state.settings.agentProxies !== prev.settings.agentProxies
    ) {
      check()
    }
  })
  const unsubUpdates = useUpdatesStore.subscribe((state, prev) => {
    if (state.settingsDot !== prev.settingsDot) syncDotListeners()
    if (!state.settingsDot && !prev.settingsDot) return
    // Download progress ticks cannot flip the Settings attention dot.
    if (
      state.settingsDot === prev.settingsDot &&
      state.beta === prev.beta &&
      state.status?.state.kind === 'downloading' &&
      prev.status?.state.kind === 'downloading' &&
      state.status?.dismissed === prev.status?.dismissed &&
      state.fleetHarnessWaiting === prev.fleetHarnessWaiting &&
      state.fleetHarnessQueued === prev.fleetHarnessQueued &&
      state.fleetHarnessInstalling === prev.fleetHarnessInstalling &&
      state.fleetHarnessBatch === prev.fleetHarnessBatch
    ) {
      return
    }
    check()
  })

  return () => {
    unsubAgents()
    unsubProviders()
    unsubSignIn()
    unsubProxyHealth()
    unsubSettings()
    unsubUpdates()
    stopDotListeners?.()
    stopDotListeners = null
    stopClock?.()
    stopClock = null
  }
}

/** Whether Settings needs you, which its button marks with a dot. */
export function useSettingsAttention(): boolean {
  return useSyncExternalStore(
    subscribeSettingsAttention,
    readSettingsAttention,
    readSettingsAttention,
  )
}
