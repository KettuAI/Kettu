// Checks the parameters of the Routine calls.

import { isWorkflowPermissionMode, type WorkflowPermissionMode } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import {
  isPermissionScope,
  isRoutineReportPolicy,
  isSchedule,
  isTimeLimit,
  isKeptRunSessions,
  DEFAULT_KEPT_RUN_SESSIONS,
  ROUTINE_ID,
  ROUTINE_NAME_CHARS,
  ROUTINE_OPTION_CHARS,
  ROUTINE_OPTION_LIMIT,
  ROUTINE_PATH_CHARS,
  ROUTINE_READ_ROOTS_LIMIT,
  ROUTINE_REPORT_POLICIES,
  PROMPT_CHARS,
  type RoutineChanges,
  type RoutineDraft,
  type RoutineOption,
  type RoutineReportPolicy,
} from '@shared/routines'
import type { RoutineChat } from '@shared/routine-delivery'
import {
  isRoutineSendMode,
  ROUTINE_TARGET_ID_CHARS,
  type RoutineSendMode,
} from '@shared/routine-target'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { isAbsolutePath } from '../paths'
import {
  type Fields,
  string,
  ID_CHARS,
  isRecord,
  fields,
  absolutePath,
  optionalFlag,
  agentId,
  flag,
} from './fields'

export function routineId(o: Fields, key = 'routineId'): string {
  const value = string(o, key, ID_CHARS)
  if (!ROUTINE_ID.test(value)) throw invalidParams(`${key} is not a routine id`)
  return value
}

/** The chat a routine's results go to, by its ids alone; null for none. */
export function routineChat(value: unknown): RoutineChat | null {
  if (value === null) return null
  const o = fields(value)
  return {
    botId: string(o, 'botId', ID_CHARS),
    channelKey: string(o, 'channelKey', ID_CHARS),
    chatId: string(o, 'chatId', ID_CHARS),
  }
}

/** The session a routine runs in and its send mode, each only when named; null unbinds. */
function routineTarget(o: Fields): {
  targetSessionId?: string | null
  sendMode?: RoutineSendMode
} {
  const target =
    o.targetSessionId === undefined
      ? {}
      : {
          targetSessionId:
            o.targetSessionId === null || o.targetSessionId === ''
              ? null
              : string(o, 'targetSessionId', ROUTINE_TARGET_ID_CHARS),
        }
  if (o.sendMode === undefined) return target
  if (!isRoutineSendMode(o.sendMode)) throw invalidParams('sendMode must be queue or steer')
  return { ...target, sendMode: o.sendMode }
}

/** A new routine names a session or none: a draft has nothing to unbind. */
function draftTarget({
  targetSessionId,
  sendMode,
}: ReturnType<typeof routineTarget>): Pick<RoutineDraft, 'targetSessionId' | 'sendMode'> {
  return {
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(sendMode ? { sendMode } : {}),
  }
}

/** A routine's option values, by id. */
function routineOptions(value: unknown): RoutineOption[] {
  if (!Array.isArray(value) || value.length > ROUTINE_OPTION_LIMIT) {
    throw invalidParams(`options must be a list of at most ${ROUTINE_OPTION_LIMIT}`)
  }
  return value.map((item: unknown, index) => {
    if (!isRecord(item)) throw invalidParams(`options[${index}] must be an object`)
    const option = fields(item)
    const id = string(option, 'id', ROUTINE_OPTION_CHARS)
    const v = option.value
    if (!(typeof v === 'boolean' || (typeof v === 'string' && v.length <= ROUTINE_OPTION_CHARS))) {
      throw invalidParams(
        `options[${index}].value must be a boolean or at most ${ROUTINE_OPTION_CHARS} characters`,
      )
    }
    return { id, value: v }
  })
}

