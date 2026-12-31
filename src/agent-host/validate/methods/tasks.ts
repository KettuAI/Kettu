import {
  none,
  fields,
  sessionId,
  string,
  ID_CHARS,
  position,
  flag,
  optionalNote,
  optionalString,
  optionalRequestId,
  optionalFlag,
  absolutePath,
  URL_CHARS,
} from '../fields'
import {
  routineChanges,
  routineChat,
  routineDraft,
  routineId,
  routineKeptRunSessions,
} from '../routines'
import { isSessionPinScope, type SessionPinScope } from '@shared/agent-host'
import { invalidParams } from '../../errors'
import { roleSave, roleSlug } from '../roles'
import {
  workflowId,
  workflowAddSource,
  workflowSave,
  workflowPlan,
  WORKFLOW_HASH,
  stepId,
  stepPickOf,
  workflowSettingsChange,
  suggestionId,
  answerSuggestion,
  taskId,
  checkRoles,
  taskStart,
  optionalStepInputAttachments,
  optionalPositiveCap,
  autoModelPoolOf,
} from '../workflows'
import {
  TASK_NOTE_CHARS,
  TASK_TEXT_CHARS,
  STEP_INPUT_CHOICE_CHARS,
  MAX_WORKFLOW_ROUNDS,
  MAX_WORKFLOW_DURATION_MINUTES,
  TASK_TITLE_CHARS,
} from '@shared/workflow'
import { type WorkflowPermissionMode, isWorkflowPermissionMode } from '@shared/permission-modes'
import { inspection } from '../git'
import { autoFixPullRequest } from '../autofix'
import { githubReferenceOf, GITHUB_PULL_REQUEST_URL } from '@shared/git'
import type { ValidatorsOf } from './types'
import type { Platform } from '@shared/platform'

