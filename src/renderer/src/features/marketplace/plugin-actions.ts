// What the Marketplace does with Kettu's plugins: inspecting a package, installing what the user
// confirmed, and changing an installed one. Each works on the host of the scope it is given.

import type { AgentId } from '@shared/agents'
export { pluginSourceKey as sourceKey } from '@shared/marketplace-computers'
import type { BatchUpdateOutcome } from '@shared/marketplace-updates'
import {
  settingTitle,
  type InstalledKettuPlugin,
  type PluginInstallResult,
  type PluginPlan,
  type PluginSource,
} from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import type { HostScope } from '@renderer/stores/host-scope'
import { busyKey, setBusy } from '@renderer/stores/marketplace'
import { filledSettings, pluginTitle, updateVersion } from './plugin-model'

// Bound to the namespace only: each call reads the language shown at the time.
const t = i18n.getFixedT(null, 'marketplace')

/** The key a plugin's busy state is kept under: its id, or its source before it has one. */
export function pluginBusy(key: string): string {
  return busyKey('plugin', key)
}

/** Reads a package without installing anything; the answer waits for the user's confirmation. */
export function inspectPlugin(scope: HostScope, source: PluginSource): Promise<PluginPlan> {
  return scope.request('plugins.inspect', { source })
}

/** Forgets an inspected package the user did not install. */
export function discardPlan(scope: HostScope, token: string): void {
  scope.request('plugins.discard', { token }).catch((error: unknown) => {
    console.warn(`Could not discard an inspected plugin: ${errorMessage(error)}`)
  })
}

/**
 * Installs the package a plan named with the plugins it needs, which the consent listed; it said
 * why when a recall names it. Throws why it could not, which the consent shows; the page it lands on says it was installed.
 */
export async function installPlan(
  scope: HostScope,
  plan: PluginPlan,
): Promise<PluginInstallResult> {
  const required = plan.requires?.flatMap((needed) => needed.plan?.token ?? []) ?? []
  const plugin = await scope.request('plugins.install', {
    token: plan.token,
    ...(plan.recall ? { acceptRecall: plan.recall.id } : {}),
    ...(required.length > 0 ? { required } : {}),
  })
  scope.useMarketplaceStore.getState().putPlugin(plugin)
  if (required.length > 0) void scope.useMarketplaceStore.getState().loadPlugins()
  void scope.useMarketplaceStore.getState().loadCommunityInstalled(true)
  return plugin
}

function warn(text: string): void {
  toast(text, undefined, { tone: 'warning' })
}

/** Runs one change of an installed plugin; a failure shows as a toast. Null when it failed. */
async function change(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  run: () => Promise<InstalledKettuPlugin>,
  failure:
    | 'toast.changeFailed'
    | 'plugin.toast.reloadFailed'
    | 'plugin.toast.rollBackFailed'
    | 'plugin.program.startFailed',
): Promise<InstalledKettuPlugin | null> {
  const market = scope.useMarketplaceStore
  const busy = pluginBusy(plugin.id)
  if (market.getState().busy.includes(busy)) return null
  setBusy(market, busy, true)
  try {
    const next = await run()
    market.getState().putPlugin(next)
    return next
  } catch (error) {
    warn(
      t(failure, {
        name: pluginTitle(plugin.contents, currentLocale()),
        error: errorMessage(error),
      }),
    )
    return null
  } finally {
    setBusy(market, busy, false)
  }
}

/** `acceptRecall` is the recall the user read before turning the plugin on in spite of it. */
export function setPluginOn(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  enabled: boolean,
  acceptRecall?: string,
): Promise<InstalledKettuPlugin | null> {
  return change(
    scope,
    plugin,
    () =>
      scope.request('plugins.setEnabled', {
        pluginId: plugin.id,
        enabled,
        ...(acceptRecall ? { acceptRecall } : {}),
      }),
    'toast.changeFailed',
  )
}

/** Opens what the plugin listens on to the local network, or keeps it to its computer. */
export function setPluginListenLan(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  open: boolean,
): Promise<InstalledKettuPlugin | null> {
  return change(
    scope,
    plugin,
    () => scope.request('plugins.setListenLan', { pluginId: plugin.id, open }),
    'toast.changeFailed',
  )
}

/** Starts the plugin's own program that stays down; whether it runs then is on the plugin's page. */
export function startPluginProgram(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
): Promise<InstalledKettuPlugin | null> {
  return change(
    scope,
    plugin,
    () => scope.request('plugins.startProgram', { pluginId: plugin.id }),
    'plugin.program.startFailed',
  )
}

