// The lines plugins show in the slots that hold them: the row under the composer, a session's board,
// the menu bar's panel and the island. A script gives them when a window asks, and may set them at
// any time; the last word counts, in one session or everywhere. They are kept while the script is
// loaded.

import type { Locale } from '@shared/locale'
import {
  PLUGIN_ITEM_LIMITS as LIMITS,
  type PluginSlotItem,
  type PluginSlotItems,
} from '@shared/plugin-slot-content'
import type { PluginSlotId } from '@shared/plugin-slots'
import { PLUGIN_VIEW_ID } from '@shared/plugin-views'
import { Paced } from './paced'
import {
  array,
  bad,
  icon,
  optionalNumber,
  optionalText,
  parseParams,
  record,
  requiredText,
  set,
  tone,
  type Raw,
  type ViewCheck,
} from './view-data'

/** The windows hear of what one entry shows at most this often. */
const TELL_EVERY_MS = 250
/** The sessions what a plugin shows is kept for; another is asked for again when it is shown. */
const KEPT = 500

/** A text that means nothing once its end is cut off, so a longer one is refused. */
export function wholeText(o: Raw, key: string, path: string, max: number): string | undefined {
  const given = optionalText(o, key, path, max + 1)
  return given !== undefined && given.length > max
    ? bad(path === '' ? key : `${path}.${key}`, `has more than ${max} characters`)
    : given
}

/** A web page a click may open, as its address. */
export function webPage(o: Raw, path: string): string | undefined {
  const given = wholeText(o, 'url', path, LIMITS.url)
  if (given === undefined) return undefined
  const url = URL.canParse(given) ? new URL(given) : null
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    return bad(`${path}.url`, 'must be the whole address of a web page')
  }
  return url.href
}

/** The view a click opens. */
export function opened(o: Raw, path: string, check: ViewCheck): PluginSlotItem['open'] {
  if (o.open === undefined || o.open === null) return undefined
  const { view, params: given } = record(o.open, `${path}.open`)
  if (typeof view !== 'string' || !PLUGIN_VIEW_ID.test(view) || !check.views.has(view)) {
    return bad(`${path}.open.view`, 'is not a view of this plugin')
  }
  const params = parseParams(given, `${path}.open.params`)
  return Object.keys(params).length > 0 ? { view, params } : { view }
}

function parseItem(value: unknown, path: string, check: ViewCheck): PluginSlotItem {
  const o = record(value, path)
  const item: PluginSlotItem = {
    text: requiredText(o, 'text', path, LIMITS.text).replace(/\s+/g, ' ').trim(),
    ...tone(o),
    ...icon(o),
  }
  set(item, 'id', wholeText(o, 'id', path, LIMITS.id))
  set(item, 'detail', optionalText(o, 'detail', path, LIMITS.detail))
  set(item, 'value', optionalText(o, 'value', path, LIMITS.value))
  set(item, 'progress', optionalNumber(o, 'progress', path, 0, 100))
  set(item, 'open', opened(o, path, check))
  set(item, 'url', webPage(o, path))
  return item
}

/**
 * What a script says an entry shows: one line, several on a session's board, or nothing for null.
 */
export function parseItems(slot: PluginSlotId, value: unknown, check: ViewCheck): PluginSlotItem[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return [parseItem(value, 'item', check)]
  const max = slot === 'board.status' ? LIMITS.items : 1
  const items = array(value, 'items', max).map((item, i) => parseItem(item, `items[${i}]`, check))
  const ids = new Set(items.map((item, i) => item.id ?? i))
  return ids.size === items.length ? items : bad('items', 'has two of one id')
}

/** How soon to ask again; absent for never. */
export function parseRefresh(value: unknown): number | undefined {
  const { refreshLeast: least, refreshMost: most } = LIMITS
  return optionalNumber({ refreshSeconds: value }, 'refreshSeconds', '', least, most)
}

type Told = (
  pluginId: string,
  entryId: string,
  sessionId: string | null,
  /** Null for one that is not known any more, which `again` has a window ask for at once. */
  shows: PluginSlotItems | null,
  /** `locale` is the language of an answer, for the windows in that language alone. */
  more?: { again?: true; locale?: Locale },
) => void

