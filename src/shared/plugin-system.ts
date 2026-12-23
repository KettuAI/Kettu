// What a plugin's script asks of the system through Kettu: a notification, a web page or file
// opened, the clipboard, and key combinations that work in every app. Only main reaches these, so
// the host asks it with one message and one answer. Each side checks what the other sent.

import { PLUGIN_SLOT_ENTRY_ID } from './plugin-slots'
import { validateGlobalShortcut } from './shortcuts'

/** The token that wakes a plugin's script when the user clicks one of its notifications. */
export const NOTIFICATION_TRIGGER = 'notification'
export const NOTIFICATION_CLICKED_EVENT = 'system.notificationClicked'
export const SHORTCUT_EVENT = 'system.shortcut'

export const PLUGIN_NOTICE_LIMITS = { title: 120, body: 500, id: 64 } as const
/** The most text a script reads from or puts on the clipboard, in characters. */
export const PLUGIN_CLIPBOARD_CHARS = 500_000
const URL_CHARS = 4_096
const PATH_CHARS = 4_096
const PLUGIN_ID = /^p[0-9a-f]{12}$/
const OPENED_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:'])

/** What this computer can do for plugins now. */
export interface PluginSystemAbilities {
  notify: boolean
  open: boolean
  clipboard: boolean
  shortcuts: boolean
}

export const NO_SYSTEM: PluginSystemAbilities = {
  notify: false,
  open: false,
  clipboard: false,
  shortcuts: false,
}

export type PluginSystemCall =
  | { kind: 'abilities' }
  | {
      kind: 'notify'
      pluginId: string
      /** The plugin's title, which the notification is shown under. */
      plugin: string
      /** A later one with the same id takes its place. */
      id: string
      title: string
      body: string
      /** Whether a click is the plugin's to answer; Kettu's window comes forward otherwise. */
      answers: boolean
      /** The `notice.kind` entry it is of, by its id. */
      noticeKind?: string
    }
  | { kind: 'open-url'; url: string }
  /** A file inside `root`, both whole paths. */
  | { kind: 'open-file'; path: string; root: string }
  | { kind: 'clipboard-read' }
  | { kind: 'clipboard-write'; text: string }
  | { kind: 'shortcut-register'; pluginId: string; accelerator: string }
  /** Without `accelerator`, every one the plugin holds. */
  | { kind: 'shortcut-unregister'; pluginId: string; accelerator?: string }

export type PluginSystemAnswer =
  | { ok: true; value: PluginSystemAbilities | string | boolean | null }
  /** Why not, for the plugin's author. */
  | { ok: false; error: string }

/** What the user did, which main tells the host. */
export type PluginSystemEvent =
  | { kind: 'notification-clicked'; pluginId: string; id: string }
  | { kind: 'shortcut'; pluginId: string; accelerator: string }

type Fields = Record<string, unknown>

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

const isEntryId = (value: unknown): value is string =>
  typeof value === 'string' && PLUGIN_SLOT_ENTRY_ID.test(value)

/** The address a plugin may open; null for another scheme, or one with credentials or a file. */
export function openableUrl(value: unknown): string | null {
  if (!isText(value, URL_CHARS)) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f]/.test(value)) return null
  const url = URL.parse(value)
  if (!url || !OPENED_SCHEMES.has(url.protocol) || url.username || url.password) return null
  // Some mail apps attach a file an address names, which the user would send without seeing it.
  if (url.protocol === 'mailto:') {
    return [...url.searchParams.keys()].some((name) => /attach/i.test(name)) ? null : url.href
  }
  return url.hostname !== '' ? url.href : null
}

/**
 * A combination a plugin may hold in every app, as Kettu writes it: two keys held with a third,
 * or one held with a function key, so none takes over a key other apps save, find or type with.
 */
export function pluginShortcut(
  value: unknown,
  platform?: string,
): { shortcut: string } | { error: string } {
  const checked = validateGlobalShortcut(value, platform)
  if (!checked.ok) {
    return {
      error:
        checked.reason === 'reserved-system'
          ? 'The system uses this combination itself.'
          : 'It takes a combination such as Mod+Shift+K, where Mod is Cmd on a Mac and Ctrl elsewhere.',
    }
  }
  const { mod, ctrl, alt, shift, key } = checked.parsed
  const held = [mod, ctrl, alt, shift].filter(Boolean).length
  return held >= 2 || /^F\d{1,2}$/.test(key)
    ? { shortcut: checked.normalized }
    : { error: 'It takes at least two of Mod, Ctrl, Alt and Shift with another key.' }
}

