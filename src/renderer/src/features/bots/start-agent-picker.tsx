// The agent and model an entry's new chats start on: the Bot's own unless the owner picks another.

import { useTranslation } from 'react-i18next'
import type { BotChatStart, BotView } from '@shared/bots'
import { SetButton } from '@renderer/features/settings/controls'
import { useBotsStore } from '@renderer/stores/bots'
import { AgentModelPicker } from './agent-model-picker'

export function StartAgentPicker({
  bot,
  start,
  onChange,
}: {
  bot: BotView
  /** null for the Bot's own. */
  start: BotChatStart | null
  onChange: (start: BotChatStart | null) => void
}) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  return (
    <span className="kbm-pair">
      {start?.agentId && (
        <SetButton onClick={() => onChange(null)}>{t('channel.useBot')}</SetButton>
      )}
      <AgentModelPicker
        hostId={home}
        owner={bot.name}
        allowServiceTier
        value={
          start?.agentId
            ? {
                agentId: start.agentId,
                model: start.model ?? null,
                effort: start.effort ?? null,
                serviceTier: start.serviceTier ?? null,
              }
            : { agentId: bot.agentId, model: bot.model, effort: bot.effort, serviceTier: null }
        }
        onChange={onChange}
        side="bottom"
        align="end"
      />
    </span>
  )
}