interface Kept {
  entryId: string
  sessionId: string | null
  shows: PluginSlotItems
  /** The language the script was asked in and gave it for; absent for what it set by itself. */
  locale?: Locale
}

/**
 * Where an entry's lines are kept: what the script set for a session or everywhere, and beside it
 * what it answered in each language, in a session or in none.
 */
function placeKey(entryId: string, sessionId: string | null, locale?: Locale): string {
  return `${entryId}/${sessionId ?? ''}/${locale ?? ''}`
}

export class PluginItemBoard {
  private readonly byPlugin = new Map<string, Map<string, Kept>>()
  private readonly paced = new Paced(TELL_EVERY_MS)

  constructor(private readonly told: Told) {}

  /**
   * What an entry shows in a session or in none to an app in this language: what is known for that
   * place, else what was set everywhere.
   */
  get(
    pluginId: string,
    entryId: string,
    sessionId: string | null,
    locale?: Locale,
  ): PluginSlotItems | null {
    const kept = this.byPlugin.get(pluginId)
    const at = (session: string | null, language?: Locale) =>
      kept?.get(placeKey(entryId, session, language))?.shows
    const answered = locale && at(sessionId, locale)
    return answered ?? at(sessionId) ?? at(null) ?? null
  }

  /**
   * What a script says by itself, which apps in every language show. It takes the place of what was
   * answered before, in whatever language: in that session, or without one in all of them.
   */
  set(pluginId: string, entryId: string, sessionId: string | null, shows: PluginSlotItems): void {
    const kept = this.byPlugin.get(pluginId)
    let replaced = false
    for (const [key, old] of kept ?? []) {
      if (old.locale === undefined || old.entryId !== entryId) continue
      if (sessionId !== null && old.sessionId !== sessionId) continue
      kept?.delete(key)
      replaced = true
    }
    this.keep(pluginId, { entryId, sessionId, shows }, replaced)
  }

  /** What a script answered an app in this language, which only those in it show. */
  answered(
    pluginId: string,
    entryId: string,
    sessionId: string | null,
    locale: Locale,
    shows: PluginSlotItems,
  ): void {
    this.keep(pluginId, { entryId, sessionId, shows, locale }, false)
  }

  private keep(pluginId: string, next: Kept, replaced: boolean): void {
    const { entryId, sessionId, shows, locale } = next
    const kept = this.byPlugin.get(pluginId) ?? new Map<string, Kept>()
    this.byPlugin.set(pluginId, kept)
    const key = placeKey(entryId, sessionId, locale)
    const same = !replaced && JSON.stringify(kept.get(key)?.shows) === JSON.stringify(shows)
    kept.delete(key)
    kept.set(key, next)
    if (same) return
    for (const old of [...kept.keys()].slice(0, -KEPT)) kept.delete(old)
    this.paced.run(`${pluginId}/${key}`, () => {
      const now = this.get(pluginId, entryId, sessionId, locale)
      if (locale === undefined) this.told(pluginId, entryId, sessionId, now)
      else this.told(pluginId, entryId, sessionId, now, { locale })
    })
  }

  /** The host's language changed, which what an older app was answered was in: all ask again. */
  forgetAnswers(): void {
    for (const [pluginId, kept] of this.byPlugin) {
      for (const [key, { entryId, sessionId, locale }] of [...kept]) {
        if (locale === undefined) continue
        kept.delete(key)
        this.paced.forget(`${pluginId}/${key}`)
        this.told(pluginId, entryId, sessionId, null, { again: true })
      }
    }
  }

  /** Its script is gone, and what it showed with it. */
  clear(pluginId: string): void {
    const kept = this.byPlugin.get(pluginId)
    if (!kept) return
    this.byPlugin.delete(pluginId)
    for (const [key, { entryId, sessionId }] of kept) {
      this.paced.forget(`${pluginId}/${key}`)
      this.told(pluginId, entryId, sessionId, null)
    }
  }

  dispose(): void {
    this.paced.dispose()
  }
}
