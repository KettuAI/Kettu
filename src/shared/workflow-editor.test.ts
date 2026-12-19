import { describe, expect, it, vi } from 'vitest'
import { createUnsavedGuardController } from './unsaved-guard'
import type { WireWorkflowEntry, Workflow } from './workflow'
import { defaultWorkflowYaml, inspectWorkflowYaml, patchWorkflowMeta } from './workflow-ast'
import {
  isWorkflowDraftDirty,
  isWorkflowEditorDirty,
  isWorkflowEditorReady,
  normalizeWorkflowDraftYaml,
  resolveWorkflowAiPlanProjectPath,
  resolveWorkflowAiRewrite,
  resolveWorkflowEditorInitialYaml,
  resolveWorkflowEditorLoadState,
  resolveWorkflowEditorRead,
  resolveWorkflowEditorReadError,
  resolveWorkflowEditorSaveGuard,
  resolveWorkflowRunNowTarget,
  resolveWorkflowValidationError,
  selectWorkflowEditorProject,
  type WorkflowEditorProjectCandidate,
  type WorkflowEditorReadRecord,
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
})
