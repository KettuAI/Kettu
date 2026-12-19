// Lifecycle state for active Marketplace publish reviews: a publish flow stays alive across
// navigation away from the review page (such as Fix with Agent or Open session) and is closed
// and cleaned up only on explicit cancel/leave, draft discard, or publish completion.

import type { PublishPlan } from './agent-host'
import type { PublishVisibility } from './market-publish'

export interface PublishFlowEdits {
  name?: string
  line?: string
  about?: string
  notes?: string
  visibility?: PublishVisibility
  handle?: string
}

export interface PublishFlowRecord<TPlan = PublishPlan> {
  id: string
  /** What the next check and the publish use: a folder of the host, or a staged copy of a source. */
  folder: string
  /** Whether `folder` is a staged copy, which is discarded when the publish closes without publishing. */
  staged: boolean
  /** Where it came from as the page shows it: a folder, `github.com/owner/repo@a4f91c2`, a file name. */
  label: string | null
  /** The draft an agent prepared, or one that was put off or refused, which this publishes. */
  draftId: string | null
  /** The check already run on it, by the sheet; the page checks the folder itself without one. */
  plan: TPlan | null
  /** True once `market.publishFolder` succeeded and the host already cleaned up any staged copy. */
  published: boolean
  /** Listing fields edited by the publisher, kept across navigation away and back. */
  edits?: PublishFlowEdits
}

export interface PublishFlowInit<TPlan = PublishPlan> {
  folder: string
  staged?: boolean
  label?: string | null
  draftId?: string | null
  plan?: TPlan | null
}

export type PublishFlowMap<TPlan = PublishPlan> = Record<string, PublishFlowRecord<TPlan>>

export type PublishFlowCloseReason = 'cancel' | 'discard' | 'complete'

export interface PublishFlowCloseResult<TPlan = PublishPlan> {
  flows: PublishFlowMap<TPlan>
  /** Staged directory that must be discarded via `market.discardPublishStaging`, or null. */
  discardFolder: string | null
  /** True when the flow existed and was removed. */
  closed: boolean
}

export function createPublishFlow<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
  init: PublishFlowInit<TPlan>,
): { flows: PublishFlowMap<TPlan>; flow: PublishFlowRecord<TPlan> } {
  const flow: PublishFlowRecord<TPlan> = {
    id,
    folder: init.folder,
    staged: init.staged === true,
    label: init.label ?? null,
    draftId: init.draftId ?? null,
    plan: init.plan ?? null,
    published: false,
  }
  return {
    flow,
    flows: { ...flows, [id]: flow },
  }
}

export function patchPublishFlow<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
  change: Partial<Omit<PublishFlowRecord<TPlan>, 'id'>>,
): PublishFlowMap<TPlan> {
  const flow = flows[id]
  if (!flow) return flows
  return { ...flows, [id]: { ...flow, ...change } }
}

export function patchPublishFlowEdits<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
  edits: Partial<PublishFlowEdits>,
): PublishFlowMap<TPlan> {
  const flow = flows[id]
  if (!flow) return flows
  return {
    ...flows,
    [id]: { ...flow, edits: { ...flow.edits, ...edits } },
  }
}

export function markPublishFlowPublished<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
): PublishFlowMap<TPlan> {
  const flow = flows[id]
  if (!flow || flow.published) return flows
  return { ...flows, [id]: { ...flow, published: true } }
}

/**
 * Explicitly closes a publish flow on cancel/leave, draft discard, or publish completion.
 * Returns the staged folder to discard only when the flow was staged and had not been published.
 */
export function closePublishFlowRecord<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
  reason: PublishFlowCloseReason,
): PublishFlowCloseResult<TPlan> {
  const flow = flows[id]
  if (!flow) return { flows, discardFolder: null, closed: false }
  const next = { ...flows }
  delete next[id]
  const discardFolder = flow.staged && !flow.published && reason !== 'complete' ? flow.folder : null
  return { flows: next, discardFolder, closed: true }
}

/**
 * Reconciles a publish flow when `PublishReviewPage` unmounts.
 * Unfinished flows stay alive (preserving state and staged folders) so navigation to Fix with Agent,
 * Open session, or other pages can return and continue. Completed flows are removed so navigating
 * away from the post-publish dialog does not leave a finished publish open.
 */
export function reconcilePublishFlowUnmount<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
): PublishFlowCloseResult<TPlan> {
  const flow = flows[id]
  if (!flow || !flow.published) return { flows, discardFolder: null, closed: false }
  return closePublishFlowRecord(flows, id, 'complete')
}

/**
 * Returns the staged directory from an obsolete `market.checkFolder` reply that should be discarded,
 * without ever discarding the active flow's own folder.
 */
export function staleCheckStagingToDiscard<TPlan = PublishPlan>(
  nextStagedPath: string | null | undefined,
  currentFlow: PublishFlowRecord<TPlan> | null,
): string | null {
  if (!nextStagedPath) return null
  if (currentFlow && currentFlow.folder === nextStagedPath) return null
  return nextStagedPath
}

/**
 * Whether a Marketplace history entry naming `publishId` can still be visited via Back/Forward.
 */
export function canShowPublishFlow<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  publishId: string,
): boolean {
  const flow = flows[publishId]
  return flow !== undefined && !flow.published
}
