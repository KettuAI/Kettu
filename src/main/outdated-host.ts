// What Kettu says when a paired computer's version cannot take a message as it is meant.

import { BOT_MOVE_VERIFIED_SINCE, hostSupportsVerifiedBotMove } from '@shared/bot-move'
import { isPortError } from '@shared/port-rpc'
import { hostIsSince } from '@shared/project-menu'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { t } from './i18n'

const ATTACHMENT_UPDATE_HINT =
  'The target host rejected the message. It may need a newer version of Kettu for attachments.'

/** Older toolSend and handoff validators require the entire text field to be a string. */
export function attachmentUpdateHint(text: unknown, error: unknown): string | null {
  if (!Array.isArray(text) || !isPortError(error) || error.code !== 'invalid_params') return null
  return /^text must be a string(?: of at most \d+ characters)?\.?$/i.test(error.message)
    ? `${ATTACHMENT_UPDATE_HINT} ${error.message}`
    : null
}

/** The first version that keeps who a message comes from and the level it may go to. */
const MESSAGE_ORIGIN_VERSION = '0.1.43'
/** The first version that holds a Bot's message to the user's own sessions to the Bot's level. */
const BOT_MESSAGE_VERSION = '0.1.45'
/** The first version that runs what another session sends once, however often it is sent. */
const SEND_ONCE_VERSION = '0.1.102'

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

/** Whether the computer supports verified Bot moves (preserves links, permissions, pack avatars). */
export function supportsVerifiedBotMove(hosts: readonly HostStatus[], hostId: string): boolean {
  return hostSupportsVerifiedBotMove(hosts.find((item) => item.id === hostId)?.version)
}

/** Names the computer to update before moving a Bot to it. */
export function moveNeedsUpdate(hosts: readonly HostStatus[], hostId: string): string {
  const host = hosts.find((item) => item.id === hostId)
  const name = host ? hostDisplayName(host) : hostId
  return t('remoteHost.moveNeedsUpdate', { name, version: BOT_MOVE_VERIFIED_SINCE })
}

/** Whether the computer knows the ids of messages, and so a message that is sent to it again. */
export function tellsRepeats(hosts: readonly HostStatus[], hostId: string): boolean {
  return hostIsSince(hosts.find((item) => item.id === hostId)?.version, SEND_ONCE_VERSION)
}

/** What the user is told when a computer that does not know them left a resume unanswered. */
export function resumeUnsure(hosts: readonly HostStatus[], hostId: string): string {
  const host = hosts.find((item) => item.id === hostId)
  const name = host ? hostDisplayName(host) : hostId
  return t('remoteHost.resumeUnsure', { name, version: SEND_ONCE_VERSION })
}
