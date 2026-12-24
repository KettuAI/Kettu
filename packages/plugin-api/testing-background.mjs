// @ts-check
// The test harness's `background.*`, `system.*` and `plugins.call`, with the checks Kettu makes
// and nothing done for real: a wake comes as the harness's clock advances, what would show or open
// is recorded, and other plugins are functions you give.

import {
  checkRelative,
  optionalText,
  options as optionsOf,
  PATH_CHARS,
  pathOf,
  segments,
  text,
} from './checks.mjs'

const EVERY = /^([1-9]\d{0,5})(m|h)$/
const MINUTE = 60_000
const YEAR = 366 * 86_400_000
const SCHEDULE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/
const PLUGIN_NAME =
  /^(?:local:[a-z0-9_.-]+|github:[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+|[a-z0-9-]+\/[a-z0-9-]+)$/
const CLIPBOARD_CHARS = 500_000
const ACTION_MS = 5_000
const HELD_KEYS = ['Mod', 'Ctrl', 'Alt', 'Shift']

/** @param {unknown} value */
function everyMs(value) {
  const parts = typeof value === 'string' ? EVERY.exec(value) : null
  return parts ? Number(parts[1]) * (parts[2] === 'h' ? 60 * MINUTE : MINUTE) : null
}

/** @param {unknown} value */
function shortcutOf(value) {
  const parts = typeof value === 'string' ? value.split('+') : []
  const key = parts.at(-1) ?? ''
  const held = HELD_KEYS.filter((name) => parts.slice(0, -1).includes(name))
  const ok =
    held.length === parts.length - 1 &&
    /^(?:[A-Z0-9]|F\d{1,2}|[A-Z][A-Za-z]+)$/.test(key) &&
    (held.length >= 2 || (held.length === 1 && /^F\d{1,2}$/.test(key)))
  if (!ok) throw new Error('It takes at least two of Mod, Ctrl, Alt and Shift with another key.')
  return [...held, key].join('+')
}

/** @param {string} target */
function addressOf(target) {
  const url = URL.canParse(target) ? new URL(target) : null
  if (
    !url ||
    !['http:', 'https:', 'mailto:'].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error('It opens whole http, https and mailto addresses, without a password')
  }
  return url.href
}

/**
 * @param {{
 *   entry: Record<string, any>
 *   clock: import('./testing.d.ts').PluginHarnessClock
 *   need: (permission: string) => void
 *   emit: (event: string, payload: unknown) => Promise<unknown[]>
 *   takeClick: () => boolean
 *   opened: import('./testing.d.ts').PluginTestHarness['opened']
 *   options: import('./testing.d.ts').PluginHarnessOptions
 * }} parts
 */
export function backgroundCalls({ entry, clock, need, emit, takeClick, opened, options }) {
  const available = { notify: true, open: true, clipboard: true, shortcuts: true }
  Object.assign(available, options.system === false ? {} : options.system)
  if (options.system === false)
    for (const name of Object.keys(available)) Object.assign(available, { [name]: false })
  /** @type {Map<string, { every: string | null, next: number }>} */
  const schedules = new Map()
  /** @type {number | null} */
  let lastWoke = null
  /** @type {Array<import('./index.d.ts').SystemNotice & { id: string }>} */
  const notices = []
  /** @type {Set<string>} */
  const shortcuts = new Set()
  let clipboard = options.clipboard ?? ''
  /** When the user last clicked a notification or pressed a combination. */
  let actedAt = -Infinity
  let nextNotice = 1

  /** @param {keyof typeof available} ability @param {string} permission */
  const system = (ability, permission) => {
    need(permission)
    if (!available[ability]) throw new Error('This Kettu runs without a desktop')
  }

  const declared = Array.isArray(entry.background)
    ? { schedules: entry.background }
    : (entry.background ?? {})
  for (const { name, every } of [
    ...(declared.every ? [{ name: 'default', every: declared.every }] : []),
    ...(declared.schedules ?? []),
  ]) {
    schedules.set(name, { every, next: clock.now + (everyMs(every) ?? 0) })
  }

  /** @param {unknown} name */
  const scheduleName = (name) => {
    if (typeof name === 'string' && SCHEDULE_NAME.test(name)) return name
    throw new Error('A schedule takes a name of 1 to 64 letters, digits, "-", "_" or "."')
  }
  const listed = () =>
    [...schedules]
      .map(([name, { every, next }]) => ({ name, every, next }))
      .sort((a, b) => a.next - b.next)

  /** @type {Record<string, (...args: any[]) => any>} */
  const api = {
    'background.schedule': (rawName, given) => {
      need('background')
      const name = scheduleName(rawName)
      /** @type {Record<string, any>} */
      const when = optionsOf(given, ['every', 'at'], 'When to wake')
      if ((when.every === undefined) === (when.at === undefined)) {
        throw new Error('Give either every, such as { every: "15m" }, or at, a time to wake once')
      }
      if (when.every !== undefined) {
        const every = everyMs(when.every)
        if (every === null) {
          throw new Error('every takes minutes or hours, such as "15m" or "2h", from "1m" on')
        }
        schedules.set(name, { every: when.every, next: clock.now + every })
      } else {
        const next =
          typeof when.at === 'number' ? when.at : MOMENT.test(when.at) ? Date.parse(when.at) : NaN
        if (!Number.isFinite(next)) {
          throw new Error('at takes milliseconds since the epoch, or a time with its zone')
        }
        if (next < clock.now + MINUTE) throw new Error('at must be at least a minute from now')
        if (next > clock.now + YEAR) throw new Error('at must be within a year from now')
        schedules.set(name, { every: null, next })
      }
      return { name, .../** @type {object} */ (schedules.get(name)) }
    },
    'background.cancel': (name) => {
      need('background')
      return schedules.delete(scheduleName(name))
    },
    'background.list': () => {
      need('background')
      return { lastWoke, schedules: listed() }
    },
    'system.available': () => available,
    'system.notify': (notice) => {
      system('notify', 'system.notify')
      const o = optionsOf(notice, ['title', 'body', 'id', 'kind', 'onClick'], 'A notification')
      const title = text(o, 'title', 120)
      const body = optionalText(o, 'body', 500) ?? ''
      const id = optionalText(o, 'id', 64) ?? `notice-${nextNotice++}`
      const kind = optionalText(o, 'kind', 40)
      const { onClick } = o
      const kinds = (entry.slots ?? []).filter(
        (/** @type {any} */ item) => item.slot === 'notice.kind',
      )
      if (kind !== undefined && !kinds.some((/** @type {any} */ item) => item.id === kind)) {
        throw new Error(`${kind} is not a kind of notification in the manifest`)
      }
      const at = notices.findIndex((item) => item.id === id)
      if (at >= 0) notices.splice(at, 1)
      if (kind !== undefined && options.kindsOff?.includes(kind)) return { id, shown: false }
      notices.push({
        title,
        body,
        id,
        ...(kind === undefined ? {} : { kind }),
        ...(onClick === undefined ? {} : { onClick }),
      })
      return { id, shown: true }
    },
    'system.open': (target) => {
      system('open', 'system.open')
      const what = typeof target === 'string' ? addressOf(target) : target
      if (typeof what === 'object') {
        const place = optionsOf(what, ['project', 'path'], 'What to open')
        text(place, 'project', PATH_CHARS)
        const path = pathOf(place)
        checkRelative(path, false)
        if (segments(path, false).length === 0) throw new Error('path must name a file or folder')
      }
      const clicked = takeClick()
      if (!clicked && clock.now - actedAt > ACTION_MS) {
        throw new Error('Kettu opens something only for the user: call it after a click of theirs')
      }
      actedAt = -Infinity
      opened.push(typeof what === 'string' ? { kind: 'url', url: what } : { kind: 'file', ...what })
      return null
    },
    'system.clipboard.read': () => {
      system('clipboard', 'system.clipboard')
      return clipboard
    },
    'system.clipboard.write': (text) => {
      system('clipboard', 'system.clipboard')
      if (typeof text !== 'string' || text.length > CLIPBOARD_CHARS) {
        throw new Error(`It takes text of at most ${CLIPBOARD_CHARS} characters`)
      }
      clipboard = text
      return null
    },
    'system.shortcuts.register': (value) => {
      system('shortcuts', 'system.shortcuts')
      const shortcut = shortcutOf(value)
      if (options.takenShortcuts?.includes(shortcut)) {
        throw new Error(`${shortcut} is taken`)
      }
      shortcuts.add(shortcut)
      return shortcut
    },
    'system.shortcuts.unregister': (value) => {
      system('shortcuts', 'system.shortcuts')
      return shortcuts.delete(shortcutOf(value))
    },
    'plugins.call': async (plugin, fn, args) => {
      need('plugins.call')
      const name = String(plugin).trim().toLowerCase().replace(/^@/, '')
      if (!PLUGIN_NAME.test(name)) {
        throw new Error(
          'Name the plugin as "<publisher>/<name>", "github:<owner>/<repo>" or "local:<name>"',
        )
      }
      const other = options.plugins?.[name]
      if (!other) throw new Error(`${name} is not installed`)
      const run = Object.hasOwn(other, fn) ? other[fn] : undefined
      if (!run) throw new Error(`${name} offers no function ${JSON.stringify(fn)}`)
      return (await run(args ?? null)) ?? null
    },
  }

  return {
    api,
    notices,
    shortcuts,
    clipboard: () => clipboard,
    /** When the next wake is due; Infinity without one. */
    next: () => listed()[0]?.next ?? Infinity,
    /** Sends the wake that is due next. */
    async wake() {
      const due = listed()[0]
      if (!due) return
      const every = everyMs(due.every)
      if (every === null) schedules.delete(due.name)
      else schedules.set(due.name, { every: due.every, next: clock.now + every })
      lastWoke = clock.now
      await emit('background.wake', { name: due.name, due: due.next, missed: 0 })
    },
    /** The user clicks a notification the plugin showed. */
    async clickNotice(/** @type {string} */ id) {
      const notice = notices.find((item) => item.id === id)
      if (!notice) throw new Error(`No notification "${id}" shows`)
      if (notice.onClick === undefined) return
      actedAt = clock.now
      await emit('system.notificationClicked', { id, onClick: notice.onClick })
    },
    /** The user presses a combination the plugin holds. */
    async pressShortcut(/** @type {string} */ accelerator) {
      if (!shortcuts.has(accelerator)) throw new Error(`The plugin does not hold ${accelerator}`)
      actedAt = clock.now
      await emit('system.shortcut', { accelerator })
    },
  }
}
