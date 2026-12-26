// The steps of a workflow as its picture and its line show them.

import { useTranslation } from 'react-i18next'
import type { WorkflowStep } from '@shared/workflow'

export interface FlowStep {
  name: string
  /** Who acts there: the agent, the user, or both together. */
  by: 'agent' | 'you' | 'both'
}

/** A workflow's steps as its picture needs them. */
export function flowSteps(
  steps: readonly Pick<WorkflowStep, 'name' | 'mode' | 'by' | 'youReview'>[],
): FlowStep[] {
  return steps.map((step) => ({
    name: step.name,
    by:
      step.mode === 'collab'
        ? 'both'
        : step.mode === 'input' || step.mode === 'review' || step.by === 'you' || step.youReview
          ? 'you'
          : 'agent',
  }))
}

/** A listing's steps, by the names its version lists and those of them that wait for the user. */
export function listedSteps(names: readonly string[], waits: readonly string[] = []): FlowStep[] {
  return names.map((name) => ({ name, by: waits.includes(name) ? 'you' : 'agent' }))
}

/** "6 steps, waits for you twice". */
export function useStepsLine(): (steps: readonly FlowStep[]) => string {
  const { t } = useTranslation('marketplace')
  return (steps) => {
    const waits = steps.filter((step) => step.by === 'you').length
    const values = { count: steps.length, value: steps.length }
    if (waits === 0) return t('market.steps.alone', values)
    if (waits === 1) return t('market.steps.waitsOnce', values)
    if (waits === 2) return t('market.steps.waitsTwice', values)
    return t('market.steps.waitsMany', { ...values, times: waits })
  }
}
