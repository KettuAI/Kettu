// The hooks of Kettu plugins in the Marketplace: reading the installed ones, starting an install,
// and the names an item shows for where it came from.

import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  createPluginRetryQueue,
  executePluginInspect,
  type PluginInstallStay,
} from '@shared/marketplace-computers'
import type { MarketServer } from '@shared/marketplace'
import type { InstalledKettuPlugin, PluginPlan, PluginSource } from '@shared/plugins'
import { pluginItem } from '@shared/plugins'
import { emptyGetQueue, enqueueGets, settleGet, type GetQueue } from '@shared/marketplace-get'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import {
  HostScopeContext,
  scopeOfHost,
  useHostScope,
  type HostScope,
} from '@renderer/stores/host-scope'
import { setBusy as markBusy } from '@renderer/stores/marketplace'
import { openMarketplace, type MarketplaceTab } from '@renderer/stores/view'
import { registerPluginRetryHost } from './computer-failures'
import { useBusy } from './hooks'
import { itemKey } from './model'
import type { PluginInstall, PluginMeta } from './plugin-install'
import { discardPlan, inspectPlugin, pluginBusy, sourceKey } from './plugin-actions'
import { githubShort, pluginTitle, waitingSecrets } from './plugin-model'

const PluginConsent = lazySoon(() =>
  import('./plugin-install').then((module) => ({ default: module.PluginConsent })),
)

// Bound to the namespace only: each call reads the language shown at the time.
const tm = i18n.getFixedT(null, 'marketplace')

interface Waiting {
  plan: PluginPlan
  meta: PluginMeta
  scope: HostScope
  /** Keeps the current page open instead of opening the plugin's page after installing. */
  stay?: PluginInstallStay
  onInstalled?: (plugin: InstalledKettuPlugin) => void
  onClose?: () => void
}

interface ActivePlanState {
  token: string
  scope: HostScope
  /** True once `token` has been consumed by install or explicitly discarded. */
  settled: boolean
  /** True while an install attempt on this sheet is awaiting host RPCs. */
  inFlight: boolean
}

/**
 * Starts the install of a source: the host reads the package, then the consent card shows what it
 * holds. `dialogs` is the card, which the caller draws once. `start` answers whether the card
 * is showing, and says why on a toast when it is not.
 */
