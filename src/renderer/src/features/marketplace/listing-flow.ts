// The steps of a workflow as its picture draws them, of one that is here and of a listed one.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { CommunityItem, CommunityWorkflow } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import { stepName, type Workflow, type WorkflowStep } from '@shared/workflow'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { flowSteps, listedSteps, type FlowStep } from './flow-steps'

export type Listed = CommunityItem | MarketListing

/** A workflow's steps as pictures draw them, named in the reader's language. */
export function localSteps(workflow: Workflow, locale: string): FlowStep[] {
  return flowSteps(
    workflow.steps.map((step: WorkflowStep) => ({
      ...step,
      name: stepName(workflow, step.id, locale),
    })),
  )
}

/** What a listing says of its steps before its file is read. */
export function listedFlow(item: Listed): FlowStep[] {
  if ('steps' in item && item.steps) return listedSteps(item.steps, item.waits)
  const adds = 'adds' in item ? item.adds : undefined
  const of = (label: string) => adds?.find((group) => group.label === label)?.items ?? []
  return listedSteps(of('steps'), of('waits'))
}

const named = new Map<string, FlowStep[]>()
// Reads wait their turn, so opening a page of workflows never asks for all of them at once.
const lanes = Array.from({ length: 3 }, () => Promise.resolve())
let turn = 0

/**
 * A listing's steps in the reader's language. Its version lists them as they were written, in
 * English for Kettu's own, whose files name them in other languages too.
 */
export function useReaderSteps(item: CommunityItem | null, enabled = true): FlowStep[] {
  const scope = useHostScope()
  const { i18n } = useTranslation()
  const [, shown] = useState(0)
  const locale = i18n.language
  const listed = listedSteps(item?.steps ?? [], item?.waits)
  const key = `${item?.id}|${item?.version}|${locale}`
  const id = enabled && item?.official && listed.length > 0 && !/^en/.test(locale) ? item.id : null
  useEffect(() => {
    if (!id || named.has(key)) return
    let live = true
    const lane = turn++ % lanes.length
    lanes[lane] = lanes[lane]!.then(async () => {
      if (!live || named.has(key)) return
      const flow = await scope.request('market.communityWorkflow', { id }).catch(() => null)
      if (!flow?.workflow) return
      named.set(key, localSteps(flow.workflow, locale))
      if (live) shown((n) => n + 1)
    })
    return () => {
      live = false
    }
  }, [scope, id, key, locale])
  return named.get(key) ?? listed
}

/** A listing's workflow as the host reads it from its current version, or why it can not. */
export function useListingFlow(item: Pick<Listed, 'id' | 'version'>, enabled = true) {
  const scope = useHostScope()
  const [read, setRead] = useState<{
    key: string
    flow: CommunityWorkflow | null
    error: string | null
  } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const { id, version } = item
  const key = `${id}|${version}|${attempt}`
  useEffect(() => {
    if (!enabled) return
    let live = true
    scope
      .request('market.communityWorkflow', { id })
      .then((flow) => live && setRead({ key, flow, error: null }))
      .catch(
        (failure: unknown) => live && setRead({ key, flow: null, error: errorMessage(failure) }),
      )
    return () => {
      live = false
    }
  }, [scope, id, key, enabled])
  const now = read?.key === key ? read : null
  return {
    workflow: now?.flow?.workflow ?? null,
    /** Why the flow is not known, once that is so. */
    problem: now?.error ?? now?.flow?.problem ?? null,
    retry: now?.error ? () => setAttempt((n) => n + 1) : null,
  }
}
