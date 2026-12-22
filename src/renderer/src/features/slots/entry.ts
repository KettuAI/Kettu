// One entry of a slot, the same whether Kettu or a plugin put it there.

import type { IconSvgElement } from '@hugeicons/react'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import { languageText, surfaceTitle } from '@renderer/features/plugin-views/plugin-text'
import type { PluginSlotSource, PluginSurface } from '@renderer/stores/plugin-surfaces'
import { setEntryShown, sourceKey } from './choices'
import { pluginIcon } from './plugin-icon'

/** The plugin an entry comes from, on the computer it opens on. */
export interface SlotPlugin {
  /** The host it is on, null being this computer. */
  hostId: string | null
  /** The plugin's own name, in the language shown. */
  title: string
  surface: PluginSurface
}

export interface SlotEntry {
  /** The same on every computer, for the order and the choices a user makes. */
  key: string
  id: string
  label: string
  icon: IconSvgElement
  /** What it does, where there is room for a line. */
  description?: string
  open: () => void
  /** It works right now. */
  live?: boolean
  /** Whose it is, for a list that names each one's origin. */
  group?: string
  /** Null for one of Kettu's own. */
  plugin: SlotPlugin | null
  /** Takes it out of the place it is in; only for one the user may take away there. */
  hide?: () => void
}

/** A plugin's entry before it is known what a click on it does. */
export interface PluginEntry extends Omit<SlotEntry, 'open'> {
  key: PluginSlotKey
  plugin: SlotPlugin
  source: PluginSlotSource
  hide: () => void
}

export function pluginEntry(
  source: PluginSlotSource,
  hostId: string | null,
  locale: string,
): PluginEntry {
  const { decl, plugin: surface } = source
  const title = surfaceTitle(surface, locale)
  const view = surface.views.find((item) => item.id === decl.view)
  return {
    key: sourceKey(source),
    id: decl.id,
    label: languageText(decl.title, locale),
    icon: pluginIcon(decl.icon ?? view?.icon),
    ...(decl.description ? { description: languageText(decl.description, locale) } : {}),
    group: title,
    plugin: { hostId, title, surface },
    source,
    hide: () => setEntryShown(source, false),
  }
}
