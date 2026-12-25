// The publishes under review: each is a folder, a staged copy of a repo or archive, or a draft an
// agent prepared, with the check that was run on it. The review page of a publish is the `item`
// that names it, so a publish survives a trip to another page and back.

import { create } from 'zustand'
import type { PublishPlan } from '@shared/agent-host'
import type { MarketProblem } from '@shared/market-publish'
import {
  adoptConvertedPublishFlow,
  adoptPublishFlowPlan,
  canShowPublishFlow,
  closePublishFlowRecord,
  createPublishFlow,
  markPublishFlowPublished,
  patchPublishFlowEdits,
  pickPublishFlowCandidate,
  reconcilePublishFlowUnmount,
  reviewInitFromPlan,
  type PublishFlowCandidatePick,
  type PublishFlowCloseReason,
  type PublishFlowEdits,
  type PublishFlowInit as SharedPublishFlowInit,
  type PublishFlowMap,
  type PublishFlowRecord,
} from '@shared/market-publish-flow'
import { openMarketplace, useViewStore } from '@renderer/stores/view'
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

export type PublishFlow = PublishFlowRecord<PublishPlan>
export type PublishFlowInit = SharedPublishFlowInit<PublishPlan>
export type { PublishFlowCandidatePick, PublishFlowCloseReason, PublishFlowEdits }

interface FlowStore {
  flows: PublishFlowMap<PublishPlan>
}

const useFlows = create<FlowStore>(() => ({ flows: {} }))

let sequence = 0

function clearStaleLastMarketplaceView(id: string): void {
  const item = publishItem(id)
  useViewStore.setState((state) => {
    const last = state.lastMarketplaceView
    if (!last || last.item !== item) return state
    if (state.main.kind === 'marketplace' && state.main.item === item) return state
    return {
      lastMarketplaceView: {
        kind: 'marketplace',
        ...(last.tab ? { tab: last.tab } : {}),
        ...(last.subtab ? { subtab: last.subtab } : {}),
        ...(last.hostId !== undefined ? { hostId: last.hostId } : {}),
      },
    }
  })
}

/**
 * Starts a publish under review, and opens its page; `hostId` names the computer the folder is on
 * when it is not the one the Marketplace shows now.
 */
export function openPublishReview(init: PublishFlowInit, hostId?: string | null): string {
  // An agent's card opened twice shows the page it already has.
  const asked = init.agentAsk
  if (asked) {
    const open = Object.values(useFlows.getState().flows).find(
      (flow) =>
        !flow.published &&
        flow.agentAsk?.sessionId === asked.sessionId &&
        flow.agentAsk.entryId === asked.entryId,
    )
    if (open) {
      openMarketplace({
        item: publishItem(open.id),
        tab: 'published',
        ...(hostId !== undefined ? { hostId } : {}),
      })
      return open.id
    }
  }
  const id = startPublishReview(init)
  openMarketplace({
    item: publishItem(id),
    tab: 'published',
    ...(hostId !== undefined ? { hostId } : {}),
  })
  return id
}

// The pages that open as others see them, by their item, until each was shown once.
const previews = new Set<string>()

/** Has the page of `item`, a draft or a listing of the user's own, open as others will see it. */
export function previewFirst(item: string): void {
  previews.add(item)
}

export function opensInPreview(item: string): boolean {
  return previews.has(item)
}

export function previewShown(item: string): void {
  previews.delete(item)
}

/** Starts a publish under review without its page, for the dialog of a new version. */
export function startPublishReview(init: PublishFlowInit): string {
  sequence += 1
  const id = `${Date.now().toString(36)}${sequence}`
  useFlows.setState((state) => ({ flows: createPublishFlow(state.flows, id, init).flows }))
  return id
}

export interface VersionRequest {
  /** The listing that gets a new version; null while no dialog asks for one. */
  listing: string | null
  /** The feedback it was asked for to settle; null leaves that to what was confirmed. */
  fixes: string[] | null
  /** Counts the times it was asked for, so each asking starts over. */
  asked: number
}

export const useVersionRequest = create<VersionRequest>(() => ({
  listing: null,
  fixes: null,
  asked: 0,
}))

/** Opens the dialog of a listing's new version; `fixes` are the pieces of feedback it settles. */
export function openNewVersion(listing: string, fixes: string[] | null = null): void {
  useVersionRequest.setState((now) => ({ listing, fixes, asked: now.asked + 1 }))
}

