// What Kettu says when a paired computer's version cannot take a message as it is meant.

import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { t } from './i18n'

/** The first version that keeps who a message comes from and the level it may go to. */
const MESSAGE_ORIGIN_VERSION = '0.1.43'
/** The first version that holds a Bot's message to the user's own sessions to the Bot's level. */
const BOT_MESSAGE_VERSION = '0.1.45'

function needsUpdate(hosts: readonly HostStatus[], hostId: string, version: string): string {
  const host = hosts.find((item) => item.id === hostId)
  const name = host ? hostDisplayName(host) : hostId
  return t('remoteHost.messageNeedsUpdate', { name, version })
}

/** Names the computer to update, and the version it needs to take what another session sends. */
export function messageNeedsUpdate(hosts: readonly HostStatus[], hostId: string): string {
  return needsUpdate(hosts, hostId, MESSAGE_ORIGIN_VERSION)
}

/** The same for what a Bot sends one of the user's own sessions. */
export function botMessageNeedsUpdate(hosts: readonly HostStatus[], hostId: string): string {
  return needsUpdate(hosts, hostId, BOT_MESSAGE_VERSION)
}
