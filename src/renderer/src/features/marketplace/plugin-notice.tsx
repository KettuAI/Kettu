// The one thing an installed plugin's page says before anything else: that it was recalled, that it
// stopped, what it still needs, or that a newer version is out. One at a time, the most pressing
// first, so notices never push the page away.

import { useState, type ReactNode } from 'react'
import { ArrowUp02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketListing } from '@shared/market-publish'
import {
  missingSettings,
  pluginState,
  type InstalledKettuPlugin,
  type PluginSetting,
} from '@shared/plugins'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { useHostScope } from '@renderer/stores/host-scope'
import { useBusy } from './hooks'
import { ItemAlert, ItemNotice } from './item-frame'
import { MarketButton } from './market-ui'
import { updateFor } from './model'
import { applyAvailablePluginUpdate, checkPluginUpdate, pluginBusy } from './plugin-actions'
import { latestError, type PluginLogsHandle } from './plugin-logs'
import { heldWords, missingWords, programDown, settingRow, updateVersion } from './plugin-model'
import { PluginProgramBanner } from './plugin-program'
import { PluginRecallPanel } from './plugin-recall-panel'
import { PluginUpdateDialog } from './plugin-update'
import { MissingValue } from './plugin-missing-value'

/** The version a plugin's listing has before the host's own check has found it. */
export function listedNewer(
  plugin: InstalledKettuPlugin,
  listing: MarketListing | null,
): string | null {
  if (!listing || plugin.held || plugin.availableUpdate || plugin.skippedUpdate) return null
  return updateFor(
    { state: 'listed', current: listing.version, versions: listing.versions },
    plugin.contents.version ?? null,
  )
}

/** The one value a plugin still needs, when the page can ask for it in a line. */
export function oneMissing(plugin: InstalledKettuPlugin): PluginSetting | null {
  const missing = missingSettings(plugin)
  const only = missing.length === 1 ? missing[0]! : null
  return only && ['secret', 'string', 'url'].includes(only.type) ? only : null
}

/** "Today 09:13", or the day and the time. */
function useWhen(): (at: number) => string {
  const { t } = useTranslation('marketplace')
  return (at) =>
    daysBefore(at) === 0 ? t('market.item.today', { time: clockTime(at) }) : monthDayTime(at)
}

/** Shows a setting's row, for more than the page can ask for in a line. */
export function showSetting(setting: PluginSetting): void {
  document
    .querySelector(`[data-setting-row="${CSS.escape(settingRow(setting.key))}"]`)
    ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

export function usePluginNotice({
  plugin,
  listing,
  logs,
  onFeedback,
  onRemoved,
}: {
  plugin: InstalledKettuPlugin
  listing: MarketListing | null
  logs: PluginLogsHandle
  /** Tells its maker; null where there is no one to tell. */
  onFeedback: (() => void) | null
  onRemoved: () => void
}): ReactNode {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const busy = useBusy(pluginBusy(plugin.id))
  const when = useWhen()
  const [reviewing, setReviewing] = useState(false)
  const state = pluginState(plugin)
  if (plugin.recall) {
    return <PluginRecallPanel plugin={plugin} recall={plugin.recall} onRemoved={onRemoved} />
  }
  if (state === 'error') {
    const last = latestError(logs.logs)
    return (
      <ItemAlert
        title={t('market.is.stopped')}
        line={
          last
            ? t('market.item.stoppedLine', { when: when(last.at) })
            : t('market.item.stoppedOften')
        }
      >
        {onFeedback && (
          <MarketButton onClick={onFeedback}>{t('market.feedback.give')}</MarketButton>
        )}
      </ItemAlert>
    )
  }
  if (programDown(plugin)) return <PluginProgramBanner plugin={plugin} />
  const missing = state === 'needsSetup' ? missingSettings(plugin) : []
  if (missing.length > 0) {
    const one = oneMissing(plugin)
    if (one) return <MissingValue key={one.key} plugin={plugin} setting={one} />
    return (
      <ItemNotice
        icon={ArrowUp02Icon}
        warn
        title={t('market.is.missing', { what: missingWords(missing) })}
      >
        <MarketButton deed="warn" onClick={() => showSetting(missing[0]!)}>
          {t('market.do.setUp')}
        </MarketButton>
      </ItemNotice>
    )
  }
  if (plugin.held) {
    const { permissions, script, servers, native } = plugin.held
    const version = updateVersion(plugin, plugin.held)
    const { title } = heldWords(plugin)
    const onlyOne =
      permissions.length === 1 && !script && !servers?.length && !native && !plugin.held.allows
    return (
      <ItemNotice
        icon={ArrowUp02Icon}
        warn
        title={version ? t('market.is.updateReady', { version }) : title}
        line={onlyOne ? t('market.item.morePermission') : title}
      >
        <MarketButton deed="warn" onClick={() => setReviewing(true)}>
          {t('market.do.review')}
        </MarketButton>
        <PluginUpdateDialog plugin={plugin} open={reviewing} onOpenChange={setReviewing} />
      </ItemNotice>
    )
  }
  const newer = plugin.availableUpdate
    ? { version: updateVersion(plugin, plugin.availableUpdate) }
    : listedNewer(plugin, listing)
      ? { version: listedNewer(plugin, listing) }
      : null
  if (newer) {
    return (
      <ItemNotice
        icon={ArrowUp02Icon}
        title={
          newer.version
            ? t('market.is.updateReady', { version: newer.version })
            : t('market.is.newer')
        }
      >
        <MarketButton
          deed="new"
          busy={busy}
          onClick={() =>
            // One only its listing tells of is looked for first, which asks about new permissions.
            plugin.availableUpdate
              ? void applyAvailablePluginUpdate(scope, plugin, () => setReviewing(true))
              : void checkPluginUpdate(scope, plugin)
          }
        >
          {t('market.do.update')}
        </MarketButton>
      </ItemNotice>
    )
  }
  if (plugin.updateError) {
    return <ItemAlert title={t('plugin.row.updateError', { error: plugin.updateError })} />
  }
  return null
}
