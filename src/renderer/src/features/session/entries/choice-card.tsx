import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'

/** What every agent question card shares: the agent's or Bot's mark and display name override. */
export function useChoiceCard(
  sessionId: string,
  override?: { agentId?: AgentId | null; hostId?: string | null },
) {
  const sessionAgentId = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)
  const sessionHostId = useSessionsStore((s) => hostOfPath(s.byId[sessionId]?.projectPath ?? ''))
  const agentId = override?.agentId !== undefined ? override.agentId : sessionAgentId
  const hostId = override?.hostId !== undefined ? override.hostId : sessionHostId
  // A Bot's session asks as the Bot: its avatar and name in the agent's place (unless overridden for an escalated work card).
  const botRef = useSessionsStore((s) =>
    override?.agentId !== undefined ? null : (s.byId[sessionId]?.bot ?? null),
  )
  const bot = useBotsStore((s) => (botRef ? s.byId[botRef.botId] : undefined))
  const botName = bot?.name ?? botRef?.botName ?? null
  return {
    botName,
    mark: bot ? (
      <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={16} />
    ) : agentId ? (
      <AgentMark agent={agentId} size={15} hostId={hostId} />
    ) : undefined,
  }
}
