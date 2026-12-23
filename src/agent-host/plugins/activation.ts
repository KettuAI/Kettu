// What wakes a plugin's script: each thing its package declares that Kettu may ask it for.

import { BACKGROUND_TRIGGER } from '@shared/plugin-background'
import { PROVIDES_TRIGGER } from '@shared/plugin-names'
import { NATIVE_START_TRIGGER } from '@shared/plugin-native'
import { NOTIFICATION_TRIGGER } from '@shared/plugin-system'
import { quotaSourceTrigger } from '@shared/external-quotas'
import { botChannelTrigger } from '@shared/plugin-bot-channels'
import { channelTrigger } from '@shared/plugin-channels'
import { memoryBackendTrigger } from '@shared/plugin-memory'
import { linkTrigger, mentionTrigger } from '@shared/plugin-refs'
import { PLUGIN_REMOTE_MESSAGE_EVENT } from '@shared/plugin-remote'
import { slotTrigger } from '@shared/plugin-slots'
import { syncBackendTrigger } from '@shared/plugin-sync'
import { actionTrigger, viewTrigger } from '@shared/plugin-views'
import { toolTrigger, type PluginContents } from '@shared/plugins'

export function activationOf(contents: PluginContents): string[] {
  const { permissions } = contents
  return [
    ...contents.events,
    ...contents.views.map((view) => viewTrigger(view.id)),
    ...contents.mentions.map((source) => mentionTrigger(source.id)),
    ...contents.links.map((link) => linkTrigger(link.id)),
    ...(permissions.includes('tools') ? contents.tools.map((tool) => toolTrigger(tool.name)) : []),
    ...(contents.actions ?? []).map((action) => actionTrigger(action.id)),
    ...(contents.slots ?? []).map((entry) => slotTrigger(entry.id)),
    ...(contents.channels ?? []).map((channel) => channelTrigger(channel.id)),
    ...(permissions.includes('bots.bridge')
      ? (contents.botChannels ?? []).map((channel) => botChannelTrigger(channel.id))
      : []),
    ...(contents.syncBackend ? [syncBackendTrigger(contents.syncBackend.id)] : []),
    ...(contents.memoryBackend ? [memoryBackendTrigger(contents.memoryBackend.id)] : []),
    ...(contents.quotaSource ? [quotaSourceTrigger(contents.quotaSource.id)] : []),
    ...(permissions.includes('remote.stream') ? [PLUGIN_REMOTE_MESSAGE_EVENT] : []),
    ...(permissions.includes('background') ? [BACKGROUND_TRIGGER] : []),
    ...(contents.provides ? [PROVIDES_TRIGGER] : []),
    ...(contents.programs ? [NATIVE_START_TRIGGER] : []),
    ...(permissions.includes('system.notify') ? [NOTIFICATION_TRIGGER] : []),
  ]
}
