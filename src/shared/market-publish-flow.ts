// Lifecycle state for active Marketplace publish reviews: a publish flow stays alive across
// navigation away from the review page (such as Fix with Agent or Open session) and is closed
// and cleaned up only on explicit cancel/leave, draft discard, or publish completion.

import type { PublishPlan } from './agent-host'
import type { ListingText } from './market-listing-text'
import type { PublishScreenshot, PublishVisibility, UnsavedListing } from './market-publish'

export interface PublishFlowEdits {
  name?: string
  line?: string
  about?: string
  notes?: string
  /** The feedback this version settles, and the number picked for it. */
  fixes?: string[]
  version?: string
  visibility?: PublishVisibility
  handle?: string
  /** The name and one line in each language, as the publish page left them. */
  text?: ListingText
  /** The categories picked, at most `LISTING_CATEGORIES_MAX`. */
  categories?: string[]
  /** Example requests in the original language, the homepage and the license. */
  examples?: string[]
  homepage?: string | null
  license?: string | null
  /** A first publish's screenshots, once the page changed the folder's own. */
  screenshots?: PublishScreenshot[]
  /** What of these an existing listing does not have yet. */
  unsaved?: UnsavedListing
  /** The lightweight model already picked a category once for this publish. */
  prepared?: boolean
}

/** The agent's card a publish answers, when an agent asked for it in a session. */
export interface PublishFlowAgentAsk {
  sessionId: string
  entryId: string
  /** Notes supplied with the card, which checking the folder alone cannot recover. */
  notes?: string | null
}

export interface PublishPlanLike {
  ask?: unknown | null
  convertible?: unknown
  candidates?: readonly { subpath: string; path?: string }[]
  stagedPath?: string
  sourceLabel?: string
  github?: { owner: string; repo: string }
  problems?: readonly { text?: string; message?: string }[]
}

export interface PublishFlowRecord<TPlan = PublishPlan> {
  id: string
  /** What the next check and the publish use: a folder of the host, or a staged copy of a source. */
  folder: string
  /** Whether `folder` is a staged copy, which is discarded when the publish closes without publishing. */
  staged: boolean
  /**
   * Top-level managed staging directory that owns `folder` when `staged` is true.
   * Preserved across candidate selection so cancellation always cleans up the full archive root.
   */
  stagingRoot: string | null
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
  /** The agent's card this publish answers instead of publishing the folder itself. */
  agentAsk?: PublishFlowAgentAsk | null
  /** The other items picked of the same repository, each reviewed once the one before is out. */
  next?: PublishFlowInit<TPlan>[]
}

