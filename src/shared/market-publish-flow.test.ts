import { describe, expect, it } from 'vitest'
import {
  canShowPublishFlow,
  closePublishFlowRecord,
  createPublishFlow,
  markPublishFlowPublished,
  patchPublishFlow,
  patchPublishFlowEdits,
  reconcilePublishFlowUnmount,
  staleCheckStagingToDiscard,
  type PublishFlowMap,
} from './market-publish-flow'

interface TestPlan {
  problems: string[]
  stagedPath?: string
}

describe('market publish flow lifecycle', () => {
  it('keeps a local folder flow alive on unmount when navigating to Fix with Agent and back', () => {
    let flows: PublishFlowMap<TestPlan> = {}
    const created = createPublishFlow(flows, 'flow-local', {
      folder: '/workspace/my-skill',
      label: '~/workspace/my-skill',
      plan: { problems: ['Missing description'] },
    })
    flows = created.flows
    flows = patchPublishFlowEdits(flows, 'flow-local', {
      name: 'My Skill',
      line: 'Short summary',
      visibility: 'private',
    })

    // Navigating to "Fix with Agent" unmounts PublishReviewPage.
    const unmount = reconcilePublishFlowUnmount(flows, 'flow-local')
    expect(unmount.closed).toBe(false)
    expect(unmount.discardFolder).toBeNull()
    expect(unmount.flows['flow-local']).toEqual({
      id: 'flow-local',
      folder: '/workspace/my-skill',
      staged: false,
      label: '~/workspace/my-skill',
      draftId: null,
      plan: { problems: ['Missing description'] },
      published: false,
      edits: {
        name: 'My Skill',
        line: 'Short summary',
        visibility: 'private',
      },
    })
    expect(canShowPublishFlow(unmount.flows, 'flow-local')).toBe(true)

    // Returning to PublishReviewPage and re-checking updates the plan while keeping edits.
    flows = patchPublishFlow(unmount.flows, 'flow-local', {
      plan: { problems: [] },
    })
    expect(flows['flow-local']?.plan).toEqual({ problems: [] })
    expect(flows['flow-local']?.edits?.name).toBe('My Skill')
  })

  it('keeps a staged GitHub/zip flow and its staging folder intact across navigation away and back', () => {
    const stagedDir = '/tmp/kettu-publish-staging/abc-123'
    const { flows } = createPublishFlow<TestPlan>({}, 'flow-staged', {
      folder: stagedDir,
      staged: true,
      label: 'github.com/acme/repo@1a2b3c4',
      plan: { problems: ['Invalid version'], stagedPath: stagedDir },
    })

    // Unmounting on Fix with Agent or switching to another page must not destroy flow or staging.
    const firstUnmount = reconcilePublishFlowUnmount(flows, 'flow-staged')
    expect(firstUnmount.closed).toBe(false)
    expect(firstUnmount.discardFolder).toBeNull()
    expect(firstUnmount.flows['flow-staged']?.folder).toBe(stagedDir)
    expect(firstUnmount.flows['flow-staged']?.staged).toBe(true)
    expect(canShowPublishFlow(firstUnmount.flows, 'flow-staged')).toBe(true)

    // Repeated round-trips keep the staged flow intact.
    const secondUnmount = reconcilePublishFlowUnmount(firstUnmount.flows, 'flow-staged')
    expect(secondUnmount.closed).toBe(false)
    expect(secondUnmount.discardFolder).toBeNull()
    expect(secondUnmount.flows['flow-staged']?.folder).toBe(stagedDir)
  })

  it('keeps a draft publish flow alive when navigating to Open session and returning', () => {
    let { flows } = createPublishFlow<TestPlan>({}, 'flow-draft', {
      folder: '/workspace/agent-plugin',
      label: 'agent-plugin',
      draftId: 'draft-42',
      plan: { problems: [] },
    })
    flows = patchPublishFlowEdits(flows, 'flow-draft', { notes: 'Fix edge case' })

    const unmount = reconcilePublishFlowUnmount(flows, 'flow-draft')
    expect(unmount.closed).toBe(false)
    expect(unmount.discardFolder).toBeNull()
    expect(unmount.flows['flow-draft']).toMatchObject({
      id: 'flow-draft',
      folder: '/workspace/agent-plugin',
      draftId: 'draft-42',
      edits: { notes: 'Fix edge case' },
    })
    expect(canShowPublishFlow(unmount.flows, 'flow-draft')).toBe(true)
  })

  it('destroys the flow and discards staging on explicit cancel/leave, idempotently', () => {
    const stagedDir = '/tmp/kettu-publish-staging/cancel-me'
    let { flows } = createPublishFlow<TestPlan>({}, 'flow-staged', {
      folder: stagedDir,
      staged: true,
      label: 'archive.zip',
    })
    flows = createPublishFlow(flows, 'flow-local', {
      folder: '/workspace/local-theme',
      staged: false,
      label: '~/workspace/local-theme',
    }).flows

    // Explicit Cancel on staged flow removes it and returns its staging dir to discard.
    const cancelStaged = closePublishFlowRecord(flows, 'flow-staged', 'cancel')
    expect(cancelStaged.closed).toBe(true)
    expect(cancelStaged.discardFolder).toBe(stagedDir)
    expect(cancelStaged.flows['flow-staged']).toBeUndefined()
    expect(canShowPublishFlow(cancelStaged.flows, 'flow-staged')).toBe(false)
    // Sibling flow is untouched.
    expect(cancelStaged.flows['flow-local']).toBeDefined()
    expect(canShowPublishFlow(cancelStaged.flows, 'flow-local')).toBe(true)

    // Repeating cancel or subsequent unmount is a no-op and never discards twice.
    const cancelAgain = closePublishFlowRecord(cancelStaged.flows, 'flow-staged', 'cancel')
    expect(cancelAgain.closed).toBe(false)
    expect(cancelAgain.discardFolder).toBeNull()
    const unmountAfterCancel = reconcilePublishFlowUnmount(cancelStaged.flows, 'flow-staged')
    expect(unmountAfterCancel.closed).toBe(false)
    expect(unmountAfterCancel.discardFolder).toBeNull()

    // Explicit Cancel on a non-staged local folder removes the flow without discarding the folder.
    const cancelLocal = closePublishFlowRecord(cancelStaged.flows, 'flow-local', 'cancel')
    expect(cancelLocal.closed).toBe(true)
    expect(cancelLocal.discardFolder).toBeNull()
    expect(cancelLocal.flows['flow-local']).toBeUndefined()
  })

  it('destroys the flow on explicit draft discard', () => {
    const { flows } = createPublishFlow<TestPlan>({}, 'flow-draft', {
      folder: '/workspace/draft-pkg',
      draftId: 'draft-9',
    })

    const discarded = closePublishFlowRecord(flows, 'flow-draft', 'discard')
    expect(discarded.closed).toBe(true)
    expect(discarded.discardFolder).toBeNull()
    expect(discarded.flows['flow-draft']).toBeUndefined()
    expect(canShowPublishFlow(discarded.flows, 'flow-draft')).toBe(false)
  })

  it('cleans up completed publish flows on explicit close or unmount without re-discarding staging', () => {
    const stagedDir = '/tmp/kettu-publish-staging/published-1'
    let { flows } = createPublishFlow<TestPlan>({}, 'flow-done-dialog', {
      folder: stagedDir,
      staged: true,
      label: 'bundle.zip',
    })
    flows = createPublishFlow(flows, 'flow-done-unmount', {
      folder: '/tmp/kettu-publish-staging/published-2',
      staged: true,
      label: 'bundle-2.zip',
    }).flows

    // Once publishFolder succeeds, flow stays mounted for PublishLiveDialog, but history skips it.
    flows = markPublishFlowPublished(flows, 'flow-done-dialog')
    expect(flows['flow-done-dialog']?.published).toBe(true)
    expect(canShowPublishFlow(flows, 'flow-done-dialog')).toBe(false)

    // Clicking Done or View listing removes the flow without discarding staging again.
    const completed = closePublishFlowRecord(flows, 'flow-done-dialog', 'complete')
    expect(completed.closed).toBe(true)
    expect(completed.discardFolder).toBeNull()
    expect(completed.flows['flow-done-dialog']).toBeUndefined()

    // Even if a cancel path ran after publish succeeded, staging is not discarded again.
    const publishedThenCancelled = closePublishFlowRecord(
      markPublishFlowPublished(completed.flows, 'flow-done-unmount'),
      'flow-done-unmount',
      'cancel',
    )
    expect(publishedThenCancelled.closed).toBe(true)
    expect(publishedThenCancelled.discardFolder).toBeNull()

    // Leaving the post-publish dialog via sidebar/shortcut cleans up the completed flow on unmount.
    const published = markPublishFlowPublished(completed.flows, 'flow-done-unmount')
    const unmountDone = reconcilePublishFlowUnmount(published, 'flow-done-unmount')
    expect(unmountDone.closed).toBe(true)
    expect(unmountDone.discardFolder).toBeNull()
    expect(unmountDone.flows['flow-done-unmount']).toBeUndefined()
  })

  it('discards stale check staging directories only when they are not the active flow folder', () => {
    const activeStaged = '/tmp/kettu-publish-staging/active'
    const staleStaged = '/tmp/kettu-publish-staging/stale'
    const { flow: zipFlow } = createPublishFlow<TestPlan>({}, 'flow-zip', {
      folder: '/Users/dev/archive.zip',
      staged: false,
    })
    const { flow: stagedFlow } = createPublishFlow<TestPlan>({}, 'flow-staged', {
      folder: activeStaged,
      staged: true,
    })

    // Flow already closed while check was in flight: discard staged output.
    expect(staleCheckStagingToDiscard(staleStaged, null)).toBe(staleStaged)
    // User left before check adopted a local zip's staged dir: discard unadopted staged dir.
    expect(staleCheckStagingToDiscard(staleStaged, zipFlow)).toBe(staleStaged)
    // Active flow already owns this staged dir: never discard it.
    expect(staleCheckStagingToDiscard(activeStaged, stagedFlow)).toBeNull()
    // No stagedPath on check reply: nothing to discard.
    expect(staleCheckStagingToDiscard(undefined, zipFlow)).toBeNull()
    expect(staleCheckStagingToDiscard(null, null)).toBeNull()
  })

  it('ignores patches and marks on unknown flow ids', () => {
    const flows: PublishFlowMap<TestPlan> = {}
    expect(patchPublishFlow(flows, 'missing', { label: 'x' })).toBe(flows)
    expect(patchPublishFlowEdits(flows, 'missing', { handle: 'alice' })).toBe(flows)
    expect(markPublishFlowPublished(flows, 'missing')).toBe(flows)
    expect(canShowPublishFlow(flows, 'missing')).toBe(false)
  })
})
