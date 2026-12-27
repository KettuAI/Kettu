import { describe, expect, it, vi } from 'vitest'
import { createUnsavedGuardController } from './unsaved-guard'
import type { WireWorkflowEntry, Workflow } from './workflow'
import {
  addParallelSplit,
  defaultWorkflowYaml,
  inspectWorkflowYaml,
  locateWorkflowProblem,
  moveWorkflowStep,
  patchWorkflowMeta,
  patchWorkflowStep,
  planWorkflowStepMove,
} from './workflow-ast'
import { prepareWorkflowYamlForHost } from './workflow-parallel'
import {
  beginWorkflowEditorSave,
  createWorkflowEditorDraftState,
  editWorkflowEditorDraft,
  failWorkflowEditorSave,
  hydrateWorkflowEditorDraft,
  isWorkflowDraftDirty,
  isWorkflowEditorDirty,
  isWorkflowEditorDraftDirty,
  isWorkflowEditorReady,
  mergeWorkflowProblems,
  needsWorkflowEditorSave,
  normalizeWorkflowDraftYaml,
  resolveWorkflowAiPlanProjectPath,
  resolveWorkflowAiRewrite,
  resolveWorkflowAiRewriteApplication,
  resolveWorkflowEditorInitialYaml,
  resolveWorkflowEditorLoadState,
  resolveWorkflowEditorRead,
  resolveWorkflowEditorReadError,
  resolveWorkflowEditorRunNow,
  resolveWorkflowEditorSaveGuard,
  resolveWorkflowRunNowTarget,
  resolveWorkflowValidationError,
  selectWorkflowEditorProject,
  settleWorkflowEditorSave,
  type WorkflowEditorLoadState,
  type WorkflowEditorProjectCandidate,
  type WorkflowEditorReadRecord,
  shownFieldText,
  type TypedText,
} from './workflow-editor'

const HOST_LINUX = '0123456789abcdef0123456789abcdef'
const HOST_WIN = 'fedcba9876543210fedcba9876543210'
const HOST_EMPTY = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

const VALID_WORKFLOW: Workflow = {
  format: 2,
  name: 'Ship',
  shortName: 'Ship',
  description: 'Build and review',
  when: 'When shipping a change',
  locales: {},
  sendBackLimit: 2,
  steps: [
    {
      id: 'implement',
      name: 'Implement',
      mode: 'auto',
      by: 'agent',
      handIn: 'note',
      prompt: 'Build the change',
      outcomes: [{ name: 'Done', to: [], end: 'done', limit: null }],
      youReview: false,
      hint: null,
      reviewOf: [],
      tools: { mcp: [], skills: [] },
    },
  ],
}

