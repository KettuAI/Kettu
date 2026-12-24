// Which Bot channels a waiting update of a plugin can send messages of the Bot's own with.

import type { PluginAvailableUpdate, PluginContents, PluginHeldUpdate } from '@shared/plugins'

type Update = Pick<PluginAvailableUpdate, 'sends'>

/** What to keep of a newer version's contents with the update. */
export function updateSendsOf(contents: Pick<PluginContents, 'botChannels'>): Update {
  const sends = (contents.botChannels ?? [])
    .filter((channel) => channel.capabilities?.proactiveSend === true)
    .map((channel) => channel.id)
  return sends.length > 0 ? { sends } : {}
}

/** The same, from a stored update. */
export function storedUpdateSends(value: unknown): Update {
  if (!Array.isArray(value)) return {}
  const sends = value.filter((id): id is string => typeof id === 'string').slice(0, 50)
  return sends.length > 0 ? { sends } : {}
}

/** Whether an update that waits sends on this channel. */
export function updateSends(
  record: { held: PluginHeldUpdate | null; availableUpdate?: PluginAvailableUpdate | null },
  channelId: string,
): boolean {
  return (record.held ?? record.availableUpdate)?.sends?.includes(channelId) === true
}
