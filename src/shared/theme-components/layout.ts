// A theme's `layout`: what a group shows, in which order and where it sits. Only a default: an
// arrangement the user made wins over it.

export interface ThemeComponentLayout {
  at?: string
  show?: boolean
  order?: readonly string[]
  hide?: readonly string[]
  /** Entries that show only while the pointer or the keyboard is on their row. */
  hover?: readonly string[]
}
export type ThemeLayout = Readonly<Record<string, ThemeComponentLayout>>

const NAME = /^[A-Za-z0-9][\w.:/@-]{0,127}$/
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Reads `layout`; what does not read is left out and named through `ignore`. */
export function parseThemeLayout(value: unknown, ignore: (path: string) => void): ThemeLayout {
  const layout: Record<string, ThemeComponentLayout> = {}
  if (!isRecord(value)) {
    ignore('layout')
    return layout
  }
  for (const [id, raw] of Object.entries(value)) {
    if (!NAME.test(id) || !isRecord(raw)) {
      ignore(`layout.${id}`)
      continue
    }
    const entry: ThemeComponentLayout = {}
    for (const [key, setting] of Object.entries(raw)) {
      if (key === 'at' && typeof setting === 'string' && NAME.test(setting)) entry.at = setting
      else if (key === 'show' && typeof setting === 'boolean') entry.show = setting
      else if (
        (key === 'order' || key === 'hide' || key === 'hover') &&
        Array.isArray(setting) &&
        setting.every((item): item is string => typeof item === 'string' && NAME.test(item))
      ) {
        entry[key] = [...new Set(setting)]
      } else ignore(`layout.${id}.${key}`)
    }
    if (Object.keys(entry).length > 0) layout[id] = entry
  }
  return layout
}

/** `items` in the theme's order with what it hides left out; the rest keep their order after it. */
export function arrange<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  layout: ThemeComponentLayout | undefined,
): readonly T[] {
  if (!layout?.order && !layout?.hide) return items
  const hidden = new Set(layout.hide)
  const shown = items.filter((item) => !hidden.has(idOf(item)))
  if (!layout.order) return shown
  const place = new Map(layout.order.map((id, index) => [id, index]))
  const last = place.size
  return shown
    .map((item, index) => ({ item, index, at: place.get(idOf(item)) ?? last }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
    .map(({ item }) => item)
}