/**
 * Opens the page of a staged check that found a package, convertible plugin, or multi-package
 * archive candidates, and tells whether it did. A check that found none leaves any staged copy to
 * the caller to discard.
 */
export function reviewPlan(plan: PublishPlan): boolean {
  const init = reviewInitFromPlan(plan)
  if (!init) return false
  openPublishReview(init)
  return true
}

export function usePublishFlow(id: string): PublishFlow | null {
  return useFlows((state) => state.flows[id] ?? null)
}

export function getPublishFlow(id: string): PublishFlow | null {
  return useFlows.getState().flows[id] ?? null
}

/** Whether a publish review flow is still open for history Back/Forward navigation. */
export function hasPublishFlow(id: string): boolean {
  return canShowPublishFlow(useFlows.getState().flows, id)
}

/** Records a `market.checkFolder` result on an active flow, adopting any new staging root. */
export function adoptPublishFlow(
  id: string,
  plan: PublishPlan,
  discardStaged?: (folder: string) => void,
): void {
  let discardFolder: string | null = null
  useFlows.setState((state) => {
    const result = adoptPublishFlowPlan(state.flows, id, plan)
    discardFolder = result.discardFolder
    return result.flows === state.flows ? state : { flows: result.flows }
  })
  if (discardFolder) discardStaged?.(discardFolder)
}

/** Switches a multi-package flow to a chosen candidate while keeping staging root ownership. */
export function pickPublishCandidate(id: string, pick: PublishFlowCandidatePick): void {
  useFlows.setState((state) => {
    const flows = pickPublishFlowCandidate(state.flows, id, pick)
    return flows === state.flows ? state : { flows }
  })
}

/** Updates a flow after plugin conversion, preserving staged ownership and discarding superseded staging. */
export function applyConvertedPublishFlow(
  id: string,
  convertedPath: string,
  localLabel: string,
  discardStaged?: (folder: string) => void,
  staged = false,
): void {
  let discardFolder: string | null = null
  useFlows.setState((state) => {
    const result = adoptConvertedPublishFlow(state.flows, id, convertedPath, localLabel, staged)
    discardFolder = result.discardFolder
    return result.flows === state.flows ? state : { flows: result.flows }
  })
  if (discardFolder) discardStaged?.(discardFolder)
}

/** Persists edited listing fields on a publish flow so navigating away and back keeps them. */
export function updatePublishFlowEdits(id: string, edits: Partial<PublishFlowEdits>): void {
  useFlows.setState((state) => {
    const flows = patchPublishFlowEdits(state.flows, id, edits)
    return flows === state.flows ? state : { flows }
  })
}

/** Marks a publish flow as completed once `market.publishFolder` succeeds. */
export function markPublishFlowDone(id: string): void {
  useFlows.setState((state) => {
    const flows = markPublishFlowPublished(state.flows, id)
    return flows === state.flows ? state : { flows }
  })
}

/**
 * Explicitly closes a publish flow (cancel/leave, draft discard, or publish completion) and
 * discards any unpublished staged directory once.
 */
export function closePublishFlow(
  id: string,
  reason: PublishFlowCloseReason,
  discardStaged?: (folder: string) => void,
): void {
  let discardFolder: string | null = null
  let closed = false
  useFlows.setState((state) => {
    const result = closePublishFlowRecord(state.flows, id, reason)
    discardFolder = result.discardFolder
    closed = result.closed
    return result.closed ? { flows: result.flows } : state
  })
  if (discardFolder) discardStaged?.(discardFolder)
  if (closed) clearStaleLastMarketplaceView(id)
}

/**
 * Reconciles a publish flow when `PublishReviewPage` unmounts: keeps unfinished flows and their
 * staged directories intact for navigation back, and removes flows that already finished publishing.
 */
export function reconcilePublishFlowOnUnmount(id: string): void {
  let closed = false
  useFlows.setState((state) => {
    const result = reconcilePublishFlowUnmount(state.flows, id)
    closed = result.closed
    return result.closed ? { flows: result.flows } : state
  })
  if (closed) clearStaleLastMarketplaceView(id)
}

/** Ends a publish under review, once it was published or closed. */
export function endPublishFlow(id: string): void {
  closePublishFlow(id, 'cancel')
}