describe('workflow-editor shared helpers (#6398, #6410)', () => {
  describe('host-scoped project selection (#6410)', () => {
    const mixedProjects: WorkflowEditorProjectCandidate[] = [
      { path: 'C:\\Users\\dev\\local-missing', missing: true, archivedAt: null },
      { path: 'C:\\Users\\dev\\local-archived', missing: false, archivedAt: 1_700_000_000 },
      { path: 'C:\\Users\\dev\\local-app', missing: false, archivedAt: null },
      { path: `kettu-host:${HOST_LINUX}:/srv/missing`, missing: true, archivedAt: null },
      { path: `kettu-host:${HOST_LINUX}:/srv/archived`, missing: false, archivedAt: 1_700_000_100 },
      { path: `kettu-host:${HOST_LINUX}:/srv/backend`, missing: false, archivedAt: null },
      { path: `kettu-host:${HOST_WIN}:D:\\work\\service`, missing: false, archivedAt: null },
    ]

    it('selects only active non-missing projects on the local host when hostId is null', () => {
      const selected = selectWorkflowEditorProject(mixedProjects, null)
      expect(selected).toEqual({
        project: mixedProjects[2],
        qualifiedPath: 'C:\\Users\\dev\\local-app',
        hostLocalPath: 'C:\\Users\\dev\\local-app',
      })
      expect(resolveWorkflowRunNowTarget(mixedProjects, null)).toEqual({
        projectPath: 'C:\\Users\\dev\\local-app',
        hostId: null,
      })
      expect(resolveWorkflowAiPlanProjectPath(mixedProjects, null)).toBe(
        'C:\\Users\\dev\\local-app',
      )
    })

    it('isolates remote POSIX host selection from local Windows projects sorted first', () => {
      const selected = selectWorkflowEditorProject(mixedProjects, HOST_LINUX)
      expect(selected).toEqual({
        project: mixedProjects[5],
        qualifiedPath: `kettu-host:${HOST_LINUX}:/srv/backend`,
        hostLocalPath: '/srv/backend',
      })
      expect(resolveWorkflowRunNowTarget(mixedProjects, HOST_LINUX)).toEqual({
        projectPath: `kettu-host:${HOST_LINUX}:/srv/backend`,
        hostId: HOST_LINUX,
      })
      expect(resolveWorkflowAiPlanProjectPath(mixedProjects, HOST_LINUX)).toBe('/srv/backend')
    })

    it('isolates remote Windows host selection and strips its host qualifier', () => {
      const selected = selectWorkflowEditorProject(mixedProjects, HOST_WIN)
      expect(selected).toEqual({
        project: mixedProjects[6],
        qualifiedPath: `kettu-host:${HOST_WIN}:D:\\work\\service`,
        hostLocalPath: 'D:\\work\\service',
      })
      expect(resolveWorkflowRunNowTarget(mixedProjects, HOST_WIN)).toEqual({
        projectPath: `kettu-host:${HOST_WIN}:D:\\work\\service`,
        hostId: HOST_WIN,
      })
      expect(resolveWorkflowAiPlanProjectPath(mixedProjects, HOST_WIN)).toBe('D:\\work\\service')
    })

    it('returns null and omits projectPath when the target remote host has no active projects', () => {
      const withOnlyInvalidRemote: WorkflowEditorProjectCandidate[] = [
        ...mixedProjects,
        { path: `kettu-host:${HOST_EMPTY}:/srv/gone`, missing: true, archivedAt: null },
        { path: `kettu-host:${HOST_EMPTY}:/srv/old`, missing: false, archivedAt: 1_700_000_200 },
      ]
      expect(selectWorkflowEditorProject(withOnlyInvalidRemote, HOST_EMPTY)).toBeNull()
      expect(resolveWorkflowRunNowTarget(withOnlyInvalidRemote, HOST_EMPTY)).toEqual({
        projectPath: null,
        hostId: HOST_EMPTY,
      })
      expect(resolveWorkflowAiPlanProjectPath(withOnlyInvalidRemote, HOST_EMPTY)).toBeUndefined()
    })

    it('does not leak remote projects to a local editor when no local projects exist', () => {
      const remoteOnly: WorkflowEditorProjectCandidate[] = [
        { path: `kettu-host:${HOST_LINUX}:/srv/backend`, missing: false, archivedAt: null },
        { path: `kettu-host:${HOST_WIN}:D:\\work\\service`, missing: false, archivedAt: null },
      ]
      expect(selectWorkflowEditorProject(remoteOnly, null)).toBeNull()
      expect(resolveWorkflowRunNowTarget(remoteOnly, null)).toEqual({
        projectPath: null,
        hostId: null,
      })
      expect(resolveWorkflowAiPlanProjectPath(remoteOnly, null)).toBeUndefined()
    })

    it('ignores malformed kettu-host qualifiers and blank paths for both local and remote hosts', () => {
      const malformed: WorkflowEditorProjectCandidate[] = [
        { path: '', missing: false, archivedAt: null },
        { path: '   ', missing: false, archivedAt: null },
        { path: 'kettu-host:not-a-hex-id:/srv/app', missing: false, archivedAt: null },
        { path: `kettu-host:${HOST_LINUX}:`, missing: false, archivedAt: null },
        { path: `kettu-host:${HOST_LINUX}:   `, missing: false, archivedAt: null },
      ]
      expect(selectWorkflowEditorProject(malformed, null)).toBeNull()
      expect(selectWorkflowEditorProject(malformed, HOST_LINUX)).toBeNull()
    })
  })

  describe('workflows.plan rewrite validation (#6398)', () => {
    it('accepts a valid workflow response and preserves exact YAML text', () => {
      const yaml = 'format: 2\nname: Ship\nsteps: []\n'
      expect(
        resolveWorkflowAiRewrite({
          yaml,
          workflow: VALID_WORKFLOW,
          summary: '  Added review gate.  ',
          problems: [],
        }),
      ).toEqual({
        ok: true,
        yaml,
        summary: 'Added review gate.',
      })
    })

    it('rejects missing workflow with empty YAML and surfaces the first problem message', () => {
      expect(
        resolveWorkflowAiRewrite({
          yaml: '',
          workflow: null,
          summary: 'Here is a text-only explanation',
          problems: [{ at: 'yaml', message: 'No workflow YAML block returned by model.' }],
        }),
      ).toEqual({
        ok: false,
        message: 'No workflow YAML block returned by model.',
      })
    })

    it('rejects responses carrying validation problems even when workflow and YAML are present', () => {
      expect(
        resolveWorkflowAiRewrite({
          yaml: 'format: 2\nname: Broken\n',
          workflow: VALID_WORKFLOW,
          summary: 'Updated steps',
          problems: [
            { at: 'steps.0', message: '   ' },
            { at: 'steps.1', message: 'Unknown target step "missing".' },
          ],
        }),
      ).toEqual({
        ok: false,
        message: 'Unknown target step "missing".',
      })
    })

    it('rejects whitespace-only YAML even when workflow is non-null and problems is empty', () => {
      expect(
        resolveWorkflowAiRewrite({
          yaml: '   \n\t  ',
          workflow: VALID_WORKFLOW,
          summary: 'Done',
          problems: [],
        }),
      ).toEqual({
        ok: false,
        message: null,
      })
    })

    it('returns null message when workflow is null and no problem details were returned', () => {
      expect(
        resolveWorkflowAiRewrite({
          yaml: 'format: 2\nname: Demo\n',
          workflow: null,
          summary: '',
          problems: [],
        }),
      ).toEqual({
        ok: false,
        message: null,
      })
    })
  })

  describe('workflow editor unsaved draft & YAML validation guard (#6200)', () => {
    it('tracks dirty state against normalized baseline and clears dirty when reverted', () => {
      const loaded = defaultWorkflowYaml()
      expect(isWorkflowDraftDirty(loaded, loaded)).toBe(false)

      // Windows CRLF loaded baseline matches CodeMirror LF text without false dirtiness.
      const loadedCrlf = loaded.replace(/\n/g, '\r\n')
      expect(normalizeWorkflowDraftYaml(loadedCrlf)).toBe(normalizeWorkflowDraftYaml(loaded))
      expect(isWorkflowDraftDirty(loaded, loadedCrlf)).toBe(false)

      // Modifying metadata marks dirty; reverting back clears dirty automatically.
      const edited = patchWorkflowMeta(loaded, { name: 'Updated Flow' })
      expect(isWorkflowDraftDirty(edited, loaded)).toBe(true)

      const reverted = patchWorkflowMeta(edited, { name: 'Feature Delivery Flow' })
      expect(isWorkflowDraftDirty(reverted, loaded)).toBe(false)

      // Adding a YAML comment marks dirty; removing it clears dirty.
      const withComment = `# release workflow\n${loaded}`
      expect(isWorkflowDraftDirty(withComment, loaded)).toBe(true)
      expect(isWorkflowDraftDirty(loaded, loaded)).toBe(false)
    })

    it('surfaces syntax errors, structural YAML problems, and server problems cleanly', () => {
      const valid = defaultWorkflowYaml()
      expect(resolveWorkflowValidationError(inspectWorkflowYaml(valid))).toBeNull()

      const brokenSyntax = 'format: 2\nname: [unclosed\n'
      const syntaxErr = resolveWorkflowValidationError(inspectWorkflowYaml(brokenSyntax))
      expect(syntaxErr).toBeTruthy()
      expect(syntaxErr).not.toMatch(/^yaml:/)

      const missingSteps = 'format: 2\nname: Empty Flow\nsteps: []\n'
      expect(resolveWorkflowValidationError(inspectWorkflowYaml(missingSteps))).toBe(
        'steps: must have at least one step',
      )

      const serverOnly = resolveWorkflowValidationError(inspectWorkflowYaml(valid), [
        { at: 'steps[0].prompt', message: 'server rejected prompt' },
      ])
      expect(serverOnly).toBe('steps[0].prompt: server rejected prompt')
    })

    it('blocks Save in UnsavedGuard when YAML is invalid and proceeds once valid save clears dirty', async () => {
      const ctrl = createUnsavedGuardController()
      let baseline = defaultWorkflowYaml()
      let draft = 'format: 2\nname: Broken\nsteps: []\n'
      const saveAndApprove = vi.fn(async () => {
        const err = resolveWorkflowValidationError(inspectWorkflowYaml(draft))
        if (err) return false
        baseline = draft
        return true
      })

      ctrl.register({
        id: 'workflow-editor',
        scope: 'main',
        isDirty: () => isWorkflowDraftDirty(draft, baseline),
        getName: () => inspectWorkflowYaml(draft).view?.name || 'Workflow',
        getValidationError: () => resolveWorkflowValidationError(inspectWorkflowYaml(draft)),
        save: saveAndApprove,
      })

      // Leaving while YAML has validation error pauses navigation and reports error reason.
      const leave = vi.fn()
      expect(ctrl.guard('main', leave)).toBe(false)
      expect(ctrl.getSnapshot().pending).toMatchObject({
        name: 'Broken',
        validationError: 'steps: must have at least one step',
        saving: false,
      })

      // Attempting Save while invalid keeps prompt open and never runs saveAndApprove.
      await ctrl.answer('save')
      expect(saveAndApprove).not.toHaveBeenCalled()
      expect(leave).not.toHaveBeenCalled()
      expect(ctrl.getSnapshot().pending?.validationError).toBe('steps: must have at least one step')

      // Cancel keeps user in editor; fixing YAML clears validationError and allows Save to proceed.
      await ctrl.answer('cancel')
      expect(ctrl.getSnapshot().pending).toBeNull()

      draft = patchWorkflowMeta(baseline, { name: 'Shipped Flow' })
      ctrl.notifyDirtyChange()
      expect(ctrl.guard('main', leave)).toBe(false)
      expect(ctrl.getSnapshot().pending).toMatchObject({
        name: 'Shipped Flow',
        validationError: null,
      })

      await ctrl.answer('save')
      expect(saveAndApprove).toHaveBeenCalledTimes(1)
      expect(leave).toHaveBeenCalledTimes(1)
      expect(ctrl.hasDirty('main')).toBe(false)
    })

    it('stays in editor if user edits YAML while saveAndApprove is in flight', async () => {
      const ctrl = createUnsavedGuardController()
      let baseline = defaultWorkflowYaml()
      let draft = patchWorkflowMeta(baseline, { name: 'First Edit' })
      let resolveSave!: () => void

      ctrl.register({
        id: 'workflow-editor',
        scope: 'main',
        isDirty: () => isWorkflowDraftDirty(draft, baseline),
        getName: () => 'First Edit',
        save: () =>
          new Promise<boolean>((resolve) => {
            const snapshot = draft
            resolveSave = () => {
              baseline = snapshot
              resolve(!isWorkflowDraftDirty(draft, baseline))
            }
          }),
      })

      const leave = vi.fn()
      expect(ctrl.guard('main', leave)).toBe(false)
      const pendingAnswer = ctrl.answer('save')

      // User continues editing before save settles.
      draft = patchWorkflowMeta(draft, { name: 'Second Edit' })
      resolveSave()
      await pendingAnswer

      expect(leave).not.toHaveBeenCalled()
      expect(ctrl.hasDirty('main')).toBe(true)
    })
  })

  describe('existing workflow read failure overwrite guard (#7689)', () => {
    const makeEntry = (overrides: Partial<WireWorkflowEntry> = {}): WireWorkflowEntry => ({
      id: 'deploy-prod',
      source: 'user',
      workflow: VALID_WORKFLOW,
      name: 'Deploy Prod',
      problems: [],
      approval: 'approved',
      hash: 'a'.repeat(64),
      origin: null,
      file: '/workflows/deploy-prod.yaml',
      addedAt: 1_700_000_000,
      approvedAt: 1_700_000_000,
      changedAt: null,
      pins: {},
      enabled: true,
      ...overrides,
    })

    it('uses the default template only for new workflows and keeps existing workflows empty until loaded', () => {
      expect(resolveWorkflowEditorInitialYaml(null)).toBe(defaultWorkflowYaml())
      expect(resolveWorkflowEditorInitialYaml('deploy-prod')).toBe('')
    })

    it('rejects null, empty, and whitespace-only workflows.read payloads instead of falling back to the default template', () => {
      expect(
        resolveWorkflowEditorRead({
          entry: makeEntry({
            workflow: null,
            problems: [{ at: '', message: 'Could not read workflow file: EACCES' }],
          }),
          text: null,
        }),
      ).toEqual({
        ok: false,
        reason: 'empty',
        message: 'Could not read workflow file: EACCES',
      })

      expect(
        resolveWorkflowEditorRead({
          entry: makeEntry({ workflow: null, problems: [{ at: '', message: '   ' }] }),
          text: '',
        }),
      ).toEqual({
        ok: false,
        reason: 'empty',
        message: null,
      })

      expect(
        resolveWorkflowEditorRead({
          entry: makeEntry({ workflow: null, problems: [] }),
          text: '   \n\t  ',
        }),
      ).toEqual({
        ok: false,
        reason: 'empty',
        message: null,
      })

      expect(resolveWorkflowEditorReadError('  Request timed out  ')).toEqual({
        ok: false,
        reason: 'error',
        message: 'Request timed out',
      })
      expect(resolveWorkflowEditorReadError('   ')).toEqual({
        ok: false,
        reason: 'error',
        message: null,
      })
    })

    it('accepts non-empty workflows.read payloads including files carrying validation problems', () => {
      const brokenYaml = 'format: 2\nname: Deploy Prod\nsteps: []\n'
      const entry = makeEntry({
        workflow: null,
        problems: [{ at: 'steps', message: 'must have at least one step' }],
      })
      expect(resolveWorkflowEditorRead({ entry, text: brokenYaml })).toEqual({
        ok: true,
        entry,
        text: brokenYaml,
      })
    })

    it('blocks save, save-as-copy, run-now, and dirty prompts while loading or after read failure', () => {
      const loadKey = ':deploy-prod'
      const loadingState = resolveWorkflowEditorLoadState(loadKey, null)
      expect(loadingState).toEqual({ kind: 'loading' })
      expect(isWorkflowEditorReady(loadingState)).toBe(false)
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: loadingState,
          workflowId: 'deploy-prod',
          entryId: null,
          isPlugin: false,
          asCopy: false,
        }),
      ).toEqual({ allowed: false })
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: loadingState,
          workflowId: 'deploy-prod',
          entryId: 'deploy-prod',
          isPlugin: false,
          asCopy: true,
        }),
      ).toEqual({ allowed: false })
      expect(isWorkflowEditorDirty(loadingState, defaultWorkflowYaml(), '')).toBe(false)

      const failedReadRecord: WorkflowEditorReadRecord = {
        key: loadKey,
        status: 'error',
        reason: 'error',
        message: 'Host disconnected',
      }
      const errorState = resolveWorkflowEditorLoadState(loadKey, failedReadRecord)
      expect(errorState).toEqual({
        kind: 'error',
        reason: 'error',
        message: 'Host disconnected',
      })
      expect(isWorkflowEditorReady(errorState)).toBe(false)
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: errorState,
          workflowId: 'deploy-prod',
          entryId: 'deploy-prod',
          isPlugin: false,
          asCopy: false,
        }),
      ).toEqual({ allowed: false })
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: errorState,
          workflowId: 'deploy-prod',
          entryId: 'deploy-prod',
          isPlugin: false,
          asCopy: true,
        }),
      ).toEqual({ allowed: false })
      expect(isWorkflowEditorDirty(errorState, defaultWorkflowYaml(), '')).toBe(false)

      const emptyReadRecord: WorkflowEditorReadRecord = {
        key: loadKey,
        status: 'error',
        reason: 'empty',
        message: 'The workflow file is gone.',
      }
      const emptyState = resolveWorkflowEditorLoadState(loadKey, emptyReadRecord)
      expect(emptyState).toEqual({
        kind: 'error',
        reason: 'empty',
        message: 'The workflow file is gone.',
      })
      expect(isWorkflowEditorReady(emptyState)).toBe(false)
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: emptyState,
          workflowId: 'deploy-prod',
          entryId: null,
          isPlugin: false,
          asCopy: false,
        }),
      ).toEqual({ allowed: false })

      // A ready record for another workflow never unlocks the newly opened workflow.
      const staleReadyRecord: WorkflowEditorReadRecord = {
        key: ':other-workflow',
        status: 'ready',
      }
      const switchedState = resolveWorkflowEditorLoadState(loadKey, staleReadyRecord)
      expect(switchedState).toEqual({ kind: 'loading' })
      expect(isWorkflowEditorReady(switchedState)).toBe(false)
    })

    it('preserves new workflow creation and normal existing workflow edit/retry/save flows', () => {
      // Brand-new workflow is immediately ready and creates a new ID on save.
      const newState = resolveWorkflowEditorLoadState(null, null)
      expect(newState).toEqual({ kind: 'ready' })
      expect(isWorkflowEditorReady(newState)).toBe(true)
      const initialNewYaml = resolveWorkflowEditorInitialYaml(null)
      expect(isWorkflowEditorDirty(newState, initialNewYaml, initialNewYaml)).toBe(false)
      expect(
        isWorkflowEditorDirty(
          newState,
          patchWorkflowMeta(initialNewYaml, { name: 'Custom Flow' }),
          initialNewYaml,
        ),
      ).toBe(true)
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: newState,
          workflowId: null,
          entryId: null,
          isPlugin: false,
          asCopy: false,
        }),
      ).toEqual({ allowed: true, targetId: undefined })

      // Existing workflow: failed read -> retry (loading) -> successful read -> edit -> save.
      const loadKey = `${HOST_LINUX}:deploy-prod`
      let record: WorkflowEditorReadRecord | null = {
        key: loadKey,
        status: 'error',
        reason: 'error',
        message: 'Temporary timeout',
      }
      expect(resolveWorkflowEditorLoadState(loadKey, record).kind).toBe('error')

      // Retry clears the error record back to loading.
      record = null
      expect(resolveWorkflowEditorLoadState(loadKey, record)).toEqual({ kind: 'loading' })

      // Retry succeeds with real file YAML.
      const diskYaml = patchWorkflowMeta(defaultWorkflowYaml(), { name: 'Deploy Prod' })
      const readOutcome = resolveWorkflowEditorRead({ entry: makeEntry(), text: diskYaml })
      expect(readOutcome.ok).toBe(true)
      record = { key: loadKey, status: 'ready' }
      const readyState = resolveWorkflowEditorLoadState(loadKey, record)
      expect(readyState).toEqual({ kind: 'ready' })
      expect(isWorkflowEditorReady(readyState)).toBe(true)
      expect(isWorkflowEditorDirty(readyState, diskYaml, diskYaml)).toBe(false)
      expect(
        isWorkflowEditorDirty(
          readyState,
          patchWorkflowMeta(diskYaml, { name: 'Deploy Prod v2' }),
          diskYaml,
        ),
      ).toBe(true)

      // Regular save targets the loaded workflow ID; save-as-copy and plugin saves omit workflowId.
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: readyState,
          workflowId: 'deploy-prod',
          entryId: 'deploy-prod',
          isPlugin: false,
          asCopy: false,
        }),
      ).toEqual({ allowed: true, targetId: 'deploy-prod' })
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: readyState,
          workflowId: 'deploy-prod',
          entryId: 'deploy-prod',
          isPlugin: false,
          asCopy: true,
        }),
      ).toEqual({ allowed: true, targetId: undefined })
      expect(
        resolveWorkflowEditorSaveGuard({
          loadState: readyState,
          workflowId: 'deploy-prod',
          entryId: 'deploy-prod',
          isPlugin: true,
          asCopy: false,
        }),
      ).toEqual({ allowed: true, targetId: undefined })
    })
  })

  describe('workflow editor in-flight save revision tracking (#7073)', () => {
    const READY: WorkflowEditorLoadState = { kind: 'ready' }

    const makeEntry = (overrides: Partial<WireWorkflowEntry> = {}): WireWorkflowEntry => ({
      id: 'ship-flow',
      source: 'user',
      workflow: VALID_WORKFLOW,
      name: 'Ship Flow',
      problems: [],
      approval: 'approved',
      hash: 'b'.repeat(64),
      origin: null,
      file: '/workflows/ship-flow.yaml',
      addedAt: 1_700_000_000,
      approvedAt: 1_700_000_000,
      changedAt: null,
      pins: {},
      enabled: true,
      ...overrides,
    })

    const hydrateExisting = (text: string, overrides: Partial<WireWorkflowEntry> = {}) => {
      const initial = createWorkflowEditorDraftState('ship-flow')
      const outcome = resolveWorkflowEditorRead({
        entry: makeEntry(overrides),
        text,
      })
      if (!outcome.ok) throw new Error('expected ok read outcome')
      return hydrateWorkflowEditorDraft(initial, outcome)
    }

    it('keeps dirty state and requires saving B when editing A -> B while save A is in flight', () => {
      const baseYaml = defaultWorkflowYaml()
      const yamlA = patchWorkflowMeta(baseYaml, { name: 'Workflow A' })
      const yamlB = patchWorkflowMeta(baseYaml, { name: 'Workflow B' })

      let state = hydrateExisting(baseYaml)
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(false)
      expect(needsWorkflowEditorSave(state, READY)).toBe(false)

      // Edit to A and start saving A.
      state = editWorkflowEditorDraft(state, READY, yamlA)
      expect(state.editRevision).toBe(1)
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(true)

      const begunA = beginWorkflowEditorSave(state, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      expect(begunA.allowed).toBe(true)
      if (!begunA.allowed) throw new Error('expected save to be allowed')
      state = begunA.state
      expect(begunA.snapshot.yaml).toBe(yamlA)
      expect(begunA.snapshot.revision).toBe(1)
      expect(begunA.snapshot.requestId).toBe(1)

      // While save A is in flight, edit to B.
      state = editWorkflowEditorDraft(state, READY, yamlB)
      expect(state.editRevision).toBe(2)
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(true)

      // Save A settles successfully — baseline advances to A, but B must remain dirty.
      const entryA = makeEntry({ name: 'Workflow A', hash: '1'.repeat(64), approval: 'approved' })
      const settledA = settleWorkflowEditorSave(state, {
        loadState: READY,
        snapshot: begunA.snapshot,
        workflowId: 'ship-flow',
        entry: entryA,
        problems: [],
      })
      state = settledA.state
      expect(settledA.applied).toBe(true)
      expect(settledA.saved).toBe(true)
      expect(settledA.stillDirty).toBe(true)
      expect(settledA.shouldNavigateToEntry).toBe(false)
      expect(state.savedYaml).toBe(yamlA)
      expect(state.savedRevision).toBe(1)
      expect(state.editRevision).toBe(2)
      expect(state.inFlightSaves).toHaveLength(0)
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(true)
      expect(needsWorkflowEditorSave(state, READY)).toBe(true)
      expect(resolveWorkflowEditorRunNow(state, READY)).toEqual({ kind: 'save-and-run' })
    })

    it('saves B instead of skipping to stale A when Run Now is triggered after A settles, and aborts run if edited again during save B', async () => {
      const baseYaml = defaultWorkflowYaml()
      const yamlA = patchWorkflowMeta(baseYaml, { name: 'Workflow A' })
      const yamlB = patchWorkflowMeta(baseYaml, { name: 'Workflow B' })
      const yamlC = patchWorkflowMeta(baseYaml, { name: 'Workflow C' })

      let state = hydrateExisting(baseYaml)
      const saveRequests: Array<{
        text: string
        resolve: (entry: WireWorkflowEntry) => void
      }> = []
      const launched: WireWorkflowEntry[] = []

      const saveWorkflow = (asCopy = false): Promise<WireWorkflowEntry | null> => {
        const begun = beginWorkflowEditorSave(state, {
          loadState: READY,
          workflowId: 'ship-flow',
          asCopy,
        })
        if (!begun.allowed) return Promise.resolve(null)
        state = begun.state
        return new Promise<WireWorkflowEntry | null>((resolve) => {
          saveRequests.push({
            text: begun.snapshot.yaml,
            resolve: (entry) => {
              const settled = settleWorkflowEditorSave(state, {
                loadState: READY,
                snapshot: begun.snapshot,
                workflowId: 'ship-flow',
                entry,
                problems: [],
                navigateOnIdChange: false,
              })
              state = settled.state
              resolve(settled.applied && settled.saved ? entry : null)
            },
          })
        })
      }

      const runNow = async (): Promise<void> => {
        let action = resolveWorkflowEditorRunNow(state, READY)
        if (action.kind === 'blocked') return
        if (action.kind === 'save-and-run') {
          const saved = await saveWorkflow(false)
          if (!saved) return
          action = resolveWorkflowEditorRunNow(state, READY)
          if (action.kind !== 'run') return
        }
        launched.push(action.entry)
      }

      // 1. Edit to A and start saving A.
      state = editWorkflowEditorDraft(state, READY, yamlA)
      const saveAPromise = saveWorkflow(false)
      expect(saveRequests).toHaveLength(1)
      expect(saveRequests[0]!.text).toBe(yamlA)

      // 2. Edit to B while A is in flight, then let A settle.
      state = editWorkflowEditorDraft(state, READY, yamlB)
      saveRequests[0]!.resolve(makeEntry({ name: 'Workflow A', hash: '1'.repeat(64) }))
      await saveAPromise
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(true)

      // 3. Trigger Run Now: must issue a new workflows.save for B instead of running A.
      const runBPromise = runNow()
      expect(saveRequests).toHaveLength(2)
      expect(saveRequests[1]!.text).toBe(yamlB)
      expect(launched).toHaveLength(0)

      // If user edits B -> C while Run Now's save for B is in flight, Run Now must NOT launch B.
      state = editWorkflowEditorDraft(state, READY, yamlC)
      saveRequests[1]!.resolve(makeEntry({ name: 'Workflow B', hash: '2'.repeat(64) }))
      await runBPromise
      expect(launched).toHaveLength(0)
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(true)

      // 4. Trigger Run Now again for C with no further edits: saves C and launches C.
      const runCPromise = runNow()
      expect(saveRequests).toHaveLength(3)
      expect(saveRequests[2]!.text).toBe(yamlC)
      const entryC = makeEntry({ name: 'Workflow C', hash: '3'.repeat(64) })
      saveRequests[2]!.resolve(entryC)
      await runCPromise
      expect(launched).toEqual([entryC])
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(false)
    })

    it('converges to non-dirty when editing A -> B -> A during save A, and stays dirty if reverted back to pre-save V0', () => {
      const baseYaml = defaultWorkflowYaml()
      const yamlA = patchWorkflowMeta(baseYaml, { name: 'Workflow A' })
      const yamlB = patchWorkflowMeta(baseYaml, { name: 'Workflow B' })

      // Case 1: V0 -> A -> save A -> edit B -> edit back to A (with CRLF line endings) -> A settles.
      let state = hydrateExisting(baseYaml)
      state = editWorkflowEditorDraft(state, READY, yamlA)
      const begunA = beginWorkflowEditorSave(state, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!begunA.allowed) throw new Error('expected save A allowed')
      state = begunA.state

      state = editWorkflowEditorDraft(state, READY, yamlB)
      state = editWorkflowEditorDraft(state, READY, yamlA.replace(/\n/g, '\r\n'))
      expect(state.editRevision).toBe(3)
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(true)

      const entryA = makeEntry({ name: 'Workflow A', hash: '1'.repeat(64) })
      const settledA = settleWorkflowEditorSave(state, {
        loadState: READY,
        snapshot: begunA.snapshot,
        workflowId: 'ship-flow',
        entry: entryA,
        problems: [],
      })
      state = settledA.state
      expect(settledA.applied).toBe(true)
      expect(settledA.saved).toBe(true)
      expect(settledA.stillDirty).toBe(false)
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(false)
      expect(needsWorkflowEditorSave(state, READY)).toBe(false)
      expect(resolveWorkflowEditorRunNow(state, READY)).toEqual({ kind: 'run', entry: entryA })

      // Case 2: V0 -> A -> save A -> revert to V0 while save A is in flight -> A settles.
      // Disk now holds A while the editor holds V0, so editor must become dirty relative to A.
      let state2 = hydrateExisting(baseYaml)
      state2 = editWorkflowEditorDraft(state2, READY, yamlA)
      const begunA2 = beginWorkflowEditorSave(state2, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!begunA2.allowed) throw new Error('expected save A2 allowed')
      state2 = begunA2.state

      state2 = editWorkflowEditorDraft(state2, READY, baseYaml)
      // While save A2 is still in flight, Run Now must not skip saving.
      expect(resolveWorkflowEditorRunNow(state2, READY)).toEqual({ kind: 'save-and-run' })

      const settledA2 = settleWorkflowEditorSave(state2, {
        loadState: READY,
        snapshot: begunA2.snapshot,
        workflowId: 'ship-flow',
        entry: entryA,
        problems: [],
      })
      state2 = settledA2.state
      expect(settledA2.stillDirty).toBe(true)
      expect(state2.savedYaml).toBe(yamlA)
      expect(isWorkflowEditorDraftDirty(state2, READY)).toBe(true)
      expect(resolveWorkflowEditorRunNow(state2, READY)).toEqual({ kind: 'save-and-run' })
    })

    it('ignores out-of-order older save completions so saved baseline and entry never regress', () => {
      const baseYaml = defaultWorkflowYaml()
      const yamlA = patchWorkflowMeta(baseYaml, { name: 'Workflow A' })
      const yamlB = patchWorkflowMeta(baseYaml, { name: 'Workflow B' })
      const yamlC = patchWorkflowMeta(baseYaml, { name: 'Workflow C' })
      const entryA = makeEntry({ name: 'Workflow A', hash: '1'.repeat(64) })
      const entryB = makeEntry({ name: 'Workflow B', hash: '2'.repeat(64) })

      // Case 1: Save #1 (A) and Save #2 (B) overlap; Save #2 resolves first, then stale Save #1 resolves.
      let state = hydrateExisting(baseYaml)
      state = editWorkflowEditorDraft(state, READY, yamlA)
      const begun1 = beginWorkflowEditorSave(state, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!begun1.allowed) throw new Error('expected save 1 allowed')
      state = begun1.state

      state = editWorkflowEditorDraft(state, READY, yamlB)
      const begun2 = beginWorkflowEditorSave(state, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!begun2.allowed) throw new Error('expected save 2 allowed')
      state = begun2.state
      expect(state.inFlightSaves).toHaveLength(2)

      // Save #2 resolves first.
      const settled2 = settleWorkflowEditorSave(state, {
        loadState: READY,
        snapshot: begun2.snapshot,
        workflowId: 'ship-flow',
        entry: entryB,
        problems: [],
      })
      state = settled2.state
      expect(settled2.applied).toBe(true)
      expect(settled2.saved).toBe(true)
      expect(settled2.stillDirty).toBe(false)
      expect(state.savedYaml).toBe(yamlB)
      expect(state.savedRevision).toBe(2)
      expect(state.entry).toBe(entryB)

      // Older Save #1 resolves second: must be ignored and must not revert baseline to A.
      const settled1 = settleWorkflowEditorSave(state, {
        loadState: READY,
        snapshot: begun1.snapshot,
        workflowId: 'ship-flow',
        entry: entryA,
        problems: [],
      })
      state = settled1.state
      expect(settled1.applied).toBe(false)
      expect(settled1.saved).toBe(false)
      expect(settled1.stillDirty).toBe(false)
      expect(state.savedYaml).toBe(yamlB)
      expect(state.savedRevision).toBe(2)
      expect(state.lastAppliedSaveId).toBe(2)
      expect(state.entry).toBe(entryB)
      expect(state.inFlightSaves).toHaveLength(0)
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(false)
      expect(resolveWorkflowEditorRunNow(state, READY)).toEqual({ kind: 'run', entry: entryB })

      // Case 2: Third edit C in progress when Save #2 (B) resolves before stale Save #1 (A).
      let state2 = hydrateExisting(baseYaml)
      state2 = editWorkflowEditorDraft(state2, READY, yamlA)
      const s1 = beginWorkflowEditorSave(state2, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!s1.allowed) throw new Error('expected s1')
      state2 = s1.state

      state2 = editWorkflowEditorDraft(state2, READY, yamlB)
      const s2 = beginWorkflowEditorSave(state2, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!s2.allowed) throw new Error('expected s2')
      state2 = s2.state

      state2 = editWorkflowEditorDraft(state2, READY, yamlC)
      state2 = settleWorkflowEditorSave(state2, {
        loadState: READY,
        snapshot: s2.snapshot,
        workflowId: 'ship-flow',
        entry: entryB,
        problems: [],
      }).state
      expect(isWorkflowEditorDraftDirty(state2, READY)).toBe(true)

      const stale1 = settleWorkflowEditorSave(state2, {
        loadState: READY,
        snapshot: s1.snapshot,
        workflowId: 'ship-flow',
        entry: entryA,
        problems: [],
      })
      state2 = stale1.state
      expect(stale1.applied).toBe(false)
      expect(state2.savedYaml).toBe(yamlB)
      expect(isWorkflowEditorDraftDirty(state2, READY)).toBe(true)

      // Reverting C -> B matches the latest persisted baseline (B) and clears dirty.
      state2 = editWorkflowEditorDraft(state2, READY, yamlB)
      expect(isWorkflowEditorDraftDirty(state2, READY)).toBe(false)
      // Reverting further to A differs from persisted B and marks dirty again.
      state2 = editWorkflowEditorDraft(state2, READY, yamlA)
      expect(isWorkflowEditorDraftDirty(state2, READY)).toBe(true)
    })

    it('does not attach stale server problems to newer drafts and ignores older approved responses after a newer rejected save', () => {
      const baseYaml = defaultWorkflowYaml()
      const yamlA = patchWorkflowMeta(baseYaml, { name: 'Workflow A' })
      const yamlB = patchWorkflowMeta(baseYaml, { name: 'Workflow B' })
      const entryA = makeEntry({ name: 'Workflow A', approval: 'approved', hash: '1'.repeat(64) })
      const entryBUnapproved = makeEntry({
        name: 'Workflow B',
        approval: 'changed',
        hash: '2'.repeat(64),
        problems: [{ at: 'steps[0].prompt', message: 'invalid prompt in B' }],
      })

      // Case 1: Save A fails with server problems after user already edited to valid B.
      let state = hydrateExisting(baseYaml)
      state = editWorkflowEditorDraft(state, READY, yamlA)
      const begunA = beginWorkflowEditorSave(state, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!begunA.allowed) throw new Error('expected save A allowed')
      state = begunA.state

      state = editWorkflowEditorDraft(state, READY, yamlB)
      const settledProblems = settleWorkflowEditorSave(state, {
        loadState: READY,
        snapshot: begunA.snapshot,
        workflowId: 'ship-flow',
        entry: makeEntry({ name: 'Workflow A', approval: 'changed' }),
        problems: [{ at: 'steps[0].prompt', message: 'stale problem from A' }],
      })
      state = settledProblems.state
      expect(settledProblems.applied).toBe(true)
      expect(settledProblems.saved).toBe(false)
      // Stale problems from A must not pollute B.
      expect(state.serverProblems).toEqual([])
      expect(isWorkflowEditorDraftDirty(state, READY)).toBe(true)
      expect(needsWorkflowEditorSave(state, READY)).toBe(true)

      // Case 2: Save #1 (valid A) and Save #2 (rejected B) overlap; Save #2 settles first with problems,
      // then older Save #1 settles as approved -> must NOT flip entry back to approved or wipe B's problems.
      let state2 = hydrateExisting(baseYaml)
      state2 = editWorkflowEditorDraft(state2, READY, yamlA)
      const s1 = beginWorkflowEditorSave(state2, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!s1.allowed) throw new Error('expected s1')
      state2 = s1.state

      state2 = editWorkflowEditorDraft(state2, READY, yamlB)
      const s2 = beginWorkflowEditorSave(state2, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!s2.allowed) throw new Error('expected s2')
      state2 = s2.state

      const settled2 = settleWorkflowEditorSave(state2, {
        loadState: READY,
        snapshot: s2.snapshot,
        workflowId: 'ship-flow',
        entry: entryBUnapproved,
        problems: entryBUnapproved.problems,
      })
      state2 = settled2.state
      expect(settled2.applied).toBe(true)
      expect(settled2.saved).toBe(false)
      expect(state2.entry?.approval).toBe('changed')
      expect(state2.serverProblems).toEqual(entryBUnapproved.problems)

      const stale1 = settleWorkflowEditorSave(state2, {
        loadState: READY,
        snapshot: s1.snapshot,
        workflowId: 'ship-flow',
        entry: entryA,
        problems: [],
      })
      state2 = stale1.state
      expect(stale1.applied).toBe(false)
      expect(state2.entry?.approval).toBe('changed')
      expect(state2.serverProblems).toEqual(entryBUnapproved.problems)
      expect(state2.savedYaml).toBe(baseYaml)

      // Case 3: Transport failure removes in-flight save while preserving newer draft B and dirty flag.
      let state3 = hydrateExisting(baseYaml)
      state3 = editWorkflowEditorDraft(state3, READY, yamlA)
      const s3 = beginWorkflowEditorSave(state3, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!s3.allowed) throw new Error('expected s3')
      state3 = editWorkflowEditorDraft(s3.state, READY, yamlB)
      const failed = failWorkflowEditorSave(state3, s3.snapshot)
      expect(failed.isCurrentEpoch).toBe(true)
      expect(failed.state.inFlightSaves).toHaveLength(0)
      expect(failed.state.yaml).toBe(yamlB)
      expect(failed.state.savedYaml).toBe(baseYaml)
      expect(isWorkflowEditorDraftDirty(failed.state, READY)).toBe(true)
    })

    it('preserves unsaved draft B across new-workflow save ID creation and updates the same ID on the follow-up save', () => {
      let state = createWorkflowEditorDraftState(null)
      const yamlA = patchWorkflowMeta(state.yaml, { name: 'New Flow A' })
      const yamlB = patchWorkflowMeta(state.yaml, { name: 'New Flow B' })

      state = editWorkflowEditorDraft(state, READY, yamlA)
      const begunA = beginWorkflowEditorSave(state, {
        loadState: READY,
        workflowId: null,
        asCopy: false,
      })
      if (!begunA.allowed) throw new Error('expected new workflow save allowed')
      expect(begunA.snapshot.targetId).toBeUndefined()
      state = editWorkflowEditorDraft(begunA.state, READY, yamlB)

      const createdEntry = makeEntry({ id: 'new-flow-a', name: 'New Flow A' })
      const settledA = settleWorkflowEditorSave(state, {
        loadState: READY,
        snapshot: begunA.snapshot,
        workflowId: null,
        entry: createdEntry,
        problems: [],
        navigateOnIdChange: true,
      })
      state = settledA.state
      expect(settledA.stillDirty).toBe(true)
      expect(settledA.shouldNavigateToEntry).toBe(false)
      expect(state.entry?.id).toBe('new-flow-a')

      // Follow-up save for B reuses the newly created entry ID instead of creating a duplicate,
      // and triggers route navigation once B settles cleanly.
      const begunB = beginWorkflowEditorSave(state, {
        loadState: READY,
        workflowId: null,
        asCopy: false,
      })
      if (!begunB.allowed) throw new Error('expected follow-up save allowed')
      expect(begunB.snapshot.targetId).toBe('new-flow-a')
      const settledB = settleWorkflowEditorSave(begunB.state, {
        loadState: READY,
        snapshot: begunB.snapshot,
        workflowId: null,
        entry: makeEntry({ id: 'new-flow-a', name: 'New Flow B' }),
        problems: [],
        navigateOnIdChange: true,
      })
      expect(settledB.stillDirty).toBe(false)
      expect(settledB.shouldNavigateToEntry).toBe(true)
    })

    it('remains compatible with #7689 read-failure overwrite guards and ignores pre-reload stale saves', () => {
      const loadingState = resolveWorkflowEditorLoadState(':deploy-prod', null)
      const errorState = resolveWorkflowEditorLoadState(':deploy-prod', {
        key: ':deploy-prod',
        status: 'error',
        reason: 'error',
        message: 'Host disconnected',
      })

      let state = createWorkflowEditorDraftState('deploy-prod')
      expect(state.yaml).toBe('')
      expect(isWorkflowEditorDraftDirty(state, loadingState)).toBe(false)
      expect(needsWorkflowEditorSave(state, loadingState)).toBe(false)
      expect(resolveWorkflowEditorRunNow(state, loadingState)).toEqual({ kind: 'blocked' })
      expect(
        beginWorkflowEditorSave(state, {
          loadState: loadingState,
          workflowId: 'deploy-prod',
          asCopy: false,
        }).allowed,
      ).toBe(false)

      // Edits are ignored while loading or on read failure.
      const draftBeforeEdit = state
      state = editWorkflowEditorDraft(state, loadingState, defaultWorkflowYaml())
      expect(state).toBe(draftBeforeEdit)
      state = editWorkflowEditorDraft(state, errorState, defaultWorkflowYaml())
      expect(state).toBe(draftBeforeEdit)
      expect(isWorkflowEditorDraftDirty(state, errorState)).toBe(false)
      expect(resolveWorkflowEditorRunNow(state, errorState)).toEqual({ kind: 'blocked' })
      expect(
        beginWorkflowEditorSave(state, {
          loadState: errorState,
          workflowId: 'deploy-prod',
          asCopy: false,
        }).allowed,
      ).toBe(false)

      // If an in-flight save from an earlier epoch settles after a failed reload, it is ignored
      // and never resurrects old YAML/entry or clears the read-failure state.
      const diskYaml = patchWorkflowMeta(defaultWorkflowYaml(), { name: 'Deploy Prod' })
      let loaded = hydrateExisting(diskYaml)
      loaded = editWorkflowEditorDraft(
        loaded,
        READY,
        patchWorkflowMeta(diskYaml, { name: 'Edited' }),
      )
      const begunBeforeReload = beginWorkflowEditorSave(loaded, {
        loadState: READY,
        workflowId: 'ship-flow',
        asCopy: false,
      })
      if (!begunBeforeReload.allowed) throw new Error('expected save allowed when ready')

      // Reload fails (hydrating read error bumps epoch and clears buffer).
      const afterReadError = hydrateWorkflowEditorDraft(
        begunBeforeReload.state,
        resolveWorkflowEditorReadError('EACCES'),
      )
      expect(afterReadError.yaml).toBe('')
      expect(afterReadError.entry).toBeNull()
      expect(afterReadError.epoch).toBe(begunBeforeReload.snapshot.epoch + 1)

      const staleAfterError = settleWorkflowEditorSave(afterReadError, {
        loadState: errorState,
        snapshot: begunBeforeReload.snapshot,
        workflowId: 'ship-flow',
        entry: makeEntry({ name: 'Edited' }),
        problems: [],
      })
      expect(staleAfterError.applied).toBe(false)
      expect(staleAfterError.saved).toBe(false)
      expect(staleAfterError.state.yaml).toBe('')
      expect(staleAfterError.state.entry).toBeNull()
      expect(isWorkflowEditorDraftDirty(staleAfterError.state, errorState)).toBe(false)

      const failedStale = failWorkflowEditorSave(afterReadError, begunBeforeReload.snapshot)
      expect(failedStale.isCurrentEpoch).toBe(false)
      expect(failedStale.state).toBe(afterReadError)
    })
  })

  describe('step moves that would break an arrow (#9374)', () => {
    const split = addParallelSplit(defaultWorkflowYaml(), 'plan').yaml
    const idsOf = (yaml: string) => inspectWorkflowYaml(yaml).view!.steps.map((s) => s.id)
    const problemsOf = (yaml: string) => inspectWorkflowYaml(yaml).view!.problems

    it('refuses to move the start of a split past its branches, from either side', () => {
      expect(idsOf(split)).toEqual(['plan', 'implement', 'branch-1', 'review'])
      const block = { reason: 'parallel', stepName: 'Design & Contract' }
      expect(planWorkflowStepMove(split, 'plan', 1)).toEqual({ yaml: split, block })
      expect(planWorkflowStepMove(split, 'implement', -1)).toEqual({ yaml: split, block })
      expect(moveWorkflowStep(split, 'plan', 1)).toBe(split)
    })

    it('still swaps parallel branches and steps in a row', () => {
      const swapped = moveWorkflowStep(split, 'implement', 1)
      expect(idsOf(swapped)).toEqual(['plan', 'branch-1', 'implement', 'review'])
      expect(problemsOf(swapped)).toEqual([])
      const row = moveWorkflowStep(defaultWorkflowYaml(), 'plan', 1)
      expect(idsOf(row)).toEqual(['implement', 'plan', 'review'])
      expect(problemsOf(row)).toEqual([])
    })

    it('counts only the problems the move adds', () => {
      let broken = patchWorkflowStep(split, 'implement', { prompt: '' })
      broken = patchWorkflowStep(broken, 'branch-1', { name: '' })
      expect(problemsOf(broken)).toHaveLength(2)
      expect(planWorkflowStepMove(broken, 'implement', 1).block).toBeNull()
      expect(planWorkflowStepMove(broken, 'branch-1', -1).block).toBeNull()
      expect(planWorkflowStepMove(broken, 'plan', 1).block?.reason).toBe('parallel')
    })

    it('leaves the ends of the list alone', () => {
      expect(planWorkflowStepMove(split, 'plan', -1)).toEqual({ yaml: split, block: null })
      expect(planWorkflowStepMove(split, 'review', 1)).toEqual({ yaml: split, block: null })
    })
  })

  describe('finding a problem in the YAML (#9375)', () => {
    const lineAt = (yaml: string, at: string) => {
      const offset = locateWorkflowProblem(yaml, at)
      if (offset === null) return null
      const start = yaml.lastIndexOf('\n', offset - 1) + 1
      const end = yaml.indexOf('\n', offset)
      return yaml.slice(start, end < 0 ? undefined : end).trim()
    }
    const FLOW = `format: 2
name: Flow
steps:
  # - id: not-a-step
  - name: First
    prompt: |
      Write this list:
      - id: fake
        prompt: also fake
    id: first
    next: second
  - # the second step
    id: second
    prompt: '' # nothing yet
    name: Second
    branches:
      - label: Good
        end: done
      - to: first
        limit: 99
        label: Again
    options:
      review_of: [first]
      tools:
        mcp:
          - one
          - bad name
  - { name: Third, id: third, next: done }
`

    it('follows the parsed steps whatever the order of the fields', () => {
      expect(lineAt(FLOW, 'steps[0].prompt')).toBe('prompt: |')
      expect(lineAt(FLOW, 'steps[0].id')).toBe('id: first')
      expect(lineAt(FLOW, 'steps[1].prompt')).toBe("prompt: '' # nothing yet")
      expect(lineAt(FLOW, 'steps[1]')).toBe('id: second')
      const reordered = defaultWorkflowYaml().replace(
        '- id: plan\n    name: Design & Contract',
        '- name: Design & Contract\n    id: plan',
      )
      const empty = patchWorkflowStep(reordered, 'implement', { prompt: '' })
      const [problem] = inspectWorkflowYaml(empty).view!.problems
      const offset = locateWorkflowProblem(empty, problem!.at)!
      expect(empty.slice(0, offset)).toContain('- id: implement')
      expect(empty.slice(0, offset)).not.toContain('- id: review')
    })

    it('reaches nested branches and options, under either path the checks use', () => {
      expect(lineAt(FLOW, 'steps[1].branches[1]')).toBe('- to: first')
      expect(lineAt(FLOW, 'steps[1].branches[1].limit')).toBe('limit: 99')
      expect(lineAt(FLOW, 'steps[1].outcomes[1].limit')).toBe('limit: 99')
      expect(lineAt(FLOW, 'steps[0].outcomes[0].to')).toBe('next: second')
      expect(lineAt(FLOW, 'steps[1].review_of')).toBe('review_of: [first]')
      expect(lineAt(FLOW, 'steps[1].options.tools.mcp[1]')).toBe('- bad name')
      expect(lineAt(FLOW, 'steps[1].tools.mcp[1]')).toBe('- bad name')
    })

    it('goes to the step when the field is missing', () => {
      expect(lineAt(FLOW, 'steps[2].prompt')).toBe('- { name: Third, id: third, next: done }')
      expect(lineAt(FLOW, 'steps[1].branches[0].limit')).toBe('id: second')
      expect(lineAt(FLOW, 'steps[0].options.role')).toBe('- name: First')
      expect(lineAt(FLOW, 'steps[9].prompt')).toBe('steps:')
      expect(lineAt(FLOW, 'description')).toBeNull()
    })

    it('does not throw on a file that does not parse', () => {
      for (const broken of ['', 'steps: [', 'a: 1\na: 2', '- 1\n- 2', 'steps:\n  - id: "x\n']) {
        expect(() => locateWorkflowProblem(broken, 'steps[0].prompt')).not.toThrow()
        expect(locateWorkflowProblem(broken, 'steps[0].prompt')).toBeNull()
        expect(() => locateWorkflowProblem(broken, 'yaml')).not.toThrow()
      }
      expect(lineAt('name: One\nname: Two\n', 'yaml')).toBe('name: Two')
    })
  })

  describe('text typed into trimmed fields (#9376)', () => {
    const stepOf = (yaml: string, id = 'plan') =>
      inspectWorkflowYaml(yaml).view!.steps.find((s) => s.id === id)!

    // Types as a controlled input does: each key is added to what the field shows.
    const type = (
      yaml: string,
      text: string,
      read: (yaml: string) => string,
      write: (yaml: string, value: string) => string,
    ) => {
      let next = yaml
      let typed: TypedText | null = null
      for (const char of text) {
        typed = { owner: 'plan', text: shownFieldText(typed, 'plan', read(next)) + char }
        next = write(next, typed.text)
      }
      return { yaml: next, typed, shown: shownFieldText(typed, 'plan', read(next)) }
    }

    it('keeps the spaces of a text typed key by key and stores it trimmed', () => {
      const base = patchWorkflowStep(defaultWorkflowYaml(), 'plan', { mode: 'input' })
      const fields = [
        [
          (y: string) => stepOf(y).prefix,
          (y: string, prefix: string) => patchWorkflowStep(y, 'plan', { prefix }),
        ],
        [
          (y: string) => stepOf(y).input?.placeholder ?? '',
          (y: string, placeholder: string) =>
            patchWorkflowStep(y, 'plan', { input: { ...stepOf(y).input, placeholder } }),
        ],
        [
          (y: string) => inspectWorkflowYaml(y).view!.when,
          (y: string, when: string) => patchWorkflowMeta(y, { when }),
        ],
      ] as const
      for (const [read, write] of fields) {
        const result = type(write(base, ''), ' QA Team ', read, write)
        expect(result.shown).toBe(' QA Team ')
        expect(read(result.yaml)).toBe('QA Team')
        expect(shownFieldText(null, 'plan', read(result.yaml))).toBe('QA Team')
      }
    })

    it('never shows a typed text for another step or over a changed document', () => {
      const typed = { owner: 'plan', text: 'QA ' }
      expect(shownFieldText(typed, 'plan', 'QA')).toBe('QA ')
      expect(shownFieldText(typed, 'review', 'QA')).toBe('QA')
      expect(shownFieldText(typed, 'plan', 'Undone')).toBe('Undone')
    })
  })

  describe('saving limits.parallel to an older computer', () => {
    it('strips limits.parallel for hosts below 0.1.109 and settles the editor cleanly without leaving it dirty', () => {
      const ready: WorkflowEditorLoadState = { kind: 'ready' }
      const withParallel = patchWorkflowMeta(defaultWorkflowYaml(), { parallel: 5 })
      let state = createWorkflowEditorDraftState(null)
      state = editWorkflowEditorDraft(state, ready, withParallel)
      const begun = beginWorkflowEditorSave(state, {
        loadState: ready,
        workflowId: null,
        asCopy: false,
      })
      expect(begun.allowed).toBe(true)
      if (!begun.allowed) return

      const prepared = prepareWorkflowYamlForHost(begun.snapshot.yaml, '0.1.108')
      expect(prepared.strippedParallel).toBe(true)
      expect(prepared.previousParallel).toBe(5)
      expect(prepared.text).not.toContain('parallel:')

      const entry = {
        id: 'wf-old-host',
        source: 'user' as const,
        workflow: null,
        name: 'Default',
        problems: [],
        approval: 'approved' as const,
        hash: 'a'.repeat(64),
        origin: null,
        file: '/tmp/wf-old-host.yaml',
        addedAt: 1,
        pins: {},
      }
      const settled = settleWorkflowEditorSave(begun.state, {
        loadState: ready,
        snapshot: begun.snapshot,
        workflowId: null,
        entry,
        problems: [],
        savedText: prepared.text,
      })
      expect(settled.saved).toBe(true)
      expect(settled.stillDirty).toBe(false)
      expect(settled.state.yaml).toBe(prepared.text)
      expect(settled.state.savedYaml).toBe(prepared.text)
    })
  })

  describe('AI rewrite concurrent edit guard (#11318)', () => {
    const READY: WorkflowEditorLoadState = { kind: 'ready' }

    it('applies AI rewrite when workflow did not change while AI was running', () => {
      const base = createWorkflowEditorDraftState(null)
      const rewritten = patchWorkflowMeta(base.yaml, { name: 'AI Rewritten' })
      const snapshot = { epoch: base.epoch, canonicalYaml: base.canonicalYaml }

      expect(
        resolveWorkflowAiRewriteApplication(base, READY, snapshot, {
          ok: true,
          yaml: rewritten,
          summary: 'Renamed workflow',
        }),
      ).toEqual({
        kind: 'apply',
        yaml: rewritten,
        summary: 'Renamed workflow',
      })
    })

    it('returns conflict instead of overwriting when user edited YAML or has pending field edits', () => {
      const base = createWorkflowEditorDraftState(null)
      const snapshot = { epoch: base.epoch, canonicalYaml: base.canonicalYaml }
      const userEdited = editWorkflowEditorDraft(
        base,
        READY,
        patchWorkflowMeta(base.yaml, { name: 'Manual Edit' }),
      )
      const rewritten = patchWorkflowMeta(base.yaml, { name: 'AI Rewritten' })

      expect(
        resolveWorkflowAiRewriteApplication(userEdited, READY, snapshot, {
          ok: true,
          yaml: rewritten,
          summary: 'AI summary',
        }),
      ).toEqual({
        kind: 'conflict',
        yaml: rewritten,
        summary: 'AI summary',
      })

      // Uncommitted local field draft (e.g. title or step ID being typed) also triggers conflict.
      expect(
        resolveWorkflowAiRewriteApplication(
          base,
          READY,
          snapshot,
          { ok: true, yaml: rewritten, summary: 'AI summary' },
          true,
        ),
      ).toEqual({
        kind: 'conflict',
        yaml: rewritten,
        summary: 'AI summary',
      })

      // Reverting manual edits back to the exact sent canonical YAML allows applying cleanly.
      const reverted = editWorkflowEditorDraft(userEdited, READY, base.yaml)
      expect(
        resolveWorkflowAiRewriteApplication(reverted, READY, snapshot, {
          ok: true,
          yaml: rewritten,
          summary: 'AI summary',
        }),
      ).toEqual({
        kind: 'apply',
        yaml: rewritten,
        summary: 'AI summary',
      })
    })

    it('returns stale when the workflow reloaded or editor is no longer ready', () => {
      const base = createWorkflowEditorDraftState(null)
      const snapshot = { epoch: base.epoch, canonicalYaml: base.canonicalYaml }
      const reloaded = { ...base, epoch: base.epoch + 1 }
      const rewritten = patchWorkflowMeta(base.yaml, { name: 'AI Rewritten' })

      expect(
        resolveWorkflowAiRewriteApplication(reloaded, READY, snapshot, {
          ok: true,
          yaml: rewritten,
          summary: 'AI summary',
        }),
      ).toEqual({ kind: 'stale' })

      expect(
        resolveWorkflowAiRewriteApplication(base, { kind: 'loading' }, snapshot, {
          ok: true,
          yaml: rewritten,
          summary: 'AI summary',
        }),
      ).toEqual({ kind: 'stale' })
    })
  })

  describe('problem deduplication (#11703)', () => {
    it('deduplicates equivalent local and server problems on the same path while preserving distinct server-only issues', () => {
      const local = [{ at: 'steps', message: 'must have at least one step' }]
      const serverSamePath = [{ at: 'steps', message: 'must list at least one step' }]
      expect(mergeWorkflowProblems(local, serverSamePath)).toEqual(local)

      const serverMixed = [
        { at: 'steps', message: 'must list at least one step' },
        { at: 'steps[0].host', message: 'unknown host' },
      ]
      expect(mergeWorkflowProblems(local, serverMixed)).toEqual([
        { at: 'steps', message: 'must have at least one step' },
        { at: 'steps[0].host', message: 'unknown host' },
      ])

      const exactDup = [{ at: '', message: 'invalid workflow' }]
      expect(mergeWorkflowProblems(exactDup, exactDup)).toEqual(exactDup)
      expect(mergeWorkflowProblems([], serverSamePath)).toEqual(serverSamePath)
      expect(mergeWorkflowProblems(local, [])).toEqual(local)
    })
  })

  describe('terminal sentinel preservation during step ID rename (#13011)', () => {
    it('preserves scalar next: dropped while updating sequence next, to, review_of, and locales when renaming step "dropped"', () => {
      const yaml = `format: 2
name: Route test
steps:
  - id: choose
    name: Choose
    mode: input
    prompt: Select the path.
    branches:
      - label: Discard
        to: confirm
      - label: Proceed
        to: dropped
      - label: Parallel
        to: fanout
  - id: confirm
    name: Confirm discard
    mode: input
    prompt: Confirm discard.
    next: dropped
  - id: fanout
    name: Fan out
    prompt: Run parallel step.
    next: [dropped, audit]
  - id: audit
    name: Audit
    prompt: Audit output.
    options:
      review_of: [dropped]
    next: done
  - id: dropped
    name: Finalize
    prompt: Finalize the draft.
    next: done
locales:
  zh-CN:
    steps:
      dropped: 定稿
    prefixes:
      dropped: 前缀
`
      expect(resolveWorkflowValidationError(inspectWorkflowYaml(yaml))).toBeNull()
      const renamed = patchWorkflowStep(yaml, 'dropped', { id: 'finalize' })
      const inspected = inspectWorkflowYaml(renamed)
      expect(resolveWorkflowValidationError(inspected)).toBeNull()
      const stepsById = new Map(inspected.view!.steps.map((step) => [step.id, step]))

      // Scalar `next: dropped` on `confirm` must keep its terminal drop semantics.
      expect(stepsById.get('confirm')?.outcomes).toEqual([
        { name: 'Done', to: [], end: 'dropped', limit: null },
      ])
      // Branch `to: dropped` and sequence `next: [dropped, audit]` still target the renamed step.
      expect(stepsById.get('choose')?.outcomes).toEqual([
        { name: 'Discard', to: ['confirm'], end: null, limit: null },
        { name: 'Proceed', to: ['finalize'], end: null, limit: null },
        { name: 'Parallel', to: ['fanout'], end: null, limit: null },
      ])
      expect(stepsById.get('fanout')?.outcomes).toEqual([
        { name: 'Done', to: ['finalize', 'audit'], end: null, limit: null },
      ])
      expect(stepsById.get('audit')?.reviewOf).toEqual(['finalize'])
      expect(stepsById.has('finalize')).toBe(true)
      expect(stepsById.has('dropped')).toBe(false)
      expect(renamed).toContain('next: dropped')
      expect(renamed).toContain('finalize: 定稿')
      expect(renamed).toContain('finalize: 前缀')
    })

    it('preserves scalar next: done while updating sequence next, to, review_of, and locales when renaming step "done"', () => {
      const yaml = `format: 2
name: Done step rename
steps:
  - id: start
    name: Start
    prompt: Begin work.
    branches:
      - label: Go
        to: done
      - label: Parallel
        to: parallel
      - label: Terminal
        to: terminal
      - label: Finish now
        end: done
  - id: parallel
    name: Parallel
    prompt: Parallel path.
    next: [done]
  - id: terminal
    name: Terminal
    prompt: Ends workflow.
    next: done
  - id: done
    name: Final step
    prompt: Perform final step.
    next: done
locales:
  zh-CN:
    steps:
      done: 收尾
`
      expect(resolveWorkflowValidationError(inspectWorkflowYaml(yaml))).toBeNull()
      const renamed = patchWorkflowStep(yaml, 'done', { id: 'finish' })
      const inspected = inspectWorkflowYaml(renamed)
      expect(resolveWorkflowValidationError(inspected)).toBeNull()
      const stepsById = new Map(inspected.view!.steps.map((step) => [step.id, step]))

      // Scalar `next: done` terminal sentinels on both `terminal` and the renamed step stay intact.
      expect(stepsById.get('terminal')?.outcomes).toEqual([
        { name: 'Done', to: [], end: 'done', limit: null },
      ])
      expect(stepsById.get('finish')?.outcomes).toEqual([
        { name: 'Done', to: [], end: 'done', limit: null },
      ])
      // Branch `to: done` and sequence `next: [done]` update to `finish`.
      expect(stepsById.get('start')?.outcomes).toEqual([
        { name: 'Go', to: ['finish'], end: null, limit: null },
        { name: 'Parallel', to: ['parallel'], end: null, limit: null },
        { name: 'Terminal', to: ['terminal'], end: null, limit: null },
        { name: 'Finish now', to: [], end: 'done', limit: null },
      ])
      expect(stepsById.get('parallel')?.outcomes).toEqual([
        { name: 'Done', to: ['finish'], end: null, limit: null },
      ])
      expect(renamed).toContain('finish: 收尾')
    })

    it('still updates scalar next references when renaming ordinary step IDs', () => {
      const yaml = `format: 2
name: Normal rename
steps:
  - id: first
    name: First
    prompt: Start.
    next: draft
  - id: draft
    name: Draft
    prompt: Write draft.
    next: done
`
      const renamed = patchWorkflowStep(yaml, 'draft', { id: 'author' })
      const inspected = inspectWorkflowYaml(renamed)
      expect(resolveWorkflowValidationError(inspected)).toBeNull()
      const first = inspected.view!.steps.find((step) => step.id === 'first')
      expect(first?.outcomes).toEqual([{ name: 'Done', to: ['author'], end: null, limit: null }])
    })
  })
})
