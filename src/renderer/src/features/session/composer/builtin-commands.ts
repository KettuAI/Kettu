import type { TFunction } from 'i18next'
import { SIDE_CHAT_ALIAS, SIDE_CHAT_COMMAND } from '@shared/slash'
import type { SlashCommand } from '@shared/thread'

const NONE: SlashCommand[] = []

/**
 * Local built-in commands handled directly by Kettu (never sent to the underlying model):
 * - side chat (`SIDE_CHAT_COMMAND` / `SIDE_CHAT_ALIAS`): opens or asks in Side Chat;
 * - `/swarm board`: opens the Swarm panel in sessions that have an active Swarm.
 */
export function builtinCommands(
  sideChat: boolean,
  t: TFunction<'composer'>,
  options?: { hasSwarm?: boolean },
): SlashCommand[] {
  const hasSwarm = options?.hasSwarm === true
  if (!sideChat && !hasSwarm) return NONE
  const list: SlashCommand[] = []
  if (hasSwarm) {
    list.push({
      name: 'swarm board',
      description: t('slash.swarmBoardDesc'),
      source: { kind: 'kettu' },
    })
  }
  if (sideChat) {
    list.push({
      name: SIDE_CHAT_COMMAND,
      aliases: [SIDE_CHAT_ALIAS],
      description: t('attachments.btw'),
      source: { kind: 'kettu' },
    })
  }
  return list
}
