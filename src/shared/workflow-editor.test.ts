import { describe, expect, it, vi } from 'vitest'
import { createUnsavedGuardController } from './unsaved-guard'
import type { Workflow } from './workflow'
import { defaultWorkflowYaml, inspectWorkflowYaml, patchWorkflowMeta } from './workflow-ast'
import {
  isWorkflowDraftDirty,
  normalizeWorkflowDraftYaml,
  resolveWorkflowAiPlanProjectPath,
  resolveWorkflowAiRewrite,
  resolveWorkflowRunNowTarget,
  resolveWorkflowValidationError,
  selectWorkflowEditorProject,
  type WorkflowEditorProjectCandidate,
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
})
