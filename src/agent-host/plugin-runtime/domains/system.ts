// The system's notifications, browser and apps, clipboard and key combinations for every app.
// Main does each; a script only asks. Opening something takes the user somewhere else, so it needs
// an action of theirs: a click in one of the plugin's views, actions or slots, on its notification, or a
// combination it holds, within the last few seconds and once each.

import { randomUUID } from 'node:crypto'
import {
  NOTIFICATION_CLICKED_EVENT,
  NOTIFICATION_TRIGGER,
  openableUrl,
  PLUGIN_CLIPBOARD_CHARS,
  PLUGIN_NOTICE_LIMITS,
  pluginShortcut,
  SHORTCUT_EVENT,
  type PluginSystemAbilities,
  type PluginSystemEvent,
} from '@shared/plugin-system'
import type { PluginHostParts } from '../../host/plugin-domains'
import { t } from '../../i18n'
import { optionalText, options, text } from '../args'
import type { PluginCallContext, PluginDomain } from '../call'
import { placeEngine, type PlaceEngine } from '../place-engine'
import { PATH_CHARS, within } from '../places'
import { UserActions } from '../user-actions'

/** The most characters, as JSON, a notification hands back when it is clicked. */
const ON_CLICK_CHARS = 4_000
/** The most characters of an entry's id. */
const KIND_CHARS = 40
/** How many notifications of a plugin what they hand back is kept for. */
const KEPT_NOTICES = 50
/** Stands for the window in an action that was in none: a notification, or a combination. */
const OUTSIDE = 'outside'

