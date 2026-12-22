import { useEffect, type RefObject } from 'react'
import { attachGlideFill, type GlideFillOptions } from '@renderer/lib/glide-fill'

/** The rows of a Settings section list, which Bot settings' page list shares. */
export const SETTINGS_NAV_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    // Fade the fill out over the host scope heading, picker trigger, and open dropdown menu.
    if (target.closest('.kettu-settings__scope')) return null
    const row = target.closest('.ui-as-side__item')
    if (row) return row
    // Hold steady across inter-row gaps and group dividers; fade out in trailing space or gutter.
    return target.closest('.kettu-settings__groups') ? undefined : null
  },
  // Only the active row paints its own fill; focused rows draw an outline with no background.
  ownsFill: (row) => row.matches('[aria-current="page"]'),
}

/**
 * One hover fill for the Settings section list, gliding between its rows as the pointer moves
 * and the list scrolls; disabled on touch or phone layouts.
 */
export function useSettingsNavGlide(list: RefObject<HTMLElement | null>, enabled = true): void {
  useEffect(() => {
    const scroller = list.current
    if (!enabled || !scroller || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
      return
    }
    return attachGlideFill(scroller, SETTINGS_NAV_GLIDE)
  }, [list, enabled])
}