/** Checks the parameters of the `routines.*`, `roles.*`, `workflows.*`, `tasks.*`, `autofix.*` methods. */
export function tasksValidators(
  platform: Platform,
): ValidatorsOf<'routines' | 'roles' | 'workflows' | 'tasks' | 'autofix'> {
  return {
    'routines.list': none,
    'routines.create': (params) => routineDraft(params, platform),
    'routines.update': (params) => {
      const o = fields(params)
      return { routineId: routineId(o), changes: routineChanges(o.changes, platform) }
    },
    'routines.delete': (params) => ({ routineId: routineId(fields(params)) }),
    'routines.deliveryTargets': (params) => ({
      botId: string(fields(params), 'botId', ID_CHARS),
    }),
    'routines.setDelivery': (params) => {
      const o = fields(params)
      return { routineId: routineId(o), to: routineChat(o.to) }
    },
    'routines.runNow': (params) => ({ routineId: routineId(fields(params)) }),
    'routines.answerChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'decline') {
        throw invalidParams('decision must be confirm or decline')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'routines.cancelRun': (params) => ({ runId: string(fields(params), 'runId', ID_CHARS) }),
    'routines.runs': (params) => {
      const o = fields(params)
      return {
        routineId: routineId(o),
        ...(o.before === undefined ? {} : { before: position(o, 'before') }),
      }
    },
    'routines.countRemoved': (params) => {
      const o = fields(params)
      return {
        routineId: routineId(o),
        keptRunSessions: routineKeptRunSessions(o.keptRunSessions),
      }
    },
    'routines.markSeen': (params) => ({ routineId: routineId(fields(params)) }),
    'roles.list': none,
    'roles.listEditable': none,
    'roles.save': roleSave,
    'roles.delete': (params) => ({ slug: roleSlug(fields(params), 'slug') }),
    'roles.listMarket': none,
    'roles.previewMarketplace': (params) => ({ id: string(fields(params), 'id', 64) }),
    'roles.installMarketplace': (params) => ({ id: string(fields(params), 'id', 64) }),
    'roles.installFolder': (params) => ({
      path: absolutePath(fields(params), 'path', platform),
    }),
    'roles.setMarketEnabled': (params) => {
      const o = fields(params)
      return { id: string(o, 'id', 64), enabled: flag(o, 'enabled') }
    },
    'roles.uninstallMarket': (params) => ({ id: string(fields(params), 'id', 64) }),
    'roles.preparePublish': (params) => ({ slug: roleSlug(fields(params), 'slug') }),
    'workflows.list': none,
    'workflows.read': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.add': workflowAddSource,
    'workflows.save': workflowSave,
    'workflows.plan': (params) => workflowPlan(params, platform),
    'workflows.cancelPlan': (params) => {
      const planId = string(fields(params), 'planId', 128).trim()
      if (!planId) throw invalidParams('planId must not be empty')
      return { planId }
    },
    'workflows.update': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.approve': (params) => {
      const o = fields(params)
      const hash = string(o, 'hash', 64)
      if (!WORKFLOW_HASH.test(hash)) throw invalidParams('hash must be a SHA-256 in hex')
      return { workflowId: workflowId(o), hash }
    },
    'workflows.keepMine': (params) => {
      const o = fields(params)
      const hash = string(o, 'hash', 64)
      if (!WORKFLOW_HASH.test(hash)) throw invalidParams('hash must be a SHA-256 in hex')
      return { workflowId: workflowId(o), hash }
    },
    'workflows.undoApprove': (params) => {
      const o = fields(params)
      return { workflowId: workflowId(o), copyId: string(o, 'copyId', 64) }
    },
    'workflows.remove': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.pin': (params) => {
      const o = fields(params)
      return { workflowId: workflowId(o), stepId: stepId(o), pick: stepPickOf(o.pick ?? null) }
    },
    'workflows.setEnabled': (params) => {
      const o = fields(params)
      return { workflowId: workflowId(o), enabled: flag(o, 'enabled') }
    },
    'workflows.settings': none,
    'workflows.setSettings': workflowSettingsChange,
    'workflows.suggestions': (params) => ({ sessionId: sessionId(fields(params)) }),
    'workflows.suggestionFile': (params) => ({ id: suggestionId(fields(params)) }),
    'workflows.answerSuggestion': (params) => answerSuggestion(params, platform),
    'tasks.list': none,
    'tasks.get': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.sessions': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.checkRoles': checkRoles,
    'tasks.start': (params) => taskStart(params, platform),
    'tasks.review': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        approve: flag(o, 'approve'),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.answer': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        outcome: string(o, 'outcome', 60),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.triggerInput': (params) => {
      const o = fields(params)
      const roundId = optionalString(o, 'roundId', 64)
      const text = optionalNote(o, 'text', TASK_TEXT_CHARS)
      const choice = optionalNote(o, 'choice', STEP_INPUT_CHOICE_CHARS)
      const outcome = optionalString(o, 'outcome', 60)
      const attachments = optionalStepInputAttachments(o)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(roundId === undefined ? {} : { roundId }),
        ...(text === undefined ? {} : { text }),
        ...(choice === undefined ? {} : { choice }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(attachments === undefined ? {} : { attachments }),
      }
    },
    'tasks.completeStep': (params) => {
      const o = fields(params)
      const roundId = optionalString(o, 'roundId', 64)
      const outcome = optionalString(o, 'outcome', 60)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(roundId === undefined ? {} : { roundId }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.retriggerStep': (params) => {
      const o = fields(params)
      const text = optionalNote(o, 'text', TASK_TEXT_CHARS)
      const choice = optionalString(o, 'choice', STEP_INPUT_CHOICE_CHARS)
      const outcome = optionalString(o, 'outcome', 60)
      const attachments = optionalStepInputAttachments(o)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(text === undefined ? {} : { text }),
        ...(choice === undefined ? {} : { choice }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(attachments === undefined ? {} : { attachments }),
        ...optionalRequestId(o),
      }
    },
    'tasks.skipStep': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o), skip: flag(o, 'skip') }
    },
    'tasks.finishEarly': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.changeOutcome': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        outcome: string(o, 'outcome', 60),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.retry': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return { taskId: taskId(o), stepId: stepId(o), ...(note === undefined ? {} : { note }) }
    },
    'tasks.clearAsking': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), roundId: string(o, 'roundId', 64) }
    },
    'tasks.reopenRound': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.runLocal': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.extendSendBackLimit': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.extendCircuitBreaker': (params) => {
      const o = fields(params)
      const addRounds = optionalPositiveCap(o, 'addRounds', MAX_WORKFLOW_ROUNDS)
      const addDurationMinutes = optionalPositiveCap(
        o,
        'addDurationMinutes',
        MAX_WORKFLOW_DURATION_MINUTES,
      )
      const unlimited = optionalFlag(o, 'unlimited')
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        ...(addRounds === undefined ? {} : { addRounds }),
        ...(addDurationMinutes === undefined ? {} : { addDurationMinutes }),
        ...(unlimited === undefined ? {} : { unlimited }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.ignorePlanLimits': (params) => {
      const o = fields(params)
      const step = o.stepId === undefined ? undefined : stepId(o)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        ...(step === undefined ? {} : { stepId: step }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.setAutoPool': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), pool: autoModelPoolOf(o.pool, 'pool') }
    },
    'tasks.allowSharedReview': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.cancel': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.inspectWorktree': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), lane: string(o, 'lane', ID_CHARS) }
    },
    'tasks.leftWorktrees': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.removeWorktree': (params) => {
      const o = fields(params)
      return {
        taskId: taskId(o),
        lane: string(o, 'lane', ID_CHARS),
        expected: inspection(o.expected, platform),
      }
    },
    'tasks.delete': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.note': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), text: string(o, 'text', TASK_NOTE_CHARS) }
    },
    'tasks.pin': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o), pick: stepPickOf(o.pick ?? null) }
    },
    'tasks.saveWorkflow': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.publishWorkflow': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.update': (params) => {
      const o = fields(params)
      const title = optionalString(o, 'title', TASK_TITLE_CHARS)
      const pinned = optionalFlag(o, 'pinned')
      let pinScope: SessionPinScope | undefined
      if (o.pinScope !== undefined) {
        if (pinned !== true) {
          throw invalidParams('pinScope requires pinned to be true')
        }
        if (!isSessionPinScope(o.pinScope)) {
          throw invalidParams('pinScope must be global, project or sidebar')
        }
        pinScope = o.pinScope
      }
      const archived = optionalFlag(o, 'archived')
      const unread = optionalFlag(o, 'unread')
      let permissionMode: WorkflowPermissionMode | undefined
      if (o.permissionMode !== undefined) {
        if (!isWorkflowPermissionMode(o.permissionMode)) {
          throw invalidParams('permissionMode must be ask, accept-edits, auto or full-access')
        }
        permissionMode = o.permissionMode
      }
      return {
        taskId: taskId(o),
        ...(title === undefined ? {} : { title }),
        ...(pinned === undefined ? {} : { pinned }),
        ...(pinScope === undefined ? {} : { pinScope }),
        ...(archived === undefined ? {} : { archived }),
        ...(unread === undefined ? {} : { unread }),
        ...(permissionMode === undefined ? {} : { permissionMode }),
      }
    },
    'autofix.toggle': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      const pr = autoFixPullRequest(o.pr)
      if (o.enabled !== undefined && typeof o.enabled !== 'boolean') {
        throw invalidParams('enabled must be boolean')
      }
      return {
        projectPath,
        pr,
        ...(o.enabled === undefined ? {} : { enabled: o.enabled }),
      }
    },
    'autofix.retry': (params) => {
      const o = fields(params)
      const prUrl = string(o, 'prUrl', URL_CHARS)
      const ref = githubReferenceOf(prUrl)
      if (!GITHUB_PULL_REQUEST_URL.test(prUrl) || ref?.kind !== 'pull') {
        throw invalidParams('prUrl is not a GitHub pull request')
      }
      return { prUrl }
    },
    'autofix.snapshot': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      return o.projectPath === undefined
        ? {}
        : { projectPath: absolutePath(o, 'projectPath', platform) }
    },
  }
}
