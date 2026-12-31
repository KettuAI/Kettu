// What a Bot made from a template takes over besides its own fields: the routines the template
// suggests, all off, and the first messages it offers.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import type { BotFromTemplate } from '@shared/bot-templates'
import {
  DEFAULT_KEPT_RUN_SESSIONS,
  DEFAULT_SCOPE,
  DEFAULT_TIME_LIMIT,
  type TimeLimitMinutes,
} from '@shared/routines'
import { templateStarters, type TemplateRoutine } from '@shared/template-view'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { loadBotTemplates, useBotTemplates } from '@renderer/stores/market-templates'
import { useRoutinesStore } from '@renderer/stores/routines'

/** Adds a template's routines to the Bot just made from it, all off, and says which failed. */
export async function addTemplateRoutines(
  bot: { id: string; agentId: AgentId; timeLimit: TimeLimitMinutes | null },
  hostId: string | null,
  routines: readonly TemplateRoutine[],
): Promise<void> {
  for (const { name, prompt, schedule } of routines) {
    try {
      await useRoutinesStore.getState().create(
        {
          name,
          prompt,
          agentId: bot.agentId,
          projectPath: null,
          botId: bot.id,
          inheritBotAgent: true,
          options: [],
          trigger: { kind: 'schedule', schedule },
          scope: { ...DEFAULT_SCOPE },
          enabled: false,
          timeLimitMinutes: bot.timeLimit ?? DEFAULT_TIME_LIMIT,
          keptRunSessions: DEFAULT_KEPT_RUN_SESSIONS,
        },
        hostId,
      )
    } catch (error) {
      toast(
        i18n.t('bots:create.templateRoutineFailed', { name, error: errorMessage(error) }),
        undefined,
        { tone: 'warning' },
      )
    }
  }
}

const SHOWN_STARTERS = 3
const FRESH_MS = 60_000

/**
 * The first messages the Bot's template suggests, while the template is still on its host; null
 * for a Bot with none of its own to offer.
 */
export function useTemplateStarters(
  from: BotFromTemplate | undefined,
  hostId: string | null,
): readonly string[] | null {
  const { i18n: shown } = useTranslation()
  const templates = useBotTemplates(hostId)
  const templateId = from?.templateId
  useEffect(() => {
    if (templateId) void loadBotTemplates(hostId, FRESH_MS)
  }, [templateId, hostId])
  return useMemo(() => {
    const template = templateId ? templates?.find(({ id }) => id === templateId) : undefined
    if (!template) return null
    const starters = templateStarters(template.manifest, shown.language).slice(0, SHOWN_STARTERS)
    return starters.length > 0 ? starters : null
  }, [templateId, templates, shown.language])
}