export function systemDomain(parts: () => PluginHostParts): PluginDomain {
  /** What the user did outside Kettu's windows that a plugin is answering. */
  const outside = new UserActions()
  /** What each notification hands back when it is clicked, by plugin and id. */
  const notices = new Map<string, Map<string, unknown>>()
  const shortcuts = new Map<string, Set<string>>()
  let engine: PlaceEngine | null = null

  const active = (pluginId: string): boolean =>
    parts()
      .pluginHost.status()
      .some(({ id, state }) => id === pluginId && state === 'active')

  const freeAll = (pluginId: string): void => {
    if (!shortcuts.delete(pluginId)) return
    parts()
      .system.ask({ kind: 'shortcut-unregister', pluginId })
      .catch((error: unknown) =>
        parts().log(
          'warn',
          `Could not free the shortcuts of ${pluginId}: ${(error as Error).message}`,
        ),
      )
    parts().hub.broadcast({ type: 'plugins.changed' })
  }

  const answerUser = async (event: PluginSystemEvent): Promise<void> => {
    const { pluginId } = event
    if (event.kind === 'shortcut') {
      if (!shortcuts.get(pluginId)?.has(event.accelerator)) return
      const payload = { accelerator: event.accelerator }
      await outside.during(pluginId, OUTSIDE, () =>
        parts().pluginHost.deliverEvent(pluginId, SHORTCUT_EVENT, payload),
      )
      return
    }
    const onClick = notices.get(pluginId)?.get(event.id) ?? null
    notices.get(pluginId)?.delete(event.id)
    await outside.during(pluginId, OUTSIDE, async () => {
      await parts().wake(pluginId, NOTIFICATION_TRIGGER)
      const payload = { id: event.id, onClick }
      await parts().pluginHost.deliverEvent(pluginId, NOTIFICATION_CLICKED_EVENT, payload)
    })
  }

  /**
   * Uses up the user's latest action with all before it, inside Kettu and outside, or says that
   * there is none to open something for.
   */
  const takeAction = (pluginId: string): void => {
    const portId = parts().userActions.take(pluginId)
    if (outside.take(pluginId) !== null) return
    if (portId === null) {
      throw new Error(
        'Kettu opens something only for the user: call it within 5 seconds of a click in the ' +
          "plugin's view, action or slot or on its notification, or of its shortcut, once for each",
      )
    }
    if (parts().hub.deviceOf(portId) !== null) {
      throw new Error('The user is on another device, and this would open on the computer')
    }
  }

  const open = async (context: PluginCallContext, target: unknown): Promise<null> => {
    if (typeof target === 'string') {
      const url = openableUrl(target)
      if (url === null) {
        throw new Error('It opens whole http, https and mailto addresses, without a password')
      }
      takeAction(context.pluginId)
      await parts().system.ask({ kind: 'open-url', url })
      const { protocol, host } = new URL(url)
      context.record?.({ kind: 'system', target: protocol === 'mailto:' ? 'mailto' : host })
      return null
    }
    const place = options(target, ['project', 'path'], 'What to open')
    // A project has to be named: a missing one would make the path one of the whole computer.
    text(place, 'project', PATH_CHARS)
    const { places, paths } = (engine ??= placeEngine(parts))
    const spot = await places.spot(place, [])
    const file = await paths.existing(spot)
    const root = spot.folders.find((folder) => within(file, [folder], paths.platform))!
    takeAction(context.pluginId)
    await parts().system.ask({ kind: 'open-file', path: file, root })
    context.record?.({ kind: 'system', target: `${spot.place!.title}/${spot.path}` })
    return null
  }

  /** Refuses a kind the user has no choice about, since the manifest does not declare it. */
  const declaredKind = (pluginId: string, kind: string): void => {
    const kinds = parts()
      .plugins.slots(pluginId)
      .flatMap(({ slot, id }) => (slot === 'notice.kind' ? [id] : []))
    if (kinds.includes(kind)) return
    throw new Error(
      `${kind} is not a kind of notification in the manifest` +
        (kinds.length > 0 ? `, which has ${kinds.join(', ')}` : '') +
        '. Declare it under slots, with the slot notice.kind',
    )
  }

  const notify = async (
    context: PluginCallContext,
    notice: unknown,
  ): Promise<{ id: string; shown: boolean }> => {
    const { pluginId } = context
    const given = options(notice, ['title', 'body', 'id', 'kind', 'onClick'], 'A notification')
    const title = text(given, 'title', PLUGIN_NOTICE_LIMITS.title)
    const body = optionalText(given, 'body', PLUGIN_NOTICE_LIMITS.body) ?? ''
    const id = optionalText(given, 'id', PLUGIN_NOTICE_LIMITS.id) ?? randomUUID()
    const noticeKind = optionalText(given, 'kind', KIND_CHARS)
    if (noticeKind !== undefined) declaredKind(pluginId, noticeKind)
    const { onClick } = given
    if (onClick !== undefined && JSON.stringify(onClick).length > ON_CLICK_CHARS) {
      throw new Error(`onClick takes at most ${ON_CLICK_CHARS} characters as JSON`)
    }
    const answers = onClick !== undefined
    const plugin = parts().plugins.infoOf(pluginId, parts().settings.locale)?.title ?? pluginId
    const own = notices.get(pluginId) ?? new Map<string, unknown>()
    notices.set(pluginId, own)
    own.delete(id)
    if (answers) own.set(id, onClick)
    for (const old of [...own.keys()].slice(0, -KEPT_NOTICES)) own.delete(old)
    const shown = await parts().system.ask({
      kind: 'notify',
      pluginId,
      plugin: plugin.slice(0, 200),
      id,
      title,
      body,
      answers,
      ...(noticeKind === undefined ? {} : { noticeKind }),
    })
    if (shown === true) {
      context.record?.({ kind: 'system', target: t('plugins.activity.notification') })
    }
    return { id, shown: shown === true }
  }

  const accelerator = (value: unknown): string => {
    const checked = pluginShortcut(value, parts().platform)
    if ('error' in checked) throw new Error(checked.error)
    return checked.shortcut
  }

  return {
    calls: {
      'system.available': {
        permission: null,
        run: async (): Promise<PluginSystemAbilities> =>
          (await parts().system.ask({ kind: 'abilities' })) as PluginSystemAbilities,
      },
      'system.notify': {
        permission: 'system.notify',
        run: (context, [notice]) => notify(context, notice),
      },
      'system.open': {
        permission: 'system.open',
        run: (context, [target]) => open(context, target),
      },
      'system.clipboard.read': {
        permission: 'system.clipboard',
        async run(context) {
          const held = await parts().system.ask({ kind: 'clipboard-read' })
          context.record?.({ kind: 'system', target: t('plugins.activity.clipboardRead') })
          return held
        },
      },
      'system.clipboard.write': {
        permission: 'system.clipboard',
        async run(context, [value]) {
          if (typeof value !== 'string' || value.length > PLUGIN_CLIPBOARD_CHARS) {
            throw new Error(`It takes text of at most ${PLUGIN_CLIPBOARD_CHARS} characters`)
          }
          await parts().system.ask({ kind: 'clipboard-write', text: value })
          context.record?.({ kind: 'system', target: t('plugins.activity.clipboardWrite') })
          return null
        },
      },
      'system.shortcuts.register': {
        permission: 'system.shortcuts',
        async run(context, [value]) {
          const { pluginId } = context
          const shortcut = accelerator(value)
          await parts().system.ask({ kind: 'shortcut-register', pluginId, accelerator: shortcut })
          const held = shortcuts.get(pluginId) ?? new Set<string>()
          shortcuts.set(pluginId, held.add(shortcut))
          // It may have stopped meanwhile, when nothing was there to be freed yet.
          if (!active(pluginId)) {
            freeAll(pluginId)
            throw new Error('The plugin stopped')
          }
          context.record?.({ kind: 'system', target: shortcut })
          parts().hub.broadcast({ type: 'plugins.changed' })
          return shortcut
        },
      },
      'system.shortcuts.unregister': {
        permission: 'system.shortcuts',
        async run({ pluginId }, [value]) {
          const shortcut = accelerator(value)
          const held = shortcuts.get(pluginId)
          if (!held?.delete(shortcut)) return false
          await parts().system.ask({ kind: 'shortcut-unregister', pluginId, accelerator: shortcut })
          parts().hub.broadcast({ type: 'plugins.changed' })
          return true
        },
      },
    },
    start() {
      parts().system.onEvent((event) => {
        answerUser(event).catch((error: unknown) =>
          parts().log(
            'warn',
            `Could not tell ${event.pluginId} of a ${event.kind}: ${(error as Error).message}`,
          ),
        )
      })
      return Promise.resolve()
    },
    page(pluginId) {
      const held = shortcuts.get(pluginId)
      return held && held.size > 0 ? { shortcuts: [...held] } : {}
    },
    stopped: freeAll,
    dispose: () => shortcuts.clear(),
  }
}
