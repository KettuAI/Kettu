import { useTranslation } from 'react-i18next'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { isBotPlaceGrant, type BotGrant } from '@shared/bots'
import { readHoldOf } from '@shared/bot-read-agents'
import type { AgentId } from '@shared/thread'

/** What to say under a Bot's places when one is only to be read and its agent cannot be held to it. */
export function useReadLimitNote(
  hostId: string | null,
  agentId: AgentId | undefined,
  grants: readonly BotGrant[],
): string | undefined {
  const { t } = useTranslation('bots')
  const agent = useAgentsStore((s) => (agentId ? agentsOn(s, hostId).byId[agentId]?.name : null))
  if (!agentId || readHoldOf(agentId) !== 'none') return undefined
  if (!grants.some((grant) => isBotPlaceGrant(grant) && grant.level === 'read')) return undefined
  return t('grants.readNotHeld', { agent: agent ?? agentId })
}
