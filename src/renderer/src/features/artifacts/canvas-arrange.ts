// Renderer-side helpers for arranging frames on a canvas page: preset definitions with icons,
// dropdown menu items, and imperative snap-guide rendering.

import {
  AspectRatioIcon,
  ComputerIcon,
  SmartPhone01Icon,
  Tablet01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import type { SnapGuide } from '@shared/space-geometry'
import type { MenuItem } from '@renderer/components/affect/app-shell'

export {
  buildAddFrameOp,
  buildDeleteOps,
  buildFramePropOps,
  buildMoveOps,
  buildTidyOps,
  FRAME_COL_GAP,
  FRAME_ROW_GAP,
  FRAME_ROW_THRESHOLD,
  nextFrameName,
  splitDeletableFrames,
  type FramePropPatch,
  type TidyPlan,
} from '@shared/canvas-arrange'

/** Snap tolerance on screen, in CSS pixels; divided by zoom for canvas coordinates. */
export const SNAP_SCREEN_PX = 7
/** Keyboard arrow nudge step in canvas pixels. */
export const NUDGE_PX = 8
/** Keyboard Shift+arrow nudge step in canvas pixels. */
export const NUDGE_SHIFT_PX = 80

export type FramePresetId = 'desktop' | 'phone' | 'tablet' | 'wide'

export interface FramePreset {
  id: FramePresetId
  width: number
  height: number
  icon: IconSvgElement
}

/** Common frame sizes offered by Add frame. */
export const FRAME_PRESETS: readonly FramePreset[] = [
  { id: 'desktop', width: 1440, height: 900, icon: ComputerIcon },
  { id: 'phone', width: 402, height: 874, icon: SmartPhone01Icon },
  { id: 'tablet', width: 1024, height: 768, icon: Tablet01Icon },
  { id: 'wide', width: 1280, height: 720, icon: AspectRatioIcon },
]

export function formatPresetSize(preset: Pick<FramePreset, 'width' | 'height'>): string {
  return `${preset.width} × ${preset.height}`
}

/** Menu items for adding a new empty frame at one of the common sizes. */
export function addFrameMenuItems(
  t: TFunction<'artifacts'>,
  onAdd: (preset: FramePreset) => void,
): MenuItem[] {
  return FRAME_PRESETS.map((preset) => ({
    label: t(`canvas.presets.${preset.id}`),
    value: formatPresetSize(preset),
    icon: preset.icon,
    onSelect: () => onAdd(preset),
  }))
}

/** Imperatively updates snap-guide lines so dragging never triggers React re-renders. */
export function renderGuides(host: HTMLElement | null, guides: readonly SnapGuide[]): void {
  if (!host) return
  while (host.children.length > guides.length) host.lastElementChild?.remove()
  for (let i = 0; i < guides.length; i++) {
    const g = guides[i]!
    let el = host.children[i] as HTMLElement | undefined
    if (!el) {
      el = document.createElement('div')
      el.className = 'k-ce-guide'
      host.appendChild(el)
    }
    el.dataset.axis = g.axis
    if (g.axis === 'x') {
      el.style.left = `${g.at}px`
      el.style.top = `${g.from}px`
      el.style.height = `${Math.max(0, g.to - g.from)}px`
      el.style.width = ''
    } else {
      el.style.top = `${g.at}px`
      el.style.left = `${g.from}px`
      el.style.width = `${Math.max(0, g.to - g.from)}px`
      el.style.height = ''
    }
  }
}
