// Each step of a workflow in the library, on its page: what it does, where its outcomes go, and the
// agent that does it, which the user may pin.

import { useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ComputerIcon,
  SparklesIcon,
  UndoIcon,
  UserCheck01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import {
  outcomeName,
  stepName,
  type StepPick,
  type WireWorkflowEntry,
  type Workflow,
  type WorkflowStep,
} from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { originText } from '@renderer/features/agents/model-origins'
import { ModelWords } from '@renderer/features/agents/model-words'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { AgentMenu } from '@renderer/features/session/new-session/agent-menu'
import { useStepSpeedName } from '@renderer/features/session/new-session/step-speed-name'
import { StepSpeedNote } from '@renderer/features/session/new-session/step-speed-note'
import { pickNames } from '@renderer/features/session/new-session/workflow-picks'
import { IconAction } from '@renderer/features/settings/controls'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { optionsOn, picksOf, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { MarketButton, Shelf } from './market-ui'
import {
  awaitsApproval,
  backArrowsOf,
  outcomeTarget,
  pinOf,
  pinValues,
  runsSteps,
} from './workflow-model'
/** Each step: what it does and where its outcomes go, the words for whoever picks, who does it. */
export function WorkflowSteps({
  entry,
  workflow,
}: {
  entry: WireWorkflowEntry
  workflow: Workflow
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  return (
    <Shelf
      title={t('workflow.steps.title')}
      end={
        <MarketButton
          look="quiet"
          onClick={() => openHostSettingsRow(hostId, 'workflows', null, 'workflow-auto')}
        >
          {t('workflow.steps.autoAgents')}
        </MarketButton>
      }
    >
      <div
        className="mkt-lines k-workflow-steps"
        role="table"
        aria-label={t('workflow.steps.title')}
      >
        <div className="k-workflow-steps__row" role="row" data-head="">
          <span role="columnheader">{t('workflow.steps.step')}</span>
          <span role="columnheader">{t('workflow.steps.forPicker')}</span>
          <span role="columnheader">{t('workflow.steps.who')}</span>
        </div>
        {workflow.steps.map((step, index) => (
          <StepRow
            key={step.id}
            entry={entry}
            workflow={workflow}
            step={step}
            first={index === 0}
          />
        ))}
      </div>
    </Shelf>
  )
}

function StepRow({
  entry,
  workflow,
  step,
  first,
}: {
  entry: WireWorkflowEntry
  workflow: Workflow
  step: WorkflowStep
  first: boolean
}) {
  const { t, i18n } = useTranslation('marketplace')
  const locale = i18n.language
  const others = useOtherHosts()
  const [open, setOpen] = useState(false)
  const tools = [...step.tools.mcp, ...step.tools.skills]
  const prompt = step.prompt.trim()
  const pin = entry.pins[step.id] ?? null
  const targetHost = pin?.host ?? step.host ?? null
  const targetProject = pin?.project ?? step.project ?? null
  const targetHostLabel = targetHost
    ? (others.find((h) => h.id === targetHost || h.name === targetHost)?.name ?? targetHost)
    : null
  return (
    <div className="k-workflow-steps__row" role="row">
      <span role="cell" className="k-workflow-steps__node">
        <b>
          {stepName(workflow, step.id, locale)}
          {step.youReview && step.by === 'agent' && (
            <span className="k-workflow-you">{t('workflow.youReview')}</span>
          )}
        </b>
        <small className="k-workflow-steps__prompt" data-open={open || undefined}>
          <span data-selectable="">{prompt}</span>
          {prompt.length > 0 && (
            <button
              type="button"
              className="k-mkt-link"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
            >
              {open ? t('workflow.steps.less') : t('workflow.steps.more')}
            </button>
          )}
        </small>
        <ul className="k-workflow-steps__outcomes" aria-label={t('workflow.steps.outcomes')}>
          {step.outcomes.map((outcome) => {
            const target = outcomeTarget(workflow, outcome, locale)
            const back = backArrowsOf(workflow, step).includes(outcome)
            return (
              <li key={outcome.name}>
                <span>{outcomeName(workflow, step.id, outcome.name, locale)}</span>
                <Icon icon={back ? UndoIcon : ArrowRight01Icon} size={12} />
                <span>
                  {target.kind === 'end'
                    ? t(target.end === 'done' ? 'workflow.end.done' : 'workflow.end.dropped')
                    : target.names.join(' + ')}
                </span>
                {back && (
                  <span className="k-workflow-steps__limit">
                    {t('workflow.steps.upTo', { count: outcome.limit ?? workflow.sendBackLimit })}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      </span>
      <span role="cell" className="k-workflow-steps__cap">
        {step.by === 'you' ? (
          <small>{t('workflow.steps.yourStep')}</small>
        ) : (
          <>
            {first && <small>{t('workflow.steps.first')}</small>}
            {step.reviewOf.length > 0 && (
              <small>
                {t('workflow.steps.reviews', {
                  steps: step.reviewOf.map((id) => stepName(workflow, id, locale)).join(', '),
                })}
              </small>
            )}
            {step.hint && <small>{t('workflow.steps.hint', { hint: step.hint })}</small>}
          </>
        )}
        {(targetHostLabel || targetProject) && (
          <small className="inline-flex items-center gap-1 text-link">
            <Icon icon={ComputerIcon} size={12} />
            <span>
              {targetHostLabel && targetProject
                ? `${targetHostLabel} · ${basename(targetProject)}`
                : targetHostLabel
                  ? t('workflow.steps.onHost', { host: targetHostLabel })
                  : basename(targetProject!)}
            </span>
          </small>
        )}
        {tools.length > 0 && <small>{t('workflow.steps.uses', { tools: tools.join(', ') })}</small>}
      </span>
      <span role="cell" className="k-workflow-steps__who">
        {step.by === 'you' ? (
          <span className="k-workflow-agent">
            <Icon icon={UserCheck01Icon} size={14} />
            {t('workflow.you')}
          </span>
        ) : (
          <StepPin entry={entry} step={step} />
        )}
      </span>
    </div>
  )
}

/** Auto's mark: the violet sparkle. */
function AutoMark() {
  return (
    <span className="k-workflow-auto" aria-hidden>
      <Icon icon={SparklesIcon} size={13} />
    </span>
  )
}

/** A pin as text: the agent's mark, the model and the effort. */
function PinLabel({ pick }: { pick: StepPick }) {
  const { hostId } = useHostScope()
  const others = useOtherHosts()
  const entry = useAgentOptionsStore((s) => optionsOn(s, hostId)[pick.agentId])
  const { providers } = useHostModelProviders(hostId)
  const names = pickNames(entry, pick, providers)
  const levelName = useLevelName()
  const speed = useStepSpeedName(pick, hostId)
  const hostName = pick.host
    ? (others.find((h) => h.id === pick.host || h.name === pick.host)?.name ?? pick.host)
    : null
  return (
    <span
      className="k-workflow-agent"
      title={[agentName(pick.agentId, hostId), names.model, originText(names.origin)]
        .filter(Boolean)
        .join(' · ')}
    >
      <AgentMark agent={pick.agentId} size={14} />
      <ModelWords
        origin={names.origin}
        name={names.model ?? agentName(pick.agentId, hostId)}
        className="k-workflow-agent__model"
      >
        {names.effort && (
          <span className="k-workflow-agent__effort">
            {levelName(pick.effort ?? names.effort, names.effort)}
          </span>
        )}
        {speed && <span className="k-workflow-agent__effort">{speed}</span>}
      </ModelWords>
      {hostName && <span className="k-workflow-agent__effort">@{hostName}</span>}
    </span>
  )
}

/**
 * Who does an agent step for every task of this workflow: Auto, or an agent, model and effort the user
 * pinned with the agent menu, whose values are kept here rather than in New session's picks.
 */
function StepPin({ entry, step }: { entry: WireWorkflowEntry; step: WorkflowStep }) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const saved = entry.pins[step.id] ?? null
  // What was just chosen, shown until the library says it was kept.
  const [wanted, setWanted] = useState<{ pick: StepPick | null } | null>(null)
  // The last choice; an older computer keeps it without its speed, which the note then explains.
  const [asked, setAsked] = useState<StepPick | null>(null)
  const [seen, setSeen] = useState(saved)
  if (seen !== saved) {
    setSeen(saved)
    setWanted(null)
  }
  const [choosing, setChoosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pin = wanted ? wanted.pick : saved
  const noted =
    !pin?.serviceTier && asked?.agentId === pin?.agentId && asked?.model === pin?.model
      ? asked
      : pin
  const stepTitle = entry.workflow ? stepName(entry.workflow, step.id, i18n.language) : step.name

  if (awaitsApproval(entry) || !entry.workflow) {
    return (
      <>
        {pin ? (
          <PinLabel pick={pin} />
        ) : (
          <span className="k-workflow-agent">
            <AutoMark />
            {t('workflow.auto')}
          </span>
        )}
        <small>{t('workflow.pin.afterApproval')}</small>
      </>
    )
  }

  const save = async (pick: StepPick | null) => {
    if (pick && !runsSteps(pick.agentId)) {
      setError(t('workflow.pin.notStepAgent'))
      return
    }
    setWanted({ pick })
    setAsked(pick)
    setBusy(true)
    setError(null)
    try {
      await scope.request('workflows.pin', { workflowId: entry.id, stepId: step.id, pick })
    } catch (failure) {
      setWanted(null)
      setError(t('workflow.pin.failed', { error: errorMessage(failure) }))
    } finally {
      setBusy(false)
    }
  }
  const options = (agentId: AgentId) => optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]
  const choose = (agentId: AgentId, model: string | null) => {
    const entryOptions = options(agentId)
    const seed =
      pin && pin.agentId === agentId
        ? pinValues(entryOptions, pin)
        : { ...(picksOf(useAgentOptionsStore.getState(), hostId, agentId) ?? {}) }
    const modelOptionId = entryOptions?.config.find((o) => o.category === 'model')?.id ?? 'model'
    if (model === null) delete seed[modelOptionId]
    else seed[modelOptionId] = model
    void save(pinOf(entryOptions, agentId, seed, model))
  }

  return (
    <>
      <span className="k-workflow-who" data-busy={busy || undefined}>
        {choosing ? (
          <span className="k-workflow-pick">
            <AgentMenu
              only={(status) => runsSteps(status.id)}
              agentId={pin?.agentId ?? null}
              values={pin ? pinValues(options(pin.agentId), pin) : undefined}
              onChoose={choose}
              onValues={(optionId, value) => {
                if (!pin) return
                const entryOptions = options(pin.agentId)
                const next = { ...pinValues(entryOptions, pin), [optionId]: value }
                void save(pinOf(entryOptions, pin.agentId, next, pin.model))
              }}
              hostId={hostId}
              defaultOpen
              onClose={() => setChoosing(false)}
            />
          </span>
        ) : (
          <button
            type="button"
            className="k-workflow-pick k-workflow-pick--button"
            aria-label={
              pin
                ? t('workflow.pin.pinnedLabel', { step: stepTitle })
                : t('workflow.pin.autoLabel', { step: stepTitle })
            }
            aria-haspopup="listbox"
            onClick={() => setChoosing(true)}
          >
            {pin ? (
              <PinLabel pick={pin} />
            ) : (
              <>
                <AutoMark />
                {t('workflow.auto')}
              </>
            )}
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
        )}
        {pin && (
          <IconAction
            label={t('workflow.pin.backToAuto')}
            icon={SparklesIcon}
            busy={busy}
            onClick={() => void save(null)}
          />
        )}
      </span>
      <StepSpeedNote pick={noted} taskHostId={hostId} className="w-0 min-w-full" />
      {error && (
        <small className="k-mkt-error" role="alert">
          {error}
        </small>
      )}
    </>
  )
}