/** Picks the agents the plugin's tools go to; a failure shows as a toast and returns false. */
export async function setPluginToolAgents(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  agents: AgentId[] | 'all',
): Promise<boolean> {
  return (
    (await change(
      scope,
      plugin,
      () => scope.request('plugins.setToolAgents', { pluginId: plugin.id, agents }),
      'toast.changeFailed',
    )) !== null
  )
}

export async function reloadPlugin(scope: HostScope, plugin: InstalledKettuPlugin): Promise<void> {
  const next = await change(
    scope,
    plugin,
    () => scope.request('plugins.reload', { pluginId: plugin.id }),
    'plugin.toast.reloadFailed',
  )
  if (next) {
    toast(
      t('plugin.toast.reloaded', { name: pluginTitle(next.contents, currentLocale()) }),
      undefined,
      { tone: 'success' },
    )
  }
}

/** Looks for a newer version of one plugin; says what it found. */
export async function checkPluginUpdate(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
): Promise<void> {
  const market = scope.useMarketplaceStore
  const busy = pluginBusy(plugin.id)
  if (market.getState().busy.includes(busy)) return
  setBusy(market, busy, true)
  const name = pluginTitle(plugin.contents, currentLocale())
  try {
    const { plugins } = await scope.request('plugins.checkUpdates', { pluginId: plugin.id })
    for (const item of plugins) market.getState().putPlugin(item)
    const now = plugins.find((item) => item.id === plugin.id)
    if (now?.updateError) {
      warn(t('plugin.toast.updateCheckFailed', { name, error: now.updateError }))
    } else if (now?.held) {
      toast(t('plugin.toast.updateHeld', { name }), undefined, { tone: 'success' })
    } else if (now?.availableUpdate) {
      toast(
        t('plugin.toast.updateAvailable', {
          name,
          version: updateVersion(now, now.availableUpdate) ?? now.availableUpdate.revision,
        }),
        undefined,
        { tone: 'success' },
      )
    } else if (now && now.revision !== plugin.revision) {
      toast(t('plugin.toast.updated', { name, version: updateVersion(now) ?? '' }), undefined, {
        tone: 'success',
      })
    } else {
      toast(t('plugin.toast.upToDate', { name }), undefined, { tone: 'success' })
    }
  } catch (error) {
    warn(t('plugin.toast.updateCheckFailed', { name, error: errorMessage(error) }))
  } finally {
    setBusy(market, busy, false)
  }
}

async function applyReviewedUpdate(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  revision: string | undefined,
  silent = false,
): Promise<void> {
  const next = await scope.request('plugins.applyUpdate', {
    pluginId: plugin.id,
    ...(plugin.source.kind === 'git' ? { revision } : {}),
  })
  scope.useMarketplaceStore.getState().putPlugin(next)
  if (!silent) {
    toast(
      t('plugin.toast.updated', {
        name: pluginTitle(next.contents, currentLocale()),
        version: updateVersion(next) ?? '',
      }),
      undefined,
      { tone: 'success' },
    )
  }
}

/** Installs an available update with no new permissions. */
export async function applyAvailablePluginUpdate(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  onNeedsReview?: (pluginId: string) => void,
  options?: { silentSuccess?: boolean },
): Promise<Extract<BatchUpdateOutcome, 'updated' | 'needs-review' | 'failed' | 'skipped'>> {
  const market = scope.useMarketplaceStore
  const busy = pluginBusy(plugin.id)
  if (market.getState().busy.includes(busy)) return 'skipped'
  setBusy(market, busy, true)
  try {
    await applyReviewedUpdate(
      scope,
      plugin,
      plugin.availableUpdate?.revision,
      options?.silentSuccess,
    )
    return 'updated'
  } catch (error) {
    await market.getState().loadPlugins()
    if (errorCode(error) === 'conflict') {
      const latest = market.getState().plugins?.find((p) => p.id === plugin.id)
      if (latest?.held) {
        onNeedsReview?.(plugin.id)
        return 'needs-review'
      }
    }
    warn(
      t('toast.updateFailed', {
        name: pluginTitle(plugin.contents, currentLocale()),
        error: errorMessage(error),
      }),
    )
    return 'failed'
  } finally {
    setBusy(market, busy, false)
  }
}

/** Installs the held update the user agreed to. Throws why it could not, which the card shows. */
export async function applyHeldUpdate(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
): Promise<void> {
  try {
    await applyReviewedUpdate(scope, plugin, plugin.held?.revision)
  } catch (error) {
    // The update may have grown since it was shown; the plugin is read again so the card says so.
    void scope.useMarketplaceStore.getState().loadPlugins()
    throw error
  }
}

