// Running with Kettu from the start, and waking on a schedule.

import {
  BACKGROUND_TRIGGER,
  everyMs,
  everyText,
  MAX_WAKE_MS,
  MIN_WAKE_MS,
  PLUGIN_SCHEDULE_NAME,
  PLUGIN_WAKE_EVENT,
  type PluginScheduleInfo,
} from '@shared/plugin-background'
import type { PluginHostParts } from '../../host/plugin-domains'
import { options } from '../args'
import { BackgroundPlugins } from '../background-plugins'
import type { PluginDomain } from '../call'
import { PluginStorage } from '../storage'

const KEPT_FILE = 'background.json'
const KEY = 'background'
/** A moment as text: a date, a time and where it counts from, so no time zone is guessed. */
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/

function scheduleName(value: unknown): string {
  if (typeof value === 'string' && PLUGIN_SCHEDULE_NAME.test(value)) return value
  throw new Error(
    'A schedule takes a name of 1 to 64 letters, digits, "-", "_" or ".", such as "check-mail"',
  )
}

/** What `background.schedule` was asked for, as an interval or a moment at least a minute away. */
export function whenOf(value: unknown, now: number): { every: number } | { at: number } {
  const given = options(value, ['every', 'at'], 'When to wake')
  if ((given.every === undefined) === (given.at === undefined)) {
    throw new Error('Give either every, such as { every: "15m" }, or at, a time to wake once')
  }
  if (given.every !== undefined) {
    const every = everyMs(given.every)
    if (every === null) {
      throw new Error('every takes minutes or hours, such as "15m" or "2h", from "1m" on')
    }
    return { every }
  }
  const at =
    typeof given.at === 'number'
      ? given.at
      : typeof given.at === 'string' && MOMENT.test(given.at)
        ? Date.parse(given.at)
        : NaN
  if (!Number.isFinite(at)) {
    throw new Error(
      'at takes milliseconds since the epoch, or a time with its zone, such as "2026-12-31T09:00:00Z"',
    )
  }
  if (at < now + MIN_WAKE_MS) throw new Error('at must be at least a minute from now')
  if (at > now + MAX_WAKE_MS) throw new Error('at must be within a year from now')
  return { at }
}

function shown({ name, every, nextAt }: PluginScheduleInfo) {
  return { name, every: every === null ? null : everyText(every), next: nextAt }
}

export function backgroundDomain(parts: () => PluginHostParts): PluginDomain {
  const kept = new PluginStorage(
    (pluginId) => parts().plugins.folderOf(pluginId),
    (level, message) => parts().log(level === 'info' ? 'info' : 'warn', message),
    KEPT_FILE,
  )
  const plugins = new BackgroundPlugins({
    plugins: () =>
      parts()
        .plugins.records()
        .filter(({ contents }) => contents.script && contents.permissions.includes('background'))
        .map(({ id, enabled, contents }) => ({
          id,
          on: enabled,
          declared: contents.background ?? null,
        })),
    read: (pluginId) => kept.get(pluginId, KEY),
    write: (pluginId, value) => kept.set(pluginId, KEY, value),
    forget: (pluginId) => kept.forget(pluginId),
    state: (pluginId) =>
      parts()
        .pluginHost.status()
        .find(({ id }) => id === pluginId)?.state ?? 'idle',
    async wake(pluginId, wake) {
      await parts().wake(pluginId, BACKGROUND_TRIGGER)
      if (wake) await parts().pluginHost.deliverEvent(pluginId, PLUGIN_WAKE_EVENT, wake)
    },
    changed: () => parts().hub.broadcast({ type: 'plugins.changed' }),
    log: (message) => parts().log('warn', message),
  })
  return {
    calls: {
      'background.schedule': {
        permission: 'background',
        async run({ pluginId }, [name, when]) {
          const named = scheduleName(name)
          const schedule = await plugins.schedule(pluginId, named, whenOf(when, Date.now()))
          return shown({ name: named, ...schedule })
        },
      },
      'background.cancel': {
        permission: 'background',
        run: ({ pluginId }, [name]) => plugins.cancel(pluginId, scheduleName(name)),
      },
      'background.list': {
        permission: 'background',
        async run({ pluginId }) {
          const { lastWokeAt, schedules } = await plugins.list(pluginId)
          return { lastWoke: lastWokeAt, schedules: schedules.map(shown) }
        },
      },
    },
    start(ready) {
      void ready
        .then(() => plugins.begin())
        .catch((error: unknown) =>
          parts().log('warn', `Could not begin the background: ${(error as Error).message}`),
        )
      return Promise.resolve()
    },
    listed: () => plugins.settle(),
    page(pluginId) {
      const background = plugins.info(pluginId)
      return background ? { background } : {}
    },
    stopped: (pluginId) => plugins.stopped(pluginId),
    dispose: () => plugins.dispose(),
  }
}
