// Every event a plugin's script may listen to, with the permission it needs: null for one that
// comes with something its manifest declares, or that is about the plugin itself.

import { PLUGIN_QUOTA_EVENTS } from './external-quotas'
import { PLUGIN_WAKE_EVENT } from './plugin-background'
import { PLUGIN_BOT_CHANNEL_EVENTS, PLUGIN_WS_EVENTS } from './plugin-bot-channels'
import { PLUGIN_CHANNEL_EVENT } from './plugin-channels'
import { PLUGIN_MEMORY_EVENTS } from './plugin-memory'
import { PLUGIN_NATIVE_EVENTS } from './plugin-native'
import { PLUGIN_REF_EVENTS } from './plugin-refs'
import { PLUGIN_REMOTE_MESSAGE_EVENT } from './plugin-remote'
import { PLUGIN_SLOT_EVENTS } from './plugin-slot-content'
import { PLUGIN_SYNC_EVENTS } from './plugin-sync'
import { NOTIFICATION_CLICKED_EVENT, SHORTCUT_EVENT } from './plugin-system'
import { PLUGIN_VIEW_EVENTS } from './plugin-views'
import { PLUGIN_HOOK_EVENTS } from './plugins'

/** The events delivered to the plugins that are loaded, each as its call's value changes. */
export const PLUGIN_EVENTS = ['app.locale', 'app.colorMode', 'settings.changed'] as const

/** What happens to the files, programs and repositories a loaded plugin may see. */
export const PLUGIN_COMPUTER_EVENTS = {
  'files.changed': 'files.read',
  'process.output': 'process.run',
  'process.exit': 'process.run',
  'git.changed': 'git.read',
} as const

/** A request to one of the plugin's own listeners, which its script answers. */
export const PLUGIN_REQUEST_EVENT = 'network.request'
/** Text of an answer `models.ask` streams, as the model writes it. */
export const PLUGIN_MODEL_DELTA_EVENT = 'models.delta'

/** `network` stands for any permission of the network, and of a list any one will do. */
type EventPermission = string | readonly string[] | null

function all(names: readonly string[], permission: EventPermission): [string, EventPermission][] {
  return names.map((name) => [name, permission])
}

export const PLUGIN_EVENT_PERMISSIONS: Readonly<Record<string, EventPermission>> =
  Object.fromEntries([
    ...all(PLUGIN_EVENTS, null),
    ...all(PLUGIN_VIEW_EVENTS, null),
    ...all(Object.values(PLUGIN_SLOT_EVENTS), null),
    ...PLUGIN_REF_EVENTS.map((name): [string, EventPermission] => [
      name,
      name.startsWith('mention.') ? 'prompt.attach' : null,
    ]),
    [PLUGIN_CHANNEL_EVENT, null],
    ...all(Object.values(PLUGIN_BOT_CHANNEL_EVENTS), 'bots.bridge'),
    ...all(Object.values(PLUGIN_WS_EVENTS), 'network'),
    [PLUGIN_REQUEST_EVENT, 'network.listen'],
    [PLUGIN_MODEL_DELTA_EVENT, 'models.ask'],
    [PLUGIN_REMOTE_MESSAGE_EVENT, 'remote.stream'],
    ...all(Object.values(PLUGIN_SYNC_EVENTS), null),
    ...all(Object.values(PLUGIN_MEMORY_EVENTS), null),
    ...all(Object.values(PLUGIN_QUOTA_EVENTS), null),
    [PLUGIN_WAKE_EVENT, 'background'],
    [NOTIFICATION_CLICKED_EVENT, 'system.notify'],
    [SHORTCUT_EVENT, 'system.shortcuts'],
    ...Object.entries(PLUGIN_HOOK_EVENTS),
    ...Object.entries(PLUGIN_COMPUTER_EVENTS),
    ...Object.entries(PLUGIN_NATIVE_EVENTS),
  ])