function routineTrigger(value: unknown): {
  kind: 'schedule'
  schedule: import('@shared/routines').Schedule
} {
  if (!isRecord(value) || value.kind !== 'schedule' || !isSchedule(value.schedule)) {
    throw invalidParams('trigger must be a schedule')
  }
  const s = value.schedule
  let schedule: import('@shared/routines').Schedule
  switch (s.kind) {
    case 'once':
      schedule = { kind: 'once', at: s.at, ...(s.timeZone ? { timeZone: s.timeZone } : {}) }
      break
    case 'every':
      schedule = { kind: 'every', minutes: s.minutes, from: s.from }
      break
    case 'weekly':
      schedule = {
        kind: 'weekly',
        days: [...s.days],
        time: s.time,
        ...(s.timeZone ? { timeZone: s.timeZone } : {}),
      }
      break
    case 'cron':
      schedule = {
        kind: 'cron',
        expression: s.expression,
        ...(s.timeZone ? { timeZone: s.timeZone } : {}),
      }
      break
  }
  return { kind: 'schedule', schedule }
}

function routineScope(value: unknown): import('@shared/routines').PermissionScope {
  if (!isPermissionScope(value)) throw invalidParams('scope must be a permission scope')
  return value
}

function routineTimeLimit(value: unknown): import('@shared/routines').TimeLimitMinutes {
  if (!isTimeLimit(value)) throw invalidParams('timeLimitMinutes is not a time limit')
  return value
}

export function routineKeptRunSessions(value: unknown): import('@shared/routines').KeptRunSessions {
  if (!isKeptRunSessions(value)) throw invalidParams('keptRunSessions is not one of the choices')
  return value
}

function routineProjectPath(o: Fields, platform: Platform): string | null {
  return o.projectPath === null ? null : absolutePath(o, 'projectPath', platform)
}

/** 校验定时任务的额外可读文件夹列表（必须为合法的本机绝对路径数组，且不超过上限）。 */
function routineReadRoots(value: unknown, platform: Platform): string[] {
  if (!Array.isArray(value)) throw invalidParams('readRoots must be a list of folder paths')
  if (value.length > ROUTINE_READ_ROOTS_LIMIT) {
    throw invalidParams(`readRoots may have at most ${ROUTINE_READ_ROOTS_LIMIT} folders`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > ROUTINE_PATH_CHARS) {
      throw invalidParams(`readRoots[${index}] must be a non-empty folder path`)
    }
    if (item.includes('\0')) throw invalidParams(`readRoots[${index}] contains a NUL character`)
    if (!isAbsolutePath(item, platform)) {
      throw invalidParams(`readRoots[${index}] must be an absolute path`)
    }
    return item
  })
}

function routineReportPolicy(value: unknown): RoutineReportPolicy {
  if (!isRoutineReportPolicy(value)) {
    throw invalidParams(`reportPolicy must be ${ROUTINE_REPORT_POLICIES.join(', ')}`)
  }
  return value
}

