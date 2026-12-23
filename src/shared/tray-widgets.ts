// The menu bar panel's customizable 4-column widgets: their kinds, allowed sizes, defaults,
// presets, and validation helpers shared across main, preload and renderer. A plugin's tile stands
// among them under the name of its entry, once the user put it there.

import { isPluginSlotKey, type PluginSlotKey } from './plugin-slot-key'

export const TRAY_WIDGET_KINDS = [
  'new-session',
  'open-kettu',
  'pages',
  'remote',
  'island',
  'sound',
  'prevent-sleep',
  'theme',
  'usage',
  'limits',
  'routines',
] as const

export type KettuTrayWidgetKind = (typeof TRAY_WIDGET_KINDS)[number]
export type TrayWidgetKind = KettuTrayWidgetKind | PluginSlotKey

export const TRAY_WIDGET_SIZES = ['1x1', '2x1', '4x1', '2x2', '4x2', '4x2-bars'] as const

export type TrayWidgetSize = (typeof TRAY_WIDGET_SIZES)[number]

export interface TrayWidgetItem {
  kind: TrayWidgetKind
  size: TrayWidgetSize
}

export interface TrayWidgetMeta {
  kind: TrayWidgetKind
  group: 'action' | 'switch' | 'data' | 'plugin'
  sizes: readonly TrayWidgetSize[]
  defaultSize: TrayWidgetSize
}

/** Allowed sizes and default size for every widget kind in the menu bar panel. */
export const TRAY_WIDGET_CATALOG: readonly (TrayWidgetMeta & { kind: KettuTrayWidgetKind })[] = [
  { kind: 'new-session', group: 'action', sizes: ['4x1', '2x1', '1x1'], defaultSize: '4x1' },
  { kind: 'open-kettu', group: 'action', sizes: ['2x1', '1x1'], defaultSize: '2x1' },
  { kind: 'pages', group: 'action', sizes: ['4x1'], defaultSize: '4x1' },
  { kind: 'remote', group: 'switch', sizes: ['2x1', '1x1'], defaultSize: '2x1' },
  { kind: 'island', group: 'switch', sizes: ['1x1', '2x1'], defaultSize: '1x1' },
  { kind: 'sound', group: 'switch', sizes: ['1x1', '2x1'], defaultSize: '1x1' },
  { kind: 'prevent-sleep', group: 'switch', sizes: ['2x1', '1x1'], defaultSize: '2x1' },
  { kind: 'theme', group: 'switch', sizes: ['1x1', '2x1'], defaultSize: '1x1' },
  { kind: 'usage', group: 'data', sizes: ['4x2', '2x2', '4x1'], defaultSize: '4x2' },
  { kind: 'limits', group: 'data', sizes: ['4x2', '4x2-bars', '4x1'], defaultSize: '4x2' },
  { kind: 'routines', group: 'data', sizes: ['4x1', '2x1'], defaultSize: '4x1' },
]

const CATALOG_BY_KIND = new Map<TrayWidgetKind, TrayWidgetMeta>(
  TRAY_WIDGET_CATALOG.map((meta) => [meta.kind, meta]),
)

/** A tile of any plugin: one line, or the whole width for a longer one. */
export function pluginWidgetMeta(kind: PluginSlotKey): TrayWidgetMeta {
  return { kind, group: 'plugin', sizes: ['2x1', '4x1'], defaultSize: '2x1' }
}

export function widgetMetaOf(kind: TrayWidgetKind): TrayWidgetMeta {
  return isPluginSlotKey(kind) ? pluginWidgetMeta(kind) : CATALOG_BY_KIND.get(kind)!
}

export type TrayPresetId = 'balanced' | 'compact' | 'power'

export const TRAY_WIDGET_PRESETS: Record<TrayPresetId, readonly TrayWidgetItem[]> = {
  balanced: [
    { kind: 'new-session', size: '4x1' },
    { kind: 'remote', size: '2x1' },
    { kind: 'island', size: '1x1' },
    { kind: 'sound', size: '1x1' },
    { kind: 'usage', size: '4x2' },
    { kind: 'limits', size: '4x2' },
  ],
  compact: [
    { kind: 'new-session', size: '4x1' },
    { kind: 'remote', size: '2x1' },
    { kind: 'usage', size: '2x2' },
    { kind: 'island', size: '1x1' },
    { kind: 'sound', size: '1x1' },
    { kind: 'limits', size: '4x1' },
  ],
  power: [
    { kind: 'new-session', size: '2x1' },
    { kind: 'remote', size: '2x1' },
    { kind: 'island', size: '1x1' },
    { kind: 'sound', size: '1x1' },
    { kind: 'prevent-sleep', size: '2x1' },
    { kind: 'routines', size: '4x1' },
    { kind: 'usage', size: '4x1' },
    { kind: 'limits', size: '4x2-bars' },
  ],
}

export const DEFAULT_TRAY_WIDGETS: readonly TrayWidgetItem[] = TRAY_WIDGET_PRESETS.balanced

export function cloneTrayWidgets(items: readonly TrayWidgetItem[]): TrayWidgetItem[] {
  return items.map((item) => ({ kind: item.kind, size: item.size }))
}

export function isTrayWidgetKind(value: unknown): value is TrayWidgetKind {
  return (
    (typeof value === 'string' && CATALOG_BY_KIND.has(value as KettuTrayWidgetKind)) ||
    isPluginSlotKey(value)
  )
}

export function isTrayWidgetItem(value: unknown): value is TrayWidgetItem {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 2) return false
  if (!isTrayWidgetKind(record.kind)) return false
  const meta = widgetMetaOf(record.kind)
  return typeof record.size === 'string' && (meta.sizes as readonly string[]).includes(record.size)
}

/** Strict check for IPC and settings patches: each widget kind appears at most once. */
export function isTrayWidgetList(value: unknown): value is TrayWidgetItem[] {
  if (!Array.isArray(value)) return false
  const seen = new Set<TrayWidgetKind>()
  for (const entry of value) {
    if (!isTrayWidgetItem(entry) || seen.has(entry.kind)) return false
    seen.add(entry.kind)
  }
  return true
}

/**
 * Lenient reader for stored settings files: drops unknown widget kinds or duplicates so a file
 * written by a newer build stays usable, falling back to `DEFAULT_TRAY_WIDGETS` when invalid.
 */
export function readTrayWidgets(value: unknown): TrayWidgetItem[] {
  if (!Array.isArray(value)) return cloneTrayWidgets(DEFAULT_TRAY_WIDGETS)
  const seen = new Set<TrayWidgetKind>()
  const out: TrayWidgetItem[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    if (!isTrayWidgetKind(record.kind) || seen.has(record.kind)) continue
    const meta = widgetMetaOf(record.kind)
    const size =
      typeof record.size === 'string' && (meta.sizes as readonly string[]).includes(record.size)
        ? (record.size as TrayWidgetSize)
        : meta.defaultSize
    seen.add(record.kind)
    out.push({ kind: record.kind, size })
  }
  return out
}

/** Returns the matching preset id if `items` equals one of the built-in presets, else null. */
export function matchingTrayPreset(items: readonly TrayWidgetItem[]): TrayPresetId | null {
  for (const id of ['balanced', 'compact', 'power'] as const) {
    const preset = TRAY_WIDGET_PRESETS[id]
    if (
      preset.length === items.length &&
      preset.every((p, i) => p.kind === items[i]?.kind && p.size === items[i]?.size)
    ) {
      return id
    }
  }
  return null
}
