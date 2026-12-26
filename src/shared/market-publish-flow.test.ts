import { describe, expect, it } from 'vitest'
import {
  adoptConvertedPublishFlow,
  adoptPublishFlowPlan,
  canShowPublishFlow,
  classifySheetPlan,
  closePublishFlowRecord,
  createPublishFlow,
  createPublishSheetRequestGuard,
  markPublishFlowPublished,
  patchPublishFlow,
  patchPublishFlowEdits,
  pickPublishFlowCandidate,
  publishFlowFixProjectPath,
  publishFlowSourceLabel,
  reconcilePublishFlowUnmount,
  reviewInitFromPlan,
  staleCheckStagingToDiscard,
  startReviewFailureMessage,
  type PublishFlowMap,
  type PublishPlanLike,
} from './market-publish-flow'

interface TestPlan extends PublishPlanLike {
  ask?: { id: string } | null
  convertible?: 'claude-code' | 'codex'
  candidates?: { kind: string; name: string; subpath: string; path?: string }[]
  problems: { text?: string; message?: string }[]
  stagedPath?: string
  sourceLabel?: string
  github?: { owner: string; repo: string }
}

describe('market publish flow lifecycle', () => {
  it('keeps a local folder flow alive on unmount when navigating to Fix with Agent and back', () => {
    let flows: PublishFlowMap<TestPlan> = {}
    const created = createPublishFlow(flows, 'flow-local', {
      folder: '/workspace/my-skill',
      label: '~/workspace/my-skill',
      plan: { problems: [{ message: 'Missing description' }] },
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
      stagingRoot: null,
      label: '~/workspace/my-skill',
      draftId: null,
      plan: { problems: [{ message: 'Missing description' }] },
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
      plan: { problems: [{ message: 'Invalid version' }], stagedPath: stagedDir },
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
    expect(pickPublishFlowCandidate(flows, 'missing', { path: '/x' })).toBe(flows)
    expect(markPublishFlowPublished(flows, 'missing')).toBe(flows)
    expect(canShowPublishFlow(flows, 'missing')).toBe(false)
  })
})

describe('multi-package .zip publish flows', () => {
  it('routes Web multi-package .zip plans straight to review while keeping GitHub candidates in sheet', () => {
    const stagedDir = '/tmp/kettu-publish-staging/web-zip-1'
    const zipCandidates = [
      { kind: 'skill', name: 'Skill A', subpath: 'skills/a', path: `${stagedDir}/skills/a` },
      { kind: 'theme', name: 'Theme B', subpath: 'themes/b', path: `${stagedDir}/themes/b` },
    ]
    const webZipPlan: TestPlan = {
      ask: null,
      problems: [],
      candidates: zipCandidates,
      stagedPath: stagedDir,
      sourceLabel: 'bundle.zip',
    }

    // Web PublishSheet & StartReview both adopt the staged multi-package zip into PublishReviewPage.
    const expectedInit = {
      folder: stagedDir,
      staged: true,
      stagingRoot: stagedDir,
      label: 'bundle.zip',
      plan: webZipPlan,
    }
    const sheetAction = classifySheetPlan(webZipPlan)
    expect(sheetAction).toEqual({
      kind: 'review',
      init: expectedInit,
    })
    expect(reviewInitFromPlan(webZipPlan)).toEqual(expectedInit)

    // Unstaged GitHub multi-package repo stays in PublishSheet's inline repo picker.
    const githubPlan: TestPlan = {
      ask: null,
      problems: [],
      candidates: [
        { kind: 'skill', name: 'Skill A', subpath: 'skills/a' },
        { kind: 'theme', name: 'Theme B', subpath: 'themes/b' },
      ],
      sourceLabel: 'github.com/acme/packs@1a2b3c4',
      github: { owner: 'acme', repo: 'packs' },
    }
    expect(reviewInitFromPlan(githubPlan)).toBeNull()
    expect(classifySheetPlan(githubPlan)).toEqual({
      kind: 'github-candidates',
      source: 'acme/packs',
      items: githubPlan.candidates,
    })

    // Non-GitHub plan that cannot open review fails cleanly and reports any leftover staging path.
    const brokenStaged: TestPlan = {
      ask: null,
      problems: [],
      stagedPath: '/tmp/kettu-publish-staging/orphan',
    }
    expect(reviewInitFromPlan(brokenStaged)).toBeNull()
    expect(classifySheetPlan(brokenStaged)).toEqual({
      kind: 'failed',
      discardFolder: '/tmp/kettu-publish-staging/orphan',
    })
  })

  it('never produces an empty StartReview warning toast when a .zip plan fails without problems', () => {
    expect(
      startReviewFailureMessage({ problems: [] }, 'Check that the archive contains a manifest.'),
    ).toBe('Check that the archive contains a manifest.')
    expect(
      startReviewFailureMessage(
        { problems: [{ text: '   ', message: '' }] },
        'Check that the archive contains a manifest.',
      ),
    ).toBe('Check that the archive contains a manifest.')
    expect(
      startReviewFailureMessage(
        { problems: [{ message: 'Raw error', text: 'Localized error' }] },
        'Fallback',
      ),
    ).toBe('Localized error')
    expect(startReviewFailureMessage({ problems: [{ message: 'Raw error' }] }, 'Fallback')).toBe(
      'Raw error',
    )
  })

  it('keeps staged=true, tracks top-level stagingRoot, cleans up on cancel, and shields Fix with Agent for desktop/web .zip candidates', () => {
    const stagedRoot = '/tmp/kettu-publish-staging/zip-multi-42'
    const skillSubdir = `${stagedRoot}/skills/alpha`

    // 1. Desktop starts from a local .zip file path before checkFolder unpacks it.
    let { flows } = createPublishFlow<TestPlan>({}, 'flow-zip', {
      folder: '/Users/dev/Downloads/bundle.zip',
      label: '~/Downloads/bundle.zip',
    })
    expect(publishFlowFixProjectPath(flows['flow-zip']!)).toBeNull()

    // 2. Host unpacks the .zip and returns multi-package candidates with stagedPath.
    const adoptedRoot = adoptPublishFlowPlan(flows, 'flow-zip', {
      ask: null,
      problems: [],
      candidates: [
        { kind: 'skill', name: 'Alpha', subpath: 'skills/alpha', path: skillSubdir },
        {
          kind: 'theme',
          name: 'Beta',
          subpath: 'themes/beta',
          path: `${stagedRoot}/themes/beta`,
        },
      ],
      stagedPath: stagedRoot,
      sourceLabel: 'bundle.zip',
    })
    flows = adoptedRoot.flows
    expect(adoptedRoot.discardFolder).toBeNull()
    expect(flows['flow-zip']).toMatchObject({
      folder: stagedRoot,
      staged: true,
      stagingRoot: stagedRoot,
      label: 'bundle.zip',
    })

    // 3. Picking a candidate keeps staged=true and preserves top-level stagingRoot & clean label.
    flows = pickPublishFlowCandidate(flows, 'flow-zip', {
      path: skillSubdir,
      subpath: 'skills/alpha',
      localLabel: skillSubdir,
    })
    expect(flows['flow-zip']).toMatchObject({
      folder: skillSubdir,
      staged: true,
      stagingRoot: stagedRoot,
      label: 'bundle.zip/skills/alpha',
      plan: null,
    })

    // 4. Re-checking the picked subpackage keeps staging ownership intact.
    const checkedCandidate = adoptPublishFlowPlan(flows, 'flow-zip', {
      ask: { id: 'ask-1' },
      problems: [{ text: 'Missing description' }],
    })
    flows = checkedCandidate.flows
    expect(checkedCandidate.discardFolder).toBeNull()
    expect(flows['flow-zip']).toMatchObject({
      folder: skillSubdir,
      staged: true,
      stagingRoot: stagedRoot,
      label: 'bundle.zip/skills/alpha',
    })

    // 5. Fix with Agent must NOT target the temporary staging directory or leak its path.
    expect(publishFlowFixProjectPath(flows['flow-zip']!)).toBeNull()
    expect(publishFlowSourceLabel(flows['flow-zip']!, 'Publish')).toBe('bundle.zip/skills/alpha')
    expect(
      publishFlowSourceLabel({ folder: skillSubdir, staged: true, label: null }, 'Publish'),
    ).toBe('Publish')

    // 6. Stale check reply referencing the active flow's stagingRoot must not discard it.
    expect(staleCheckStagingToDiscard(stagedRoot, flows['flow-zip']!)).toBeNull()
    expect(
      staleCheckStagingToDiscard('/tmp/kettu-publish-staging/unrelated', flows['flow-zip']!),
    ).toBe('/tmp/kettu-publish-staging/unrelated')

    // 7. Navigating away keeps the picked candidate flow and staging root alive (#7699 compat).
    const unmount = reconcilePublishFlowUnmount(flows, 'flow-zip')
    expect(unmount.closed).toBe(false)
    expect(unmount.discardFolder).toBeNull()
    expect(canShowPublishFlow(unmount.flows, 'flow-zip')).toBe(true)

    // 8. Explicit cancel/leave discards the TOP-LEVEL stagingRoot, not just the subpackage.
    const cancelled = closePublishFlowRecord(unmount.flows, 'flow-zip', 'cancel')
    expect(cancelled.closed).toBe(true)
    expect(cancelled.discardFolder).toBe(stagedRoot)
    expect(canShowPublishFlow(cancelled.flows, 'flow-zip')).toBe(false)
  })

  it('points Fix with Agent to the real directory and skips staging discard for local multi-package folders', () => {
    let { flows } = createPublishFlow<TestPlan>({}, 'flow-monorepo', {
      folder: '/Users/dev/monorepo',
      label: '~/monorepo',
    })

    flows = pickPublishFlowCandidate(flows, 'flow-monorepo', {
      path: '/Users/dev/monorepo/skills/alpha',
      subpath: 'skills/alpha',
      localLabel: '~/monorepo/skills/alpha',
    })

    expect(flows['flow-monorepo']).toMatchObject({
      folder: '/Users/dev/monorepo/skills/alpha',
      staged: false,
      stagingRoot: null,
      label: '~/monorepo/skills/alpha',
      plan: null,
    })
    expect(publishFlowFixProjectPath(flows['flow-monorepo']!)).toBe(
      '/Users/dev/monorepo/skills/alpha',
    )
    expect(publishFlowSourceLabel(flows['flow-monorepo']!)).toBe('~/monorepo/skills/alpha')

    const cancelled = closePublishFlowRecord(flows, 'flow-monorepo', 'cancel')
    expect(cancelled.closed).toBe(true)
    expect(cancelled.discardFolder).toBeNull()
  })

  it('preserves staged=true, stagingRoot, and clean label when converting a staged folder into a new managed staging dir (#7693)', () => {
    const originalRoot = '/tmp/kettu-publish-staging/uuid-original'
    const convertedRoot = '/tmp/kettu-publish-staging/uuid-converted'

    // 1. Root-level staged GitHub/zip plugin converted into a fresh PublishStaging directory.
    const rootCreated = createPublishFlow<TestPlan>({}, 'flow-root', {
      folder: originalRoot,
      staged: true,
      stagingRoot: originalRoot,
      label: 'github.com/acme/claude-plugin@1a2b3c4',
    })
    const adopted = adoptConvertedPublishFlow(
      rootCreated.flows,
      'flow-root',
      convertedRoot,
      convertedRoot,
      true,
    )
    expect(adopted.discardFolder).toBe(originalRoot)
    expect(adopted.flows['flow-root']).toMatchObject({
      folder: convertedRoot,
      staged: true,
      stagingRoot: convertedRoot,
      label: 'github.com/acme/claude-plugin@1a2b3c4',
      plan: null,
    })
    // Fix with Agent and display label never leak the temporary staging path.
    expect(publishFlowFixProjectPath(adopted.flows['flow-root']!)).toBeNull()
    expect(publishFlowSourceLabel(adopted.flows['flow-root']!, 'Publish')).toBe(
      'github.com/acme/claude-plugin@1a2b3c4',
    )

    // Cancelling after conversion discards the NEW converted staging directory.
    const cancelled = closePublishFlowRecord(adopted.flows, 'flow-root', 'cancel')
    expect(cancelled.closed).toBe(true)
    expect(cancelled.discardFolder).toBe(convertedRoot)

    // 2. Multi-package .zip subpackage converted into a fresh PublishStaging directory.
    const subCreated = createPublishFlow<TestPlan>({}, 'flow-sub-staged', {
      folder: `${originalRoot}/plugins/claude-pack`,
      staged: true,
      stagingRoot: originalRoot,
      label: 'bundle.zip/plugins/claude-pack',
    })
    const subAdopted = adoptConvertedPublishFlow(
      subCreated.flows,
      'flow-sub-staged',
      convertedRoot,
      convertedRoot,
      true,
    )
    expect(subAdopted.discardFolder).toBe(originalRoot)
    expect(subAdopted.flows['flow-sub-staged']).toMatchObject({
      folder: convertedRoot,
      staged: true,
      stagingRoot: convertedRoot,
      label: 'bundle.zip/plugins/claude-pack',
      plan: null,
    })
    expect(
      closePublishFlowRecord(subAdopted.flows, 'flow-sub-staged', 'cancel').discardFolder,
    ).toBe(convertedRoot)

    // 3. Flow closed while staged conversion was in flight discards the orphaned staged directory.
    const orphanStaged = adoptConvertedPublishFlow(
      {},
      'closed-flow',
      convertedRoot,
      convertedRoot,
      true,
    )
    expect(orphanStaged.discardFolder).toBe(convertedRoot)
    const orphanLocal = adoptConvertedPublishFlow(
      {},
      'closed-flow',
      '/Users/dev/plugin-kettu',
      '~/plugin-kettu',
      false,
    )
    expect(orphanLocal.discardFolder).toBeNull()

    // 4. Non-staged local folder conversion keeps staged=false, updates label, and never discards.
    const localCreated = createPublishFlow<TestPlan>({}, 'flow-local', {
      folder: '/Users/dev/my-plugin',
      staged: false,
      label: '~/my-plugin',
    })
    const localAdopted = adoptConvertedPublishFlow(
      localCreated.flows,
      'flow-local',
      '/Users/dev/my-plugin-kettu',
      '~/my-plugin-kettu',
      false,
    )
    expect(localAdopted.discardFolder).toBeNull()
    expect(localAdopted.flows['flow-local']).toMatchObject({
      folder: '/Users/dev/my-plugin-kettu',
      staged: false,
      stagingRoot: null,
      label: '~/my-plugin-kettu',
      plan: null,
    })
    expect(publishFlowFixProjectPath(localAdopted.flows['flow-local']!)).toBe(
      '/Users/dev/my-plugin-kettu',
    )
    expect(
      closePublishFlowRecord(localAdopted.flows, 'flow-local', 'cancel').discardFolder,
    ).toBeNull()
  })

  it('preserves stagingRoot when converting a subpackage inside a staged archive, and discards root when output is outside', () => {
    const stagedRoot = '/tmp/kettu-publish-staging/conv-1'
    const { flows } = createPublishFlow<TestPlan>({}, 'flow-sub', {
      folder: `${stagedRoot}/plugins/claude-pack`,
      staged: true,
      stagingRoot: stagedRoot,
      label: 'bundle.zip/plugins/claude-pack',
    })

    // Conversion writes sibling `${root}-kettu` inside stagedRoot: do NOT delete stagedRoot!
    const insideResult = adoptConvertedPublishFlow(
      flows,
      'flow-sub',
      `${stagedRoot}/plugins/claude-pack-kettu`,
      `${stagedRoot}/plugins/claude-pack-kettu`,
    )
    expect(insideResult.discardFolder).toBeNull()
    expect(insideResult.flows['flow-sub']).toMatchObject({
      folder: `${stagedRoot}/plugins/claude-pack-kettu`,
      staged: true,
      stagingRoot: stagedRoot,
      label: 'bundle.zip/plugins/claude-pack',
      plan: null,
    })
    expect(publishFlowFixProjectPath(insideResult.flows['flow-sub']!)).toBeNull()

    // Non-staged fallback (e.g. legacy host writing outside stagedRoot without staged=true).
    const rootCreated = createPublishFlow<TestPlan>({}, 'flow-root', {
      folder: stagedRoot,
      staged: true,
      stagingRoot: stagedRoot,
      label: 'plugin.zip',
    })
    const outsideResult = adoptConvertedPublishFlow(
      rootCreated.flows,
      'flow-root',
      `${stagedRoot}-kettu`,
      '~/plugin-kettu',
    )
    expect(outsideResult.discardFolder).toBe(stagedRoot)
    expect(outsideResult.flows['flow-root']).toMatchObject({
      folder: `${stagedRoot}-kettu`,
      staged: false,
      stagingRoot: null,
      label: '~/plugin-kettu',
      plan: null,
    })
  })
})

describe('PublishSheet request sequence guard', () => {
  it('drops superseded fetch responses and reports their staging dirs for discard', () => {
    const guard = createPublishSheetRequestGuard()
    const seqA = guard.begin()
    const seqB = guard.begin()

    const planB: TestPlan = {
      ask: null,
      problems: [],
      candidates: [{ kind: 'skill', name: 'Skill B', subpath: 'skills/b' }],
      github: { owner: 'acme', repo: 'repo-b' },
    }
    const planA: TestPlan = {
      ask: { id: 'ask-a' },
      problems: [],
      stagedPath: '/tmp/kettu-publish-staging/repo-a',
      sourceLabel: 'github.com/acme/repo-a@1111111',
    }

    // Newer request B arrives first and is adopted.
    expect(guard.isCurrent(seqB)).toBe(true)
    expect(guard.settle(seqB, planB)).toEqual({
      kind: 'github-candidates',
      source: 'acme/repo-b',
      items: planB.candidates,
    })

    // Older request A arrives later: it must NOT open review, and its staging dir must be discarded.
    expect(guard.isCurrent(seqA)).toBe(false)
    expect(guard.settle(seqA, planA)).toEqual({
      kind: 'stale',
      discardFolder: '/tmp/kettu-publish-staging/repo-a',
    })
  })

  it('discards in-flight staged responses on sheet close or tab invalidation, and stays stale across reopen', () => {
    const guard = createPublishSheetRequestGuard()
    const seq1 = guard.begin()
    guard.invalidate()
    expect(guard.isOpen()).toBe(true)
    expect(guard.isCurrent(seq1)).toBe(false)
    expect(
      guard.settle(seq1, {
        ask: { id: 'ask-1' },
        problems: [],
        stagedPath: '/tmp/kettu-publish-staging/tab-switch',
      }),
    ).toEqual({
      kind: 'stale',
      discardFolder: '/tmp/kettu-publish-staging/tab-switch',
    })

    const seq2 = guard.begin()
    guard.close()
    expect(guard.isOpen()).toBe(false)
    expect(guard.isCurrent(seq2)).toBe(false)
    expect(
      guard.settle(seq2, {
        ask: { id: 'ask-2' },
        problems: [],
        stagedPath: '/tmp/kettu-publish-staging/closed',
      }),
    ).toEqual({
      kind: 'stale',
      discardFolder: '/tmp/kettu-publish-staging/closed',
    })

    // Reopening (e.g. StrictMode remount) restores open state without reviving closed requests.
    guard.reopen()
    expect(guard.isOpen()).toBe(true)
    expect(guard.isCurrent(seq2)).toBe(false)
    const seq3 = guard.begin()
    expect(guard.isCurrent(seq3)).toBe(true)
  })
})
