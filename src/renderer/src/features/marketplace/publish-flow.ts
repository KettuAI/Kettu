// The publishes under review: each is a folder, a staged copy of a repo or archive, or a draft an
// agent prepared, with the check that was run on it. The review page of a publish is the `item`
// that names it, so a publish survives a trip to another page and back.

import { create } from 'zustand'
import type { PublishPlan } from '@shared/agent-host'
import type { MarketProblem } from '@shared/market-publish'
import { openMarketplace } from '@renderer/stores/view'
import { publishItem } from './published-keys'

/** What a failed request's problems were, as the host passed them on. */
export function problemsOf(error: unknown): MarketProblem[] {
  const data = (error as { data?: { problems?: unknown } } | null)?.data
  return Array.isArray(data?.problems) ? (data.problems as MarketProblem[]) : []
}

/** What publishing starts from when it is known: a folder, or an archive of a web client. */
export type PublishSource =
  | { kind: 'folder'; path: string; draftId: string | null }
  | { kind: 'zip'; fileName: string; dataBase64: string }

export interface SheetRequest {
  open: boolean
  /** Counts the times publishing was asked for, so each asking starts over. */
  asked: number
  github: string | null
  /** A source to review right away, in place of the sheet. */
  source: PublishSource | null
}

export const useSheetRequest = create<SheetRequest>(() => ({
  open: false,
  asked: 0,
  github: null,
  source: null,
}))

/** Opens the Publish sheet; `github` opens it on the GitHub source with that address filled in. */
export function openPublishSheet(init?: { github?: string | null }): void {
  useSheetRequest.setState((now) => ({
    open: true,
    asked: now.asked + 1,
    github: init?.github ?? null,
    source: null,
  }))
}

/** Opens the review page of a folder or archive, once the account is there. */
export function openPublishSource(source: PublishSource): void {
  useSheetRequest.setState((now) => ({
    open: true,
    asked: now.asked + 1,
    github: null,
    source,
  }))
}

/** Opens the review page of a folder, or of the draft kept in it. */
export function openPublishFolder(choice: { path: string; draftId: string | null }): void {
  openPublishSource({ kind: 'folder', ...choice })
}

export interface PublishFlow {
  id: string
  /** What the next check and the publish use: a folder of the host, or a staged copy of a source. */
  folder: string
  /** Whether `folder` is a staged copy, which is discarded when the publish ends without one. */
  staged: boolean
  /** Where it came from as the page shows it: a folder, `github.com/owner/repo@a4f91c2`, a file name. */
  label: string | null
  /** The draft an agent prepared, or one that was put off or refused, which this publishes. */
  draftId: string | null
  /** The check already run on it, by the sheet; the page checks the folder itself without one. */
  plan: PublishPlan | null
}

export interface PublishFlowInit {
  folder: string
  staged?: boolean
  label?: string | null
  draftId?: string | null
  plan?: PublishPlan | null
}

interface FlowStore {
  flows: Record<string, PublishFlow>
}

const useFlows = create<FlowStore>(() => ({ flows: {} }))

let sequence = 0

/** Starts a publish under review, and opens its page. */
export function openPublishReview(init: PublishFlowInit): string {
  sequence += 1
  const id = `${Date.now().toString(36)}${sequence}`
  const flow: PublishFlow = {
    id,
    folder: init.folder,
    staged: init.staged === true,
    label: init.label ?? null,
    draftId: init.draftId ?? null,
    plan: init.plan ?? null,
  }
  useFlows.setState((state) => ({ flows: { ...state.flows, [id]: flow } }))
  openMarketplace({ item: publishItem(id), tab: 'published' })
  return id
}

/**
 * Opens the page of a check that found one package to publish, and tells whether it did. A check
 * that found none leaves its staged copy to the caller to discard.
 */
export function reviewPlan(plan: PublishPlan): boolean {
  if ((plan.ask || plan.convertible) && plan.stagedPath) {
    openPublishReview({
      folder: plan.stagedPath,
      staged: true,
      label: plan.sourceLabel ?? null,
      plan,
    })
    return true
  }
  return false
}

export function usePublishFlow(id: string): PublishFlow | null {
  return useFlows((state) => state.flows[id] ?? null)
}

/** Changes what a publish under review works on, such as a staged copy after a conversion. */
export function updatePublishFlow(id: string, change: Partial<Omit<PublishFlow, 'id'>>): void {
  useFlows.setState((state) => {
    const flow = state.flows[id]
    return flow ? { flows: { ...state.flows, [id]: { ...flow, ...change } } } : state
  })
}

/** Ends a publish under review, once it was published or closed. */
export function endPublishFlow(id: string): void {
  useFlows.setState((state) => {
    if (!(id in state.flows)) return state
    const flows = { ...state.flows }
    delete flows[id]
    return { flows }
  })
}