export interface PublishFlowInit<TPlan = PublishPlan> {
  folder: string
  staged?: boolean
  stagingRoot?: string | null
  label?: string | null
  draftId?: string | null
  plan?: TPlan | null
  agentAsk?: PublishFlowAgentAsk | null
  next?: PublishFlowInit<TPlan>[]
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

export interface PublishFlowPlanAdoptResult<TPlan = PublishPlan> {
  flows: PublishFlowMap<TPlan>
  /** Previous or unowned staging directory that should be discarded, or null. */
  discardFolder: string | null
}

export interface PublishFlowCandidatePick {
  /** Absolute path of the chosen subpackage on the host. */
  path: string
  /** Relative subpath inside the archive or multi-package folder. */
  subpath?: string | null
  /** Display label used when picking inside a non-staged local folder (e.g. `homeShort(path)`). */
  localLabel?: string | null
}

export type PublishSheetPlanAction<TPlan extends PublishPlanLike = PublishPlan> =
  | { kind: 'review'; init: PublishFlowInit<TPlan> }
  | { kind: 'github-candidates'; source: string; items: NonNullable<TPlan['candidates']> }
  | { kind: 'failed'; discardFolder: string | null }

export type PublishSheetSettled<TPlan extends PublishPlanLike = PublishPlan> =
  PublishSheetPlanAction<TPlan> | { kind: 'stale'; discardFolder: string | null }

/**
 * Tracks monotonically increasing request sequence numbers and sheet liveness for `PublishSheet`
 * so stale responses from superseded or closed requests are dropped and their staging directories
 * are discarded instead of mutating UI state or hijacking navigation.
 */
export interface PublishSheetRequestGuard {
  /** Restores open state on mount/remount while invalidating any pre-close sequence numbers. */
  reopen(): void
  /** Starts a new request, invalidating any earlier in-flight requests. */
  begin(): number
  /** Invalidates in-flight requests while keeping the sheet open (for example on tab switch). */
  invalidate(): void
  /** Marks the sheet closed and invalidates all in-flight requests. */
  close(): void
  /** Whether the sheet is still open. */
  isOpen(): boolean
  /** Whether `seq` is still the latest request on an open sheet. */
  isCurrent(seq: number): boolean
  /**
   * Resolves a completed `PublishPlan` for `seq`: returns the sheet action when `seq` is still
   * current on an open sheet, or `{ kind: 'stale', discardFolder }` when superseded or closed.
   */
  settle<TPlan extends PublishPlanLike>(seq: number, plan: TPlan): PublishSheetSettled<TPlan>
}

export function createPublishSheetRequestGuard(): PublishSheetRequestGuard {
  let open = true
  let current = 0
  return {
    reopen() {
      open = true
      current += 1
    },
    begin() {
      current += 1
      return current
    },
    invalidate() {
      current += 1
    },
    close() {
      open = false
      current += 1
    },
    isOpen() {
      return open
    },
    isCurrent(seq: number) {
      return open && seq === current
    },
    settle<TPlan extends PublishPlanLike>(seq: number, plan: TPlan): PublishSheetSettled<TPlan> {
      if (!open || seq !== current) {
        return { kind: 'stale', discardFolder: plan.stagedPath ?? null }
      }
      return classifySheetPlan(plan)
    },
  }
}

function normalizeSubpath(subpath: string | null | undefined): string {
  if (!subpath) return ''
  return subpath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function normalizePathForPrefix(value: string): string {
  const slashes = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return /^[A-Za-z]:\//.test(slashes) ? `${slashes[0]!.toLowerCase()}${slashes.slice(1)}` : slashes
}

function isInsideRoot(root: string, target: string): boolean {
  const cleanRoot = normalizePathForPrefix(root)
  const cleanTarget = normalizePathForPrefix(target)
  return cleanTarget === cleanRoot || cleanTarget.startsWith(`${cleanRoot}/`)
}

function stagedCandidateLabel(
  baseLabel: string | null,
  subpath: string | null | undefined,
): string | null {
  const clean = normalizeSubpath(subpath)
  if (baseLabel && clean) return `${baseLabel}/${clean}`
  return clean || baseLabel
}

export function hasPublishCandidates(
  plan: Pick<PublishPlanLike, 'candidates'> | null | undefined,
): boolean {
  return Boolean(plan?.candidates && plan.candidates.length > 0)
}

/**
 * Builds the initial flow state for a staged `PublishPlan` that can open `PublishReviewPage`
 * directly: a single publishable package, a convertible harness plugin, or a staged multi-package
 * `.zip` archive whose candidates can be picked on the review page.
 */
export function reviewInitFromPlan<TPlan extends PublishPlanLike = PublishPlan>(
  plan: TPlan,
): PublishFlowInit<TPlan> | null {
  if (!plan.stagedPath) return null
  if (!plan.ask && !plan.convertible && !hasPublishCandidates(plan)) return null
  return {
    folder: plan.stagedPath,
    staged: true,
    stagingRoot: plan.stagedPath,
    label: plan.sourceLabel ?? null,
    plan,
  }
}

/**
 * Decides how `PublishSheet` handles a `PublishPlan` returned by GitHub or Web `.zip` check.
 * Staged plans (including multi-package `.zip` archives) hand off to `PublishReviewPage` so the
 * flow owns and cleans up `stagedPath`; unstaged GitHub multi-package plans stay in the sheet's
 * repo candidate list; everything else fails and reports any leftover staging directory to discard.
 */
export function classifySheetPlan<TPlan extends PublishPlanLike = PublishPlan>(
  plan: TPlan,
): PublishSheetPlanAction<TPlan> {
  const review = reviewInitFromPlan(plan)
  if (review) return { kind: 'review', init: review }
  if (!plan.ask && plan.github && plan.candidates && plan.candidates.length > 0) {
    return {
      kind: 'github-candidates',
      source: `${plan.github.owner}/${plan.github.repo}`,
      items: plan.candidates as NonNullable<TPlan['candidates']>,
    }
  }
  return { kind: 'failed', discardFolder: plan.stagedPath ?? null }
}

/**
 * Picks a non-empty user-facing warning message when a checked `.zip` plan cannot open review.
 */
export function startReviewFailureMessage(
  plan: Pick<PublishPlanLike, 'problems'>,
  fallback: string,
): string {
  for (const problem of plan.problems ?? []) {
    const text = problem.text?.trim() || problem.message?.trim()
    if (text) return text
  }
  return fallback
}

export function createPublishFlow<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
  init: PublishFlowInit<TPlan>,
): { flows: PublishFlowMap<TPlan>; flow: PublishFlowRecord<TPlan> } {
  const staged = init.staged === true
  const flow: PublishFlowRecord<TPlan> = {
    id,
    folder: init.folder,
    staged,
    stagingRoot: staged ? (init.stagingRoot ?? init.folder) : null,
    label: init.label ?? null,
    draftId: init.draftId ?? null,
    plan: init.plan ?? null,
    published: false,
    ...(init.agentAsk ? { agentAsk: init.agentAsk } : {}),
    ...(init.next?.length ? { next: init.next } : {}),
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

/**
 * Records a `market.checkFolder` answer on an active flow, adopting `plan.stagedPath` as both
 * `folder` and `stagingRoot` when a `.zip` archive was unpacked into managed staging.
 */
export function adoptPublishFlowPlan<TPlan extends PublishPlanLike = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
  plan: TPlan,
): PublishFlowPlanAdoptResult<TPlan> {
  const flow = flows[id]
  if (!flow) return { flows, discardFolder: plan.stagedPath ?? null }
  if (plan.stagedPath && plan.stagedPath !== flow.folder && plan.stagedPath !== flow.stagingRoot) {
    const discardFolder = flow.staged ? (flow.stagingRoot ?? flow.folder) : null
    return {
      flows: {
        ...flows,
        [id]: {
          ...flow,
          folder: plan.stagedPath,
          staged: true,
          stagingRoot: plan.stagedPath,
          label: plan.sourceLabel ?? flow.label,
          plan,
        },
      },
      discardFolder,
    }
  }
  return {
    flows: {
      ...flows,
      [id]: {
        ...flow,
        plan,
      },
    },
    discardFolder: null,
  }
}

/**
 * Switches a multi-package flow to a chosen candidate subpackage while keeping `staged` and
 * `stagingRoot` intact for staged archives so cancel discards the top-level staging root and
 * "Fix with Agent" never targets temporary staging directories.
 */
export function pickPublishFlowCandidate<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
  pick: PublishFlowCandidatePick,
): PublishFlowMap<TPlan> {
  const flow = flows[id]
  if (!flow) return flows
  const staged = flow.staged
  const stagingRoot = staged ? (flow.stagingRoot ?? flow.folder) : null
  const label = staged
    ? stagedCandidateLabel(flow.label, pick.subpath)
    : (pick.localLabel ?? flow.label)
  return {
    ...flows,
    [id]: {
      ...flow,
      folder: pick.path,
      staged,
      stagingRoot,
      label,
      plan: null,
    },
  }
}

/**
 * Updates a flow after `market.convertFolder` writes a converted Kettu plugin. When conversion ran
 * on a staged source, the host writes the converted package into managed staging (`convertedStaged`
 * is true, or inside the existing `stagingRoot`), so `staged: true`, `stagingRoot`, and the
 * human-readable `label` are preserved and any superseded staging root is discarded.
 */
export function adoptConvertedPublishFlow<TPlan = PublishPlan>(
  flows: PublishFlowMap<TPlan>,
  id: string,
  convertedPath: string,
  localLabel: string,
  convertedStaged = false,
): PublishFlowPlanAdoptResult<TPlan> {
  const flow = flows[id]
  if (!flow) return { flows, discardFolder: convertedStaged ? convertedPath : null }
  const stagingRoot = flow.staged ? (flow.stagingRoot ?? flow.folder) : null
  if (stagingRoot && isInsideRoot(stagingRoot, convertedPath)) {
    return {
      flows: {
        ...flows,
        [id]: {
          ...flow,
          folder: convertedPath,
          staged: true,
          stagingRoot,
          plan: null,
        },
      },
      discardFolder: null,
    }
  }
  if (convertedStaged) {
    return {
      flows: {
        ...flows,
        [id]: {
          ...flow,
          folder: convertedPath,
          staged: true,
          stagingRoot: convertedPath,
          plan: null,
        },
      },
      discardFolder: stagingRoot,
    }
  }
  return {
    flows: {
      ...flows,
      [id]: {
        ...flow,
        folder: convertedPath,
        staged: false,
        stagingRoot: null,
        label: localLabel,
        plan: null,
      },
    },
    discardFolder: stagingRoot,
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
 * Returns the top-level staged root to discard only when the flow was staged and unpublished.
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
  const discardFolder =
    flow.staged && !flow.published && reason !== 'complete'
      ? (flow.stagingRoot ?? flow.folder)
      : null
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
 * without ever discarding the active flow's own folder or top-level staging root.
 */
export function staleCheckStagingToDiscard<TPlan = PublishPlan>(
  nextStagedPath: string | null | undefined,
  currentFlow: PublishFlowRecord<TPlan> | null,
): string | null {
  if (!nextStagedPath) return null
  if (
    currentFlow &&
    (currentFlow.folder === nextStagedPath || currentFlow.stagingRoot === nextStagedPath)
  ) {
    return null
  }
  return nextStagedPath
}

/**
 * Returns the real directory to pass as `projectPath` to `askAgent` for "Fix with Agent", or `null`
 * when the publish flow points at a temporary staged directory or a `.zip` archive file.
 */
export function publishFlowFixProjectPath<TPlan = PublishPlan>(
  flow: Pick<PublishFlowRecord<TPlan>, 'folder' | 'staged'>,
): string | null {
  if (flow.staged) return null
  if (flow.folder.toLowerCase().endsWith('.zip')) return null
  return flow.folder
}

/**
 * Returns the human-readable source label for display and "Fix with Agent" prompts without leaking
 * temporary staging paths when `flow.staged` is true.
 */
export function publishFlowSourceLabel<TPlan = PublishPlan>(
  flow: Pick<PublishFlowRecord<TPlan>, 'folder' | 'staged' | 'label'>,
  fallback = '',
): string {
  if (flow.label) return flow.label
  if (flow.staged) return fallback
  return flow.folder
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
