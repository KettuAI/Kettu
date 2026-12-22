// One entry of a slot, the same whether Kettu or a plugin put it there.

import type { IconSvgElement } from '@hugeicons/react'
import type { PluginSurface } from '@renderer/stores/plugin-surfaces'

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
}