export function usePluginInstall(): PluginInstall {
  const defaultScope = useHostScope()
  // Every package read while a card is open waits behind it, so adding several at once asks for
  // each in turn and none is dropped.
  const [queue, setQueue] = useState<GetQueue<Waiting>>(emptyGetQueue)
  // How many cards of the batch on screen were answered, for "Item 2 of 3".
  const [answered, setAnswered] = useState(0)
  const queueRef = useRef(queue)
  const updateQueue = (next: GetQueue<Waiting>) => {
    queueRef.current = next
    setQueue(next)
  }
  const activePlans = useRef(new Map<string, ActivePlanState>())
  const mountedRef = useRef(true)
  const pendingUnmountDiscard = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The sources being read, since a second tap must not start a second read.
  const reading = useRef(new Set<string>())

  useEffect(() => {
    mountedRef.current = true
    if (pendingUnmountDiscard.current !== null) {
      clearTimeout(pendingUnmountDiscard.current)
      pendingUnmountDiscard.current = null
    }
    const plans = activePlans.current
    return () => {
      mountedRef.current = false
      // Defer discard by one tick so React StrictMode's synchronous cleanup/remount cycle cancels
      // it, while a real unmount releases every staged plan token that was not installed.
      pendingUnmountDiscard.current = setTimeout(() => {
        pendingUnmountDiscard.current = null
        if (mountedRef.current) return
        for (const active of plans.values()) {
          if (active.settled || active.inFlight) continue
          active.settled = true
          discardPlan(active.scope, active.token)
        }
        plans.clear()
      }, 0)
    }
  }, [])

  const planKey = (waiting: Waiting) => `${waiting.scope.hostId ?? 'local'}:${waiting.plan.token}`

  const close = (waiting: Waiting) => {
    const key = planKey(waiting)
    const active = activePlans.current.get(key)
    if (active && !active.settled && !active.inFlight) {
      active.settled = true
      discardPlan(active.scope, active.token)
    }
    activePlans.current.delete(key)
    const next = settleGet(queueRef.current, waiting)
    if (next === queueRef.current) return
    updateQueue(next)
    setAnswered((count) => (next.entries.length === 0 ? 0 : count + 1))
    waiting.onClose?.()
  }

  const start = async (
    source: PluginSource,
    options: {
      scope?: HostScope
      meta?: PluginMeta
      stay?: PluginInstallStay
      onInstalled?: (plugin: InstalledKettuPlugin) => void
      onClose?: () => void
    } = {},
  ): Promise<boolean> => {
    const targetScope = options.scope ?? defaultScope
    const key = sourceKey(source)
    const readKey = `${targetScope.hostId ?? ''}|${key}`
    const market = targetScope.useMarketplaceStore
    return executePluginInspect(readKey, {
      isMounted: () => mountedRef.current,
      beginRead: (id) => {
        if (reading.current.has(id)) return false
        reading.current.add(id)
        markBusy(market, pluginBusy(key), true)
        return true
      },
      endRead: (id) => {
        reading.current.delete(id)
        markBusy(market, pluginBusy(key), false)
      },
      inspect: () => inspectPlugin(targetScope, source),
      adopt: (plan) => {
        if (!mountedRef.current) return false
        const waiting: Waiting = {
          plan,
          meta: options.meta ?? {},
          scope: targetScope,
          stay: options.stay,
          onInstalled: options.onInstalled,
          onClose: options.onClose,
        }
        activePlans.current.set(planKey(waiting), {
          token: plan.token,
          scope: targetScope,
          settled: false,
          inFlight: false,
        })
        updateQueue(enqueueGets(queueRef.current, [waiting], planKey))
        return true
      },
      discard: (token) => discardPlan(targetScope, token),
      onError: (error) => {
        toast(tm('plugin.toast.inspectFailed', { error: errorMessage(error) }), undefined, {
          tone: 'warning',
        })
      },
    })
  }
  const head = queue.entries[0]
  const total = answered + queue.entries.length
  return {
    start,
    dialogs: head && (
      <HostScopeContext.Provider value={head.scope}>
        <PartBoundary>
          <PluginConsent
            key={planKey(head)}
            plan={head.plan}
            meta={head.meta}
            stay={head.stay}
            onInstalled={head.onInstalled}
            queued={total > 1 ? { index: answered + 1, total } : undefined}
            onCancelRest={
              queue.entries.length > 1
                ? () => queue.entries.slice(1).forEach((waiting) => close(waiting))
                : undefined
            }
            onSettled={() => {
              const active = activePlans.current.get(planKey(head))
              if (active) active.settled = true
            }}
            onInFlightChange={(inFlight) => {
              const active = activePlans.current.get(planKey(head))
              if (active) active.inFlight = inFlight
            }}
            onClose={() => close(head)}
          />
        </PartBoundary>
      </HostScopeContext.Provider>
    ),
  }
}

/** Registers a live Marketplace-level plugin-install host for cross-page install failure retries. */
export function usePluginRetryHost(): ReactNode {
  const install = usePluginInstall()
  const startRef = useRef(install.start)
  useEffect(() => {
    startRef.current = install.start
  }, [install.start])
  useEffect(() => {
    const queue = createPluginRetryQueue((target, { stay, onClose }) =>
      startRef.current(target.source, {
        scope: scopeOfHost(target.hostId),
        meta: target.meta,
        stay,
        onClose,
      }),
    )
    const unregister = registerPluginRetryHost((retry) => queue.enqueue(retry))
    return () => {
      unregister()
      queue.dispose()
    }
  }, [])
  return install.dialogs
}
/** Whether a source's package is being read, for the control that asked. */
export function useSourceReading(source: PluginSource): boolean {
  return useBusy(pluginBusy(sourceKey(source)))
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