/** A call as main takes it from the host; null for anything that is not one. */
export function pluginSystemCall(value: unknown): PluginSystemCall | null {
  if (typeof value !== 'object' || value === null) return null
  const o = value as Fields
  const plugin = typeof o.pluginId === 'string' && PLUGIN_ID.test(o.pluginId) ? o.pluginId : null
  switch (o.kind) {
    case 'abilities':
    case 'clipboard-read':
      return { kind: o.kind }
    case 'notify':
      return plugin &&
        isText(o.plugin, 200) &&
        isText(o.id, PLUGIN_NOTICE_LIMITS.id) &&
        isText(o.title, PLUGIN_NOTICE_LIMITS.title) &&
        typeof o.body === 'string' &&
        o.body.length <= PLUGIN_NOTICE_LIMITS.body &&
        typeof o.answers === 'boolean' &&
        (o.noticeKind === undefined || isEntryId(o.noticeKind))
        ? {
            kind: 'notify',
            pluginId: plugin,
            plugin: o.plugin,
            id: o.id,
            title: o.title,
            body: o.body,
            answers: o.answers,
            ...(o.noticeKind === undefined ? {} : { noticeKind: o.noticeKind }),
          }
        : null
    case 'open-url': {
      const url = openableUrl(o.url)
      return url === null ? null : { kind: 'open-url', url }
    }
    case 'open-file':
      return isText(o.path, PATH_CHARS) && isText(o.root, PATH_CHARS)
        ? { kind: 'open-file', path: o.path, root: o.root }
        : null
    case 'clipboard-write':
      return typeof o.text === 'string' && o.text.length <= PLUGIN_CLIPBOARD_CHARS
        ? { kind: 'clipboard-write', text: o.text }
        : null
    case 'shortcut-register': {
      const checked = pluginShortcut(o.accelerator)
      return plugin && 'shortcut' in checked
        ? { kind: 'shortcut-register', pluginId: plugin, accelerator: checked.shortcut }
        : null
    }
    case 'shortcut-unregister': {
      if (!plugin) return null
      if (o.accelerator === undefined) return { kind: 'shortcut-unregister', pluginId: plugin }
      const checked = pluginShortcut(o.accelerator)
      return 'shortcut' in checked
        ? { kind: 'shortcut-unregister', pluginId: plugin, accelerator: checked.shortcut }
        : null
    }
    default:
      return null
  }
}

/** The answer of a computer that runs Kettu without a desktop, which has none of it. */
export function withoutDesktop(call: unknown): PluginSystemAnswer {
  return pluginSystemCall(call)?.kind === 'abilities'
    ? { ok: true, value: NO_SYSTEM }
    : {
        ok: false,
        error:
          'Kettu runs without a desktop on this computer, so it has no notifications, clipboard, ' +
          'shortcuts or apps to open things with; system.available() tells beforehand',
      }
}

/** Main's answer as the host takes it; null for anything that is not one. */
export function pluginSystemAnswer(value: unknown): PluginSystemAnswer | null {
  if (typeof value !== 'object' || value === null) return null
  const o = value as Fields
  if (o.ok === false) return typeof o.error === 'string' ? { ok: false, error: o.error } : null
  if (o.ok !== true) return null
  const given = o.value
  if (given === null || typeof given === 'boolean' || typeof given === 'string') {
    return { ok: true, value: given }
  }
  const can = given as Fields | undefined
  return typeof can?.notify === 'boolean' &&
    typeof can.open === 'boolean' &&
    typeof can.clipboard === 'boolean' &&
    typeof can.shortcuts === 'boolean'
    ? {
        ok: true,
        value: {
          notify: can.notify,
          open: can.open,
          clipboard: can.clipboard,
          shortcuts: can.shortcuts,
        },
      }
    : null
}

/** What main tells the host the user did; null for anything that is not one. */
export function pluginSystemEvent(value: unknown): PluginSystemEvent | null {
  if (typeof value !== 'object' || value === null) return null
  const o = value as Fields
  if (typeof o.pluginId !== 'string' || !PLUGIN_ID.test(o.pluginId)) return null
  if (o.kind === 'notification-clicked') {
    return isText(o.id, PLUGIN_NOTICE_LIMITS.id)
      ? { kind: 'notification-clicked', pluginId: o.pluginId, id: o.id }
      : null
  }
  return o.kind === 'shortcut' && isText(o.accelerator, 100)
    ? { kind: 'shortcut', pluginId: o.pluginId, accelerator: o.accelerator }
    : null
}
