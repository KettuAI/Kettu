import { describe, expect, it } from 'vitest'
import type { Workflow } from './workflow'
import {
  resolveWorkflowAiPlanProjectPath,
  resolveWorkflowAiRewrite,
  resolveWorkflowRunNowTarget,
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
})
