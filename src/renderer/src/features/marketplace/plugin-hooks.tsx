// The hooks of Kettu plugins in the Marketplace: reading the installed ones, starting an install,
// and the names an item shows for where it came from.

import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useCallback, useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { inAppToastDurationMs } from '@shared/attention-toast'
import {
  createPluginRetryQueue,
  reconcileMarketplaceComputerPick,
  resolveMarketplaceComputer,
  type PluginInstallStay,
} from '@shared/marketplace-computers'
import type { MarketServer } from '@shared/marketplace'
import { createPluginInstallCoordinator } from '@shared/plugin-install-queue'
import type { InstalledKettuPlugin, PluginPlan, PluginSource } from '@shared/plugins'
import { pluginItem } from '@shared/plugins'
import type { ToastId } from '@renderer/components/affect/toaster'
import { dismissToast, eventToast, toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import {
  HostScopeContext,
  scopeOfHost,
  useHostScope,
  type HostScope,
} from '@renderer/stores/host-scope'
import { isHostOnline, otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { setBusy as markBusy } from '@renderer/stores/marketplace'
import { useSettingsStore } from '@renderer/stores/settings'
import { openMarketplace, useViewStore, type MarketplaceTab } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { windowHostIds } from '@renderer/stores/window-host'
import { registerPluginRetryHost } from './computer-failures'
import { useBusy } from './hooks'
import { useMarketplaceComputerStore } from './marketplace-computer'
import { itemKey } from './model'
import type { PluginInstall, PluginMeta } from './plugin-install'
import { discardPlan, inspectPlugin, pluginBusy, sourceKey } from './plugin-actions'
import { githubShort, pluginTitle, waitingSecrets } from './plugin-model'

const PluginConsent = lazySoon(() =>
  import('./plugin-install').then((module) => ({ default: module.PluginConsent })),
)

// Bound to the namespace only: each call reads the language shown at the time.
const tm = i18n.getFixedT(null, 'marketplace')

interface WaitingContext {
  meta: PluginMeta
  scope: HostScope
  /** Keeps the current page open instead of opening the plugin's page after installing. */
  stay?: PluginInstallStay
  onInstalled?: (plugin: InstalledKettuPlugin) => void
}

function isInMarketplace(): boolean {
  const view = useViewStore.getState()
  return !view.settings.open && view.main.kind === 'marketplace'
}

let waitingToastId: ToastId | null = null
let pendingUnmountDiscard: ReturnType<typeof setTimeout> | null = null

const pluginInstallCoordinator = createPluginInstallCoordinator<PluginPlan, WaitingContext>({
  isInMarketplace,
  discard: (context, token) => discardPlan(context.scope, token),
  onError: (error) => {
    toast(tm('plugin.toast.inspectFailed', { error: errorMessage(error) }), undefined, {
      tone: 'warning',
    })
  },
  onWaitingAway: (entries, reason) => {
    if (reason === 'updated' && waitingToastId === null) return
    const first = entries[0]
    if (!first) return
    const name = pluginTitle(first.plan.contents, currentLocale())
    const extra = entries.length - 1
    const title =
      extra > 0
        ? tm('plugin.toast.confirmReadyMore', { name, count: extra })
        : tm('plugin.toast.confirmReady', { name })
    const duration = inAppToastDurationMs(
      useSettingsStore.getState().settings.notifications.toastDuration,
    )
    const id = eventToast(
      { title },
      {
        label: tm('plugin.toast.review'),
        onClick: () => pluginInstallCoordinator.present(),
      },
      {
        ...(waitingToastId !== null && { id: waitingToastId }),
        duration,
        onClose: () => {
          if (waitingToastId === id) waitingToastId = null
        },
      },
    )
    waitingToastId = id
  },
  dismissWaitingToast: () => {
    if (waitingToastId === null) return
    const id = waitingToastId
    waitingToastId = null
    dismissToast(id)
  },
})

function startPluginInstall(
  defaultScope: HostScope,
  source: PluginSource,
  options: {
    scope?: HostScope
    meta?: PluginMeta
    stay?: PluginInstallStay
    onInstalled?: (plugin: InstalledKettuPlugin) => void
    onClose?: () => void
  } = {},
): Promise<boolean> {
  const targetScope = options.scope ?? defaultScope
  const key = sourceKey(source)
  const readKey = `${targetScope.hostId ?? ''}|${key}`
  const market = targetScope.useMarketplaceStore
  return pluginInstallCoordinator.start(
    readKey,
    targetScope.hostId,
    {
      meta: options.meta ?? {},
      scope: targetScope,
      stay: options.stay,
      onInstalled: options.onInstalled,
    },
    {
      beginBusy: () => markBusy(market, pluginBusy(key), true),
      endBusy: () => markBusy(market, pluginBusy(key), false),
      inspect: () => inspectPlugin(targetScope, source),
      onClose: options.onClose,
    },
  )
}

/** Releases staged plugin plans and invalidates in-flight inspections for a disconnected host. */
export function pluginInstallHostClosed(hostId: string | null): void {
  pluginInstallCoordinator.releaseHost(hostId)
}

/**
 * Starts the install of a source: the host reads the package, then the single app-level consent
 * host shows what it holds (or notifies the user when they have moved away from the Marketplace).
 */
export function usePluginInstall(): PluginInstall {
  const defaultScope = useHostScope()
  const start = useCallback<PluginInstall['start']>(
    (source, options) => startPluginInstall(defaultScope, source, options),
    [defaultScope],
  )
  return { start, dialogs: null }
}

/**
 * Hosts the single app-level plugin confirmation queue and cross-page retry handler so in-flight
 * inspections survive navigating away from the originating Marketplace card or page.
 */
export function usePluginRetryHost(): ReactNode {
  const snapshot = useSyncExternalStore(
    pluginInstallCoordinator.subscribe,
    pluginInstallCoordinator.getSnapshot,
  )

  useEffect(() => {
    if (pendingUnmountDiscard !== null) {
      clearTimeout(pendingUnmountDiscard)
      pendingUnmountDiscard = null
    }
    pluginInstallCoordinator.mount()

    const retryQueue = createPluginRetryQueue((target, { stay, onClose }) =>
      startPluginInstall(scopeOfHost(target.hostId), target.source, {
        scope: scopeOfHost(target.hostId),
        meta: target.meta,
        stay,
        onClose,
      }),
    )
    const unregisterRetry = registerPluginRetryHost((retry) => retryQueue.enqueue(retry))

    const onPageHide = () => {
      if (pendingUnmountDiscard !== null) {
        clearTimeout(pendingUnmountDiscard)
        pendingUnmountDiscard = null
      }
      retryQueue.dispose()
      pluginInstallCoordinator.unmount()
    }
    window.addEventListener('pagehide', onPageHide)

    const unsubView = useViewStore.subscribe((state, prev) => {
      if (state.hostFilter !== prev.hostFilter) {
        const others = otherHosts(useHostsStore.getState())
        const knownHostIds = others.map((host) => host.id)
        const workspaces = useSettingsStore.getState().settings.hostWorkspaces
        const pick = useMarketplaceComputerStore.getState().pick
        const prevVisible = windowHostIds(others, prev.hostFilter, workspaces)
        const prevChosen = resolveMarketplaceComputer({
          pick,
          sidebarHostFilter: prev.hostFilter,
          sidebarVisibleHostIds: prevVisible,
          knownHostIds,
        })
        const nextVisible = windowHostIds(others, state.hostFilter, workspaces)
        const nextChosen = resolveMarketplaceComputer({
          pick: reconcileMarketplaceComputerPick(pick, state.hostFilter),
          sidebarHostFilter: state.hostFilter,
          sidebarVisibleHostIds: nextVisible,
          knownHostIds,
        })
        const keep = new Set<string | null>(nextChosen !== prevChosen ? [nextChosen] : nextVisible)
        pluginInstallCoordinator.releaseHostsExcept(keep)
      }
      if (state.main !== prev.main || state.settings.open !== prev.settings.open) {
        pluginInstallCoordinator.onViewChange()
      }
    })

    let onlineRemoteIds = new Set(
      otherHosts(useHostsStore.getState())
        .filter((host) => isHostOnline(host.connection))
        .map((host) => host.id),
    )
    const unsubHosts = useHostsStore.subscribe((state) => {
      if (state.status === null) return
      const nextOnline = new Set(
        otherHosts(state)
          .filter((host) => isHostOnline(host.connection))
          .map((host) => host.id),
      )
      for (const hostId of onlineRemoteIds) {
        if (!nextOnline.has(hostId)) pluginInstallCoordinator.releaseHost(hostId)
      }
      onlineRemoteIds = nextOnline
    })

    const unsubWebHost = isWeb
      ? useWebHostStore.subscribe((state, prev) => {
          const prevId = prev.host?.id ?? null
          const nextId = state.host?.id ?? null
          const switched = prevId !== null && nextId !== prevId
          const dropped =
            prev.host?.connection.state === 'online' && state.host?.connection.state !== 'online'
          if (switched || dropped) pluginInstallCoordinator.releaseHost(null)
        })
      : null

    return () => {
      window.removeEventListener('pagehide', onPageHide)
      unsubView()
      unsubHosts()
      unsubWebHost?.()
      unregisterRetry()
      retryQueue.dispose()
      // Defer teardown by one tick so React StrictMode's synchronous cleanup/remount cycle cancels
      // it, while a real unmount releases every staged plan token that was not installed.
      pendingUnmountDiscard = setTimeout(() => {
        pendingUnmountDiscard = null
        pluginInstallCoordinator.unmount()
      }, 0)
    }
  }, [])

  const head = snapshot.presenting ? snapshot.queue.entries[0] : undefined
  if (!head) return null
  const total = snapshot.answered + snapshot.queue.entries.length
  const headKey = `${head.hostId ?? 'local'}:${head.plan.token}`
  return (
    <HostScopeContext.Provider value={head.context.scope}>
      <PartBoundary>
        <PluginConsent
          key={headKey}
          plan={head.plan}
          meta={head.context.meta}
          stay={head.context.stay}
          onInstalled={head.context.onInstalled}
          queued={total > 1 ? { index: snapshot.answered + 1, total } : undefined}
          onCancelRest={
            snapshot.queue.entries.length > 1
              ? () =>
                  snapshot.queue.entries
                    .slice(1)
                    .forEach((waiting) => pluginInstallCoordinator.close(waiting))
              : undefined
          }
          onSettled={() => pluginInstallCoordinator.markSettled(head)}
          onInFlightChange={(inFlight) => pluginInstallCoordinator.setInFlight(head, inFlight)}
          onClose={() => pluginInstallCoordinator.close(head)}
        />
      </PartBoundary>
    </HostScopeContext.Provider>
  )
}

/** Whether a source's package is being read, for the control that asked. */
export function useSourceReading(source: PluginSource): boolean {
  return useBusy(pluginBusy(sourceKey(source)))
}

/** How many files of a source's package have been downloaded so far; null when unreported. */
export function useSourceProgress(source: PluginSource): { done: number; total: number } | null {
  const { useMarketplaceStore } = useHostScope()
  const key = pluginBusy(sourceKey(source))
  return useMarketplaceStore((s) => s.pluginProgress[key] ?? null)
}

/** The plugins installed on this host; null until it has answered. */
export function useInstalledPlugins(): InstalledKettuPlugin[] | null {
  const { useMarketplaceStore } = useHostScope()
  return useMarketplaceStore((s) => s.plugins)
}

/** The plugin installed from a listing of the Kettu Marketplace, if there is one. */
export function usePluginOfListing(listingId: string | null): InstalledKettuPlugin | null {
  const plugins = useInstalledPlugins()
  if (!listingId) return null
  return (
    plugins?.find((plugin) => plugin.source.kind === 'kettu' && plugin.source.id === listingId) ??
    null
  )
}

/** Who a plugin comes from: its listing's publisher, a repository's owner, or its author. */
export function usePluginPublisher(): (plugin: InstalledKettuPlugin) => string {
  const { t } = useTranslation('marketplace')
  return (plugin) => {
    const { source } = plugin
    if (source.kind === 'kettu') {
      return /^@([^/]+)\//.exec(plugin.origin ?? '')?.[1] ?? t('community.source')
    }
    if (source.kind === 'github') {
      return URL.parse(source.url)?.pathname.split('/')[1] || githubShort(source.url)
    }
    const from = source.zip ? 'plugin.install.fromZip' : 'plugin.install.fromFolder'
    return plugin.contents.author ?? t(from)
  }
}

/** Opens a plugin's page, from the tab it was opened on. */
export function openPlugin(id: string, tab: MarketplaceTab): void {
  openMarketplace({ item: itemKey({ kind: 'plugin', id }), tab })
}

/** The plugin an item of the skills or servers Kettu keeps came with, by the item's kept id. */
export function usePluginOfItem(id: string): { plugin: InstalledKettuPlugin | null } | null {
  const plugins = useInstalledPlugins()
  const item = pluginItem(id)
  if (!item) return null
  return { plugin: plugins?.find((plugin) => plugin.id === item.pluginId) ?? null }
}

/** What a server waits for the user to fill in, in its plugin's settings; null when nothing. */
export function useWaitingSecrets(server: MarketServer): ReturnType<typeof waitingSecrets> {
  return waitingSecrets(server, useInstalledPlugins())
}

/** Whether an item came with a plugin that is off, which keeps the item off until it is on. */
export function usePluginItemOff(id: string): boolean {
  return usePluginOfItem(id)?.plugin?.enabled === false
}

/** A plugin's name as shown, by its id: its title when it is installed here, else `fallback`. */
export function usePluginName(pluginId: string, fallback: string): string {
  const plugins = useInstalledPlugins()
  const plugin = plugins?.find((item) => item.id === pluginId)
  return plugin ? pluginTitle(plugin.contents, currentLocale()) : fallback
}
