// The host's answers to the calls about groups of Bots and pinned ones.

import type { BotGroups } from '../bots/bot-groups'
import type { Handlers } from '../rpc'

type BotGroupMethod =
  | 'bots.groups'
  | 'bots.createGroup'
  | 'bots.renameGroup'
  | 'bots.deleteGroup'
  | 'bots.reorderGroups'
  | 'bots.setGroup'
  | 'bots.pin'
  | 'bots.pinGroup'

export function botGroupHandlers(groups: BotGroups): Pick<Handlers, BotGroupMethod> {
  return {
    'bots.groups': () => groups.list(),
    'bots.createGroup': ({ name, botIds }) => groups.create(name, botIds),
    'bots.renameGroup': ({ id, name }) => groups.rename(id, name),
    'bots.deleteGroup': ({ id }) => groups.delete(id),
    'bots.reorderGroups': ({ ids }) => groups.reorder(ids),
    'bots.setGroup': ({ botId, groupId }) => groups.assign(botId, groupId),
    'bots.pin': ({ botId, pinned, scope }) => groups.pinBot(botId, pinned, scope),
    'bots.pinGroup': ({ id, pinned }) => groups.pinGroup(id, pinned),
  }
}