/** Skips the version that waits; it stays named on the plugin's page, where it can be restored. */
export async function declineHeldUpdate(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
): Promise<void> {
  const next = await change(
    scope,
    plugin,
    () => scope.request('plugins.declineUpdate', { pluginId: plugin.id }),
    'toast.changeFailed',
  )
  const skipped = next?.skippedUpdate
  if (next && skipped) {
    toast(
      t('get.update.skippedToast', {
        name: pluginTitle(next.contents, currentLocale()),
        version: updateVersion(next, skipped) ?? '',
      }),
      { label: t('get.update.restore'), onClick: () => void restoreSkippedUpdate(scope, next) },
      { tone: 'success' },
    )
  }
}

export async function rollBackPlugin(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  undoInstall?: string,
): Promise<void> {
  const next = await change(
    scope,
    plugin,
    () =>
      scope.request('plugins.rollBack', {
        pluginId: plugin.id,
        ...(undoInstall ? { undoInstall } : {}),
      }),
    'plugin.toast.rollBackFailed',
  )
  if (next) {
    toast(
      t('plugin.toast.rolledBack', {
        name: pluginTitle(next.contents, currentLocale()),
        version: updateVersion(next) ?? '',
      }),
      undefined,
      { tone: 'success' },
    )
  }
}

/** Use the host's actual install result: the plugin may have changed since inspection. */
export function installUndo(
  scope: HostScope,
  plugin: PluginInstallResult,
): (() => void) | undefined {
  if (plugin.recovered) return undefined
  const { undoInstall } = plugin
  if (plugin.source.kind === 'git') {
    if (!undoInstall) return undefined
    if (plugin.previous) return () => void rollBackPlugin(scope, plugin, undoInstall)
  }
  return () =>
    void uninstallPlugin(scope, plugin, { undoable: !!undoInstall, undoInstall }).catch(
      (error: unknown) => warn(errorMessage(error)),
    )
}

/** Removes a plugin with every item it brought. Throws when it could not. */
export async function uninstallPlugin(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
  options?: { undoable?: boolean; undoInstall?: string },
): Promise<void> {
  const undoable = options?.undoable === true
  await scope.request('plugins.uninstall', {
    pluginId: plugin.id,
    ...(options?.undoInstall ? { undoInstall: options.undoInstall } : {}),
    ...(undoable ? { undoable: true } : {}),
  })
  const market = scope.useMarketplaceStore.getState()
  market.removePlugin(plugin.id)
  void market.loadCommunityInstalled(true)
  const name = pluginTitle(plugin.contents, currentLocale())
  if (!undoable) {
    toast(t('get.uninstall.done', { name }), undefined, { tone: 'success' })
    return
  }
  const { secrets, others } = filledSettings(plugin)
  const what = new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format([
    ...secrets.map((setting) => settingTitle(setting, currentLocale())),
    ...(others.length > 0 ? [t('get.uninstall.doneSettings')] : []),
  ])
  toast(
    t('get.uninstall.done', { name }),
    { label: t('get.ready.undo'), onClick: () => void restorePlugin(scope, plugin) },
    {
      tone: 'success',
      description: what ? t('get.uninstall.doneNote', { what }) : t('get.uninstall.doneNoteHeld'),
    },
  )
}

/** Brings back a plugin uninstalled moments ago, with its settings, secrets and items. */
export async function restorePlugin(scope: HostScope, plugin: InstalledKettuPlugin): Promise<void> {
  const name = pluginTitle(plugin.contents, currentLocale())
  try {
    const back = await scope.request('plugins.restore', { pluginId: plugin.id })
    const market = scope.useMarketplaceStore.getState()
    market.putPlugin(back)
    void market.loadCommunityInstalled(true)
    toast(t('get.uninstall.restored', { name }), undefined, { tone: 'success' })
  } catch (error) {
    const text = t('get.uninstall.restoreFailed', { name, error: errorMessage(error) })
    // With a conflict there is nothing left to undo; anything else can be tried again.
    if (errorCode(error) === 'conflict') return warn(text)
    const again = { label: t('get.ready.undo'), onClick: () => void restorePlugin(scope, plugin) }
    toast(text, again, { tone: 'warning' })
  }
}

/** Offers a skipped version again, from the plugin's page. */
export async function restoreSkippedUpdate(
  scope: HostScope,
  plugin: InstalledKettuPlugin,
): Promise<void> {
  const next = await change(
    scope,
    plugin,
    () => scope.request('plugins.restoreUpdate', { pluginId: plugin.id }),
    'toast.changeFailed',
  )
  if (next) {
    toast(
      t('get.update.restored', { name: pluginTitle(next.contents, currentLocale()) }),
      undefined,
      { tone: 'success' },
    )
  }
}
