import type { PluginListContent } from '@shared/plugin-views'
import { ListRows } from './list-rows'
import { FootActions } from './parts'
import type { ActionHandle } from './use-plugin-view'

/** A view that is a list: its rows and the buttons at its foot. */
export function ListBody({ view, handle }: { view: PluginListContent; handle: ActionHandle }) {
  return (
    <>
      <ListRows
        rows={view.rows}
        groups={view.groups}
        truncated={view.truncated}
        empty={view.empty}
        handle={handle}
      />
      <FootActions actions={view.actions} handle={handle} />
    </>
  )
}
