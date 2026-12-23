// Which plugin's entry draws a call in a thread: only one of the plugin whose tool it was.

import { slotShows } from '@shared/plugin-slots'
import { pluginToolCallOf } from '@shared/plugin-tool-call'
import type { ThreadEntry } from '@shared/thread'
import { useSessionHost } from '@renderer/features/session/entries/session-host'
import type { PluginEntry } from './entry'
import { usePluginEntries } from './use-entries'

/** The entry that draws a call, null for a call of any tool but a plugin's own. */
export function useToolCard(sessionId: string, call: ThreadEntry): PluginEntry | null {
  const { hostId } = useSessionHost(sessionId)
  const entries = usePluginEntries('thread.tool-card', hostId)
  if (entries.length === 0 || call.kind !== 'tool') return null
  // The host checks the call against every plugin's tools before it gives the view anything.
  const owners = entries.flatMap(({ plugin: { surface }, source }) =>
    (source.decl.when?.tools ?? []).map((name) => ({
      pluginId: surface.pluginId,
      pluginName: surface.name,
      name,
    })),
  )
  const ran = pluginToolCallOf(call, owners)
  if (!ran) return null
  return (
    entries.find(
      ({ plugin: { surface }, source }) =>
        surface.pluginId === ran.pluginId &&
        surface.missing.length === 0 &&
        slotShows(source.decl, { tools: ran.tool }),
    ) ?? null
  )
}
