// When a plugin runs by itself and the key combinations it holds, on its page.

import { useEffect } from 'react'
import { Clock01Icon, KeyboardIcon, PlayCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { DEFAULT_SCHEDULE, type PluginScheduleInfo } from '@shared/plugin-background'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import { Line } from './plugin-install'
import { Keys } from './plugin-setting-fields'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** How long after a wake was due the page reads what came of it. */
const AFTER_WAKE_MS = 3_000

/** "in 4 minutes", "in 3 hours", or the day and time past a day. */
function ahead(at: number, now: number): string {
  const left = Math.max(at - now, MINUTE)
  if (left >= 24 * HOUR) return fullTime(at)
  const format = new Intl.RelativeTimeFormat(currentLocale())
  return left < HOUR
    ? format.format(Math.round(left / MINUTE), 'minute')
    : format.format(Math.round(left / HOUR), 'hour')
}

function ScheduleLine({ schedule, on }: { schedule: PluginScheduleInfo; on: boolean }) {
  const { t } = useTranslation('marketplace')
  const now = useNow()
  const { name, every, nextAt } = schedule
  const title =
    every === null
      ? t('plugin.background.once')
      : every % HOUR === 0
        ? t('plugin.background.everyHours', { count: every / HOUR })
        : t('plugin.background.everyMinutes', { count: Math.round(every / MINUTE) })
  return (
    <Line
      icon={Clock01Icon}
      title={title}
      tag={name === DEFAULT_SCHEDULE ? undefined : <span className="k-plug-kind">{name}</span>}
      note={
        on
          ? t('plugin.background.next', { when: ahead(nextAt, now) })
          : t('plugin.background.waits')
      }
    />
  )
}

/** "In the background": that it runs with Kettu, each schedule with what is next, its shortcuts. */
export function PluginBackgroundSection({ plugin }: { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore } = useHostScope()
  const now = useNow()
  const { background, shortcuts = [], enabled } = plugin
  const next = enabled ? background?.schedules[0]?.nextAt : undefined
  // The host does not announce a wake, so the open page reads the plugin again after each.
  useEffect(() => {
    if (next === undefined) return
    const wait = Math.max(next - Date.now(), 0) + AFTER_WAKE_MS
    if (wait > 24 * HOUR) return
    const timer = window.setTimeout(() => void useMarketplaceStore.getState().loadPlugins(), wait)
    return () => window.clearTimeout(timer)
  }, [next, useMarketplaceStore])
  const runs = background && (background.start || background.schedules.length > 0)
  if (!runs && shortcuts.length === 0) return null
  return (
    <section className="k-plug-sec">
      <h3>
        {t('plugin.background.heading')}
        {runs && (
          <span className="k-plug-sec__note">
            {background.lastWokeAt === null
              ? background.schedules.length > 0 && t('plugin.background.notYet')
              : t('plugin.background.lastWoke', { when: mediumAgo(background.lastWokeAt, now) })}
          </span>
        )}
      </h3>
      <div className="k-mkt-list">
        {background?.start && (
          <Line
            icon={PlayCircleIcon}
            title={t('plugin.background.start')}
            note={t(enabled ? 'plugin.background.startNote' : 'plugin.background.waits')}
          />
        )}
        {background?.schedules.map((schedule) => (
          <ScheduleLine key={schedule.name} schedule={schedule} on={enabled} />
        ))}
        {shortcuts.map((shortcut) => (
          <Line
            key={shortcut}
            icon={KeyboardIcon}
            title={t('plugin.background.shortcut')}
            note={t('plugin.background.shortcutNote')}
            end={<Keys shortcut={shortcut} />}
          />
        ))}
      </div>
    </section>
  )
}
