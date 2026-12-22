// A failed run that has no session to open: its whole error, when it was due, and Run again.

import { useState } from 'react'
import { PlayIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import { resolveRoutineBot } from '@shared/routine-bot'
import type { RoutineRun, RoutineView } from '@shared/routines'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { useModelText } from '@renderer/features/tasks/model'
import { errorMessage, routineHost } from '@renderer/lib/host'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import { dateTime, runStatus } from './model'

/** The agent and model a run started now would use, as the host resolves them. */
function useCurrentModel(routine: RoutineView): string {
  const hostId = routineHost(routine.id)
  const bot = useBotsStore(
    (s) =>
      resolveRoutineBot({
        hostId,
        botId: routine.botId,
        byId: s.byId,
        homes: s.homes,
        botsLoaded: true,
      }).bot,
  )
  const inherits = bot !== null && routine.inheritBotAgent === true
  const agentId = inherits ? bot.agentId : routine.agentId
  const option = useAgentOptionsStore((s) =>
    optionsOn(s, hostId)[agentId]?.config.find((o) => o.category === 'model'),
  )
  const own = inherits
    ? undefined
    : (routine.options.find((o) => o.id === option?.id) ??
      routine.options.find((o) => o.id === 'model') ??
      routine.options.find(
        (o) => typeof o.value === 'string' && decodeProviderModelChoice(o.value) !== null,
      ))
  const value = own?.value ?? (bot?.agentId === agentId ? bot.model : null) ?? option?.value
  const text = useModelText(hostId, {
    agentId,
    model: typeof value === 'string' ? value : null,
    effort: null,
  })
  return [agentName(agentId, hostId), text.model].filter(Boolean).join(' · ')
}

export function FailedRunDetails({
  id,
  routine,
  run,
  now,
}: {
  id: string
  routine: RoutineView
  run: RoutineRun
  now: number
}) {
  const { t } = useTranslation('routines')
  const model = useCurrentModel(routine)
  const [starting, setStarting] = useState(false)

  const runAgain = () => {
    setStarting(true)
    useRoutinesStore
      .getState()
      .runNow(routine.id)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setStarting(false))
  }

  return (
    <div id={id} className="k-run-failure">
      <div className="k-run-failure__error" data-selectable="">
        {runStatus(run)}
        {run.error?.detail && `\n\n${run.error.detail}`}
      </div>
      <dl>
        {run.scheduledFor !== null && (
          <div>
            <dt>{t('run.scheduledFor')}</dt>
            <dd>{dateTime(run.scheduledFor, now)}</dd>
          </div>
        )}
        <div>
          <dt>{t('run.againWith')}</dt>
          <dd>{model}</dd>
        </div>
      </dl>
      <p>{t('run.againHint')}</p>
      <Button
        size="sm"
        variant="secondary"
        className="k-run-failure__act"
        icon={<Icon icon={PlayIcon} size={12} />}
        disabled={starting || routine.activeRun !== null}
        onClick={runAgain}
      >
        {t('tip.runAgain')}
      </Button>
    </div>
  )
}
