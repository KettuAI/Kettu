// A plugin's page in the main area: one of its views on its own, opened from the sidebar, from
// Search or by the plugin itself as the answer to a click.

import type { PluginViewParams } from '@shared/plugin-views'
import { guardViewChange, useViewStore, type MainView } from './view'

export type PluginPageView = Extract<MainView, { kind: 'plugin-page' }>

export interface PluginPageTarget {
  /** The host the plugin is on, null being this computer. */
  hostId: string | null
  pluginId: string
  viewId: string
  params?: PluginViewParams
}

export function openPluginMain({ hostId, pluginId, viewId, params }: PluginPageTarget): void {
  const main: PluginPageView = {
    kind: 'plugin-page',
    hostId,
    pluginId,
    viewId,
    ...(params && Object.keys(params).length > 0 ? { params } : {}),
  }
  const before = useViewStore.getState().main
  const same = before.kind === 'plugin-page' && JSON.stringify(before) === JSON.stringify(main)
  guardViewChange(
    () =>
      useViewStore.setState((s) => ({
        ...(same ? {} : { main }),
        settings: { ...s.settings, open: false },
      })),
    { leavesMain: !same },
  )
}
