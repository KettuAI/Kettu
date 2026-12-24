// The lines plugins show in the slots that hold them: the row under the composer, a session's board,
// the menu bar's panel and the island. A script gives them when a window asks, and may set them at
// any time; the last word counts, in one session or everywhere. They are kept while the script is
// loaded.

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
  again?: true,
) => void

interface Kept {
  shows: PluginSlotItems
  /** The script gave it when it was asked, and may give another now. */
  answered: boolean
}

/**
 * Where an entry's lines are kept: for a session, for everywhere, or, as an answer to being asked
 * without a session, for no session alone.
 */
function placeKey(entryId: string, sessionId: string | null, answered: boolean): string {
  return sessionId === null && !answered ? entryId : `${entryId}/${sessionId ?? ''}`
}

function placeOf(key: string): { entryId: string; sessionId: string | null } {
  const [entryId = '', sessionId = ''] = key.split('/')
  return { entryId, sessionId: sessionId || null }
}

export class PluginItemBoard {
  private readonly byPlugin = new Map<string, Map<string, Kept>>()
  private readonly paced = new Paced(TELL_EVERY_MS)

  constructor(private readonly told: Told) {}

  /** What an entry shows in a session or in none: its own lines, else what was set everywhere. */
  get(pluginId: string, entryId: string, sessionId: string | null): PluginSlotItems | null {
    const kept = this.byPlugin.get(pluginId)
    const own = kept?.get(placeKey(entryId, sessionId, true))
    return (own ?? kept?.get(entryId))?.shows ?? null
  }

  set(
    pluginId: string,
    entryId: string,
    sessionId: string | null,
    shows: PluginSlotItems,
    answered = false,
  ): void {
    const kept = this.byPlugin.get(pluginId) ?? new Map<string, Kept>()
    this.byPlugin.set(pluginId, kept)
    const key = placeKey(entryId, sessionId, answered)
    // What is set everywhere takes the place of what was answered without a session.
    const replaced = key === entryId && kept.delete(placeKey(entryId, null, true))
    const same = !replaced && JSON.stringify(kept.get(key)?.shows) === JSON.stringify(shows)
    kept.delete(key)
    kept.set(key, { shows, answered })
    if (same) return
    for (const old of [...kept.keys()].slice(0, -KEPT)) kept.delete(old)
    this.paced.run(`${pluginId}/${key}`, () =>
      this.told(pluginId, entryId, sessionId, this.get(pluginId, entryId, sessionId)),
    )
  }

  /** The language changed: what scripts answered was in the one before. */
  forgetAnswers(): void {
    for (const [pluginId, kept] of this.byPlugin) {
      for (const [key, { answered }] of [...kept]) {
        if (!answered) continue
        kept.delete(key)
        const { entryId, sessionId } = placeOf(key)
        this.paced.forget(`${pluginId}/${key}`)
        this.told(pluginId, entryId, sessionId, null, true)
      }
    }
  }

  /** Its script is gone, and what it showed with it. */
  clear(pluginId: string): void {
    const kept = this.byPlugin.get(pluginId)
    if (!kept) return
    this.byPlugin.delete(pluginId)
    for (const key of kept.keys()) {
      const { entryId, sessionId } = placeOf(key)
      this.paced.forget(`${pluginId}/${key}`)
      this.told(pluginId, entryId, sessionId, null)
    }
  }

  dispose(): void {
    this.paced.dispose()
  }
}