export function routineDraft(value: unknown, platform: Platform): RoutineDraft {
  const o = fields(value)
  const name = o.name === undefined ? '' : o.name
  if (typeof name !== 'string' || name.length > ROUTINE_NAME_CHARS) {
    throw invalidParams(t('validate.routineName', { max: ROUTINE_NAME_CHARS }))
  }
  if (typeof o.prompt !== 'string' || o.prompt.trim() === '' || o.prompt.length > PROMPT_CHARS) {
    throw invalidParams(t('validate.routinePrompt', { max: PROMPT_CHARS }))
  }
  let permissionMode: WorkflowPermissionMode | null | undefined
  if (o.permissionMode !== undefined) {
    if (o.permissionMode === null) {
      permissionMode = null
    } else if (isWorkflowPermissionMode(o.permissionMode)) {
      permissionMode = o.permissionMode
    } else {
      throw invalidParams('permissionMode must be ask, accept-edits, auto, full-access or null')
    }
  }
  const enabled = optionalFlag(o, 'enabled')
  const allowSubsessions = optionalFlag(o, 'allowSubsessions')
  const keepAllRunSessions = optionalFlag(o, 'keepAllRunSessions')
  const reportPolicy =
    o.reportPolicy === undefined ? undefined : routineReportPolicy(o.reportPolicy)
  const inheritBotAgent = optionalFlag(o, 'inheritBotAgent')
  const readRoots = o.readRoots === undefined ? undefined : routineReadRoots(o.readRoots, platform)
  return {
    name,
    prompt: o.prompt,
    agentId: agentId(o),
    projectPath: routineProjectPath(o, platform),
    ...(readRoots === undefined ? {} : { readRoots }),
    ...(o.botId === undefined
      ? {}
      : {
          botId: o.botId === null || o.botId === '' ? null : string(o, 'botId', ID_CHARS),
        }),
    ...(inheritBotAgent === undefined ? {} : { inheritBotAgent }),
    ...draftTarget(routineTarget(o)),
    options: routineOptions(o.options),
    trigger: routineTrigger(o.trigger),
    scope: routineScope(o.scope),
    ...(enabled === undefined ? {} : { enabled }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(allowSubsessions === undefined ? {} : { allowSubsessions }),
    ...(reportPolicy === undefined ? {} : { reportPolicy }),
    timeLimitMinutes: routineTimeLimit(o.timeLimitMinutes),
    // Clients older than the setting send none.
    keptRunSessions:
      o.keptRunSessions === undefined
        ? DEFAULT_KEPT_RUN_SESSIONS
        : routineKeptRunSessions(o.keptRunSessions),
    ...(keepAllRunSessions === undefined ? {} : { keepAllRunSessions }),
  }
}

/** The fields of a draft an update may change, each only when named. */
export function routineChanges(value: unknown, platform: Platform): RoutineChanges {
  const o = fields(value)
  const known = new Set([
    'name',
    'prompt',
    'agentId',
    'projectPath',
    'readRoots',
    'botId',
    'inheritBotAgent',
    'options',
    'trigger',
    'scope',
    'permissionMode',
    'allowSubsessions',
    'reportPolicy',
    'timeLimitMinutes',
    'keptRunSessions',
    'keepAllRunSessions',
    'enabled',
    'targetSessionId',
    'sendMode',
  ])
  for (const key of Object.keys(o)) {
    if (!known.has(key)) throw invalidParams(`Unknown change "${key}"`)
  }
  const changes: RoutineChanges = { ...routineTarget(o) }
  if (o.name !== undefined) {
    if (typeof o.name !== 'string' || o.name.length > ROUTINE_NAME_CHARS) {
      throw invalidParams(t('validate.routineName', { max: ROUTINE_NAME_CHARS }))
    }
    changes.name = o.name
  }
  if (o.prompt !== undefined) {
    if (typeof o.prompt !== 'string' || o.prompt.trim() === '' || o.prompt.length > PROMPT_CHARS) {
      throw invalidParams(t('validate.routinePrompt', { max: PROMPT_CHARS }))
    }
    changes.prompt = o.prompt
  }
  if (o.agentId !== undefined) changes.agentId = agentId(o)
  if (o.projectPath !== undefined) changes.projectPath = routineProjectPath(o, platform)
  if (o.readRoots !== undefined) changes.readRoots = routineReadRoots(o.readRoots, platform)
  if (o.botId !== undefined) {
    changes.botId = o.botId === null || o.botId === '' ? null : string(o, 'botId', ID_CHARS)
  }
  if (o.inheritBotAgent !== undefined) {
    changes.inheritBotAgent = flag(o, 'inheritBotAgent')
  }
  if (o.options !== undefined) changes.options = routineOptions(o.options)
  if (o.trigger !== undefined) changes.trigger = routineTrigger(o.trigger)
  if (o.scope !== undefined) changes.scope = routineScope(o.scope)
  if (o.permissionMode !== undefined) {
    if (o.permissionMode === null) {
      changes.permissionMode = null
    } else if (isWorkflowPermissionMode(o.permissionMode)) {
      changes.permissionMode = o.permissionMode
    } else {
      throw invalidParams('permissionMode must be ask, accept-edits, auto, full-access or null')
    }
  }
  if (o.allowSubsessions !== undefined) {
    changes.allowSubsessions = flag(o, 'allowSubsessions')
  }
  if (o.reportPolicy !== undefined) {
    changes.reportPolicy = routineReportPolicy(o.reportPolicy)
  }
  if (o.timeLimitMinutes !== undefined)
    changes.timeLimitMinutes = routineTimeLimit(o.timeLimitMinutes)
  if (o.keptRunSessions !== undefined)
    changes.keptRunSessions = routineKeptRunSessions(o.keptRunSessions)
  if (o.keepAllRunSessions !== undefined) {
    changes.keepAllRunSessions = flag(o, 'keepAllRunSessions')
  }
  if (o.enabled !== undefined) changes.enabled = flag(o, 'enabled')
  return changes
}
