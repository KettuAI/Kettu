// The view itself in an entry's spot, or the way to set its plugin up. It loads with the first one
// drawn, since the views and their Markdown are most of what a start would otherwise read for them.

import { useMemo } from 'react'
import type { PluginViewPlace } from '@shared/plugin-views'
import { PluginSetUp } from '@renderer/features/plugin-views/plugin-pane'
import { PluginView } from '@renderer/features/plugin-views/plugin-view'
import { hostAt, type HostRequest } from '@renderer/lib/host'
import type { SlotPlugin } from './entry'

export default function SlotBody({
  plugin: { hostId, surface },
  viewId,
  place,
  revision,
  fit,
}: {
  plugin: SlotPlugin
  viewId: string
  place: PluginViewPlace
  revision: string
  /** The spot is as tall as what it shows, up to its limit. */
  fit: boolean
}) {
  const request = useMemo<HostRequest>(
    () => (method, given) => hostAt(hostId, method, given),
    [hostId],
  )
  if (surface.missing.length > 0) {
    return <PluginSetUp surface={surface} viewId={viewId} hostId={hostId} />
  }
  return (
    <PluginView
      request={request}
      hostId={hostId}
      pluginId={surface.pluginId}
      viewId={viewId}
      place={place}
      revision={revision}
      fit={fit}
    />
  )
}
