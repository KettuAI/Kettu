// The icon buttons of the title row as a theme arranges and draws them.

import { createElement, type ComponentProps, type ReactElement } from 'react'
import { isPluginSlotKey } from '@shared/plugin-slot-key'
import {
  DEFAULT_TOOLBAR_HIDDEN,
  DEFAULT_TOOLBAR_LEFT,
  DEFAULT_TOOLBAR_RIGHT,
  type ToolbarHideableItem,
} from '@shared/settings'
import type { ComponentData } from '@shared/theme-components/catalog'
import { arrange } from '@shared/theme-components/layout'
import type { ActivityBucket } from '@renderer/features/sidebar/activity-sessions'
import { useToolbarEntries } from '@renderer/features/slots/toolbar-slot'
import type { ThemedPart } from '@renderer/features/theme-components/active'
import { useThemeComponent, useThemeLayout } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import { useSettingsStore } from '@renderer/stores/settings'
import { visibleToolbarItems } from './toolbar-model'

export type WindowAction = Pick<ComponentData<'window.actions'>, 'id' | 'place' | 'label'> &
  Partial<Pick<ComponentData<'window.actions'>, 'pressed' | 'disabled' | 'mark'>>

/** What Activity's dot says, as a mark of `window.actions`. */
export function actionMark(tone: ActivityBucket | null): string | undefined {
  if (!tone) return undefined
  if (tone === 'waiting' || tone === 'interrupted') return 'needs'
  return tone === 'completed' ? 'news' : 'running'
}

/** Gives a button as the theme draws it, or as it is while the theme has no template for it. */
export function useWindowAction() {
  const of = useThemeComponent('window.actions')
  const hover = useThemeLayout('window.actions')?.hover
  return (
    button: ReactElement<ComponentProps<'button'>>,
    { pressed = false, disabled = false, ...action }: WindowAction,
    icon: ThemedPart,
  ): { button: ReactElement; 'data-theme-hover': string | undefined } => ({
    button: of
      ? createElement(ThemedControl<'window.actions'>, {
          of,
          control: button,
          keep: 'app-region-no-drag',
          data: { ...action, pressed, disabled },
          parts: { icon },
        })
      : button,
    'data-theme-hover': hover?.includes(action.id) ? '' : undefined,
  })
}

/** Whether a list still has Kettu's buttons as it comes, whatever a plugin's button stands between. */
const same = (now: readonly ToolbarHideableItem[], b: readonly ToolbarHideableItem[]): boolean => {
  const a = now.filter((item) => !isPluginSlotKey(item))
  return a.length === b.length && a.every((item, i) => item === b[i])
}

/**
 * The toolbar's buttons on each side. While the user has not touched them, the theme's order holds,
 * and what it names shows even where Kettu hides it at first.
 */
export function useToolbarItems(): ReturnType<typeof visibleToolbarItems> {
  const toolbarLeft = useSettingsStore((s) => s.settings.appearance.toolbarLeft)
  const toolbarRight = useSettingsStore((s) => s.settings.appearance.toolbarRight)
  const toolbarHidden = useSettingsStore((s) => s.settings.appearance.toolbarHidden)
  const plugins = useToolbarEntries()
  const layout = useThemeLayout('window.actions')
  const untouched =
    same(toolbarLeft, DEFAULT_TOOLBAR_LEFT) &&
    same(toolbarRight, DEFAULT_TOOLBAR_RIGHT) &&
    same(toolbarHidden, DEFAULT_TOOLBAR_HIDDEN)
  if (!layout || !untouched) {
    return visibleToolbarItems({ toolbarLeft, toolbarRight, toolbarHidden }, plugins)
  }
  const asked = toolbarHidden.filter((item) => !layout.order?.includes(item))
  const hidden = [...asked, ...((layout.hide ?? []) as ToolbarHideableItem[])]
  const { left, right, showHistory } = visibleToolbarItems(
    { toolbarLeft, toolbarRight, toolbarHidden: hidden },
    plugins,
  )
  const order = { order: layout.order }
  return {
    left: [...arrange(left, (item) => item, order)],
    right: [...arrange(right, (item) => item, order)],
    showHistory,
  }
}
