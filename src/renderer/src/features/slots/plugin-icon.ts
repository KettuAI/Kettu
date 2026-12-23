// The icon of a plugin's entry as every part of the interface draws one: a list of shapes. The
// plugin's own drawing arrives as data, is checked again here since another computer's host may
// have sent it, and becomes a group of plain shapes in the text's colour.

import { createElement } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import { PuzzleIcon } from '@hugeicons/core-free-icons'
import type { PluginIcon, PluginSlotDecl } from '@shared/plugin-slots'
import { isPluginViewIcon } from '@shared/plugin-views'
import { readSvgIcon, type SvgIcon } from '@shared/svg-icon'
import { VIEW_ICONS } from '@renderer/features/plugin-views/icons'

/** The square Kettu's icons are drawn on. */
const SIDE = 24

const camel = (name: string): string =>
  name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())

function drawing({ viewBox, shapes }: SvgIcon): IconSvgElement {
  const [x, y, width, height] = viewBox.split(' ').map(Number) as [number, number, number, number]
  const scale = SIDE / Math.max(width, height)
  const left = (SIDE - width * scale) / 2 - x * scale
  const top = (SIDE - height * scale) / 2 - y * scale
  const children = shapes.map(({ tag, attrs }, i) =>
    createElement(tag, {
      key: i,
      // What draws the icon sets a line of its own around it, which a filled shape must not take.
      fill: 'currentColor',
      stroke: 'none',
      strokeWidth: 1,
      ...Object.fromEntries(Object.entries(attrs).map(([name, value]) => [camel(name), value])),
    }),
  )
  const group = { key: 'plugin', transform: `translate(${left} ${top}) scale(${scale})`, children }
  return [['g', group as unknown as Record<string, string>]]
}

const drawings = new WeakMap<object, IconSvgElement>()

/** An entry's icon; the generic one of plugins for an entry without one, or with one that is not. */
export function pluginIcon(icon: PluginIcon | undefined): IconSvgElement {
  if (icon === undefined) return PuzzleIcon
  if (isPluginViewIcon(icon)) return VIEW_ICONS[icon]
  const known = drawings.get(icon)
  if (known) return known
  const checked = readSvgIcon(icon)
  const drawn = checked ? drawing(checked) : PuzzleIcon
  drawings.set(icon, drawn)
  return drawn
}

/** An entry's icon where entries of every slot are listed: its own, its view's, or its slot's. */
export function slotIcon(
  { slot, icon }: Pick<PluginSlotDecl, 'slot' | 'icon'>,
  view?: PluginIcon,
): IconSvgElement {
  return pluginIcon(icon ?? view ?? (slot === 'notice.kind' ? 'bell' : undefined))
}
