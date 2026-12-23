// A harness's program that is on the machine but ends at its start: why, how to fix it, and all it
// printed.

import { useState } from 'react'
import { ArrowDown01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import type { HarnessProblem } from '@renderer/features/agents/harness-problem'
import { PANEL } from '@renderer/features/session/entries/helpers'
import { useHostScope } from '@renderer/stores/host-scope'
import { useAction } from './agent-helpers'
import { ProblemFixButton, WithCode } from './agent-parts'
import { CommandLine, ControlError, CopyAction, SetButton } from './controls'
import { Notice } from './rows'

export function BrokenProgramNotice({
  status,
  problem,
}: {
  status: AgentStatus
  problem: HarnessProblem
}) {
  const { useAgentsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [act, checking, error] = useAction()
  const [open, setOpen] = useState(false)
  const found = status.cli?.installed?.problem
  const { cause, output } = found?.kind === 'failed' ? found : {}
  const reinstall = status.cli?.reinstall
  const working = status.task?.state === 'running'
  return (
    <Notice
      variant="warning"
      title={problem.label}
      action={
        reinstall && (
          <SetButton
            variant="primary"
            loading={working}
            onClick={() => void useAgentsStore.getState().updateCli(status.id)}
          >
            {t('harnesses.broken.reinstall')}
          </SetButton>
        )
      }
      more={
        <>
          {reinstall && <CommandLine command={reinstall} wrap />}
          {output && (
            <Collapsible open={open} onOpenChange={setOpen}>
              <span className="k-end k-wrap">
                <CollapsibleTrigger className="k-disclosure k-disclosure--inline">
                  <Icon icon={ArrowDown01Icon} size={14} />
                  {t('harnesses.broken.output')}
                </CollapsibleTrigger>
                <CopyAction text={output} label={t('harnesses.broken.copyOutput')} />
              </span>
              <CollapsibleContent className={PANEL}>
                <pre className="k-log k-log--full" data-selectable="" tabIndex={0}>
                  {output}
                </pre>
              </CollapsibleContent>
            </Collapsible>
          )}
          <span className="k-end k-wrap">
            <SetButton
              icon={<Icon icon={RefreshIcon} size={14} />}
              loading={checking}
              disabled={working}
              onClick={() => act(() => useAgentsStore.getState().reloadEnvironment())}
            >
              {t('harnesses.broken.tryAgain')}
            </SetButton>
            {problem.fix && <ProblemFixButton status={status} fix={problem.fix} />}
            <ControlError error={error} />
          </span>
        </>
      }
    >
      <span data-selectable="">
        <WithCode text={status.detail ?? problem.text} />
      </span>
      {cause && <p>{t(`harnesses.broken.${cause}`, { name: status.harnessName })}</p>}
    </Notice>
  )
}
