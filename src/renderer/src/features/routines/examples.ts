// The example routines offered on the empty Routines page and at the top of New routine.

import type { PermissionScope, Schedule } from '@shared/routines'
import { i18n } from '@renderer/lib/i18n'

export const ROUTINE_EXAMPLES = [
  'triage',
  'tests',
  'dependencies',
  'changelog',
  'links',
  'review',
] as const

export type RoutineExampleId = (typeof ROUTINE_EXAMPLES)[number]

export interface RoutineExample {
  id: RoutineExampleId
  name: string
  prompt: string
  schedule: Schedule
  scope: PermissionScope
}

const WEEKDAYS = [1, 2, 3, 4, 5]
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]

/** Today's local midnight, which the six-hourly example is counted from. */
function midnight(): number {
  const date = new Date()
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function scheduleOf(id: RoutineExampleId): Schedule {
  switch (id) {
    case 'triage':
      return { kind: 'weekly', days: WEEKDAYS, time: '09:00' }
    case 'tests':
      return { kind: 'weekly', days: EVERY_DAY, time: '02:00' }
    case 'dependencies':
      return { kind: 'weekly', days: [1], time: '08:30' }
    case 'changelog':
      return { kind: 'weekly', days: [5], time: '17:00' }
    case 'links':
      return { kind: 'every', minutes: 360, from: midnight() }
    case 'review':
      return { kind: 'weekly', days: [0], time: '20:00' }
  }
}

function scopeOf(id: RoutineExampleId): PermissionScope {
  switch (id) {
    case 'tests':
      return { level: 'commands', web: false }
    case 'dependencies':
    case 'links':
      return { level: 'read', web: true }
    default:
      return { level: 'read', web: false }
  }
}

/** An example in the interface's language. */
export function routineExample(id: RoutineExampleId): RoutineExample {
  return {
    id,
    name: i18n.t(`routines:examples.${id}.name`),
    prompt: i18n.t(`routines:examples.${id}.prompt`),
    schedule: scheduleOf(id),
    scope: scopeOf(id),
  }
}

function sameExampleSchedule(a: Schedule, b: Schedule): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'weekly':
      return (
        b.kind === 'weekly' &&
        a.time === b.time &&
        a.days.length === b.days.length &&
        a.days.every((day, index) => day === b.days[index])
      )
    case 'every':
      return b.kind === 'every' && a.minutes === b.minutes
    case 'once':
      return b.kind === 'once' && a.at === b.at
    case 'cron':
      return b.kind === 'cron' && a.expression === b.expression
  }
}

/** Returns the example id whose fields match the current New routine form, or `null`. */
export function matchingRoutineExampleId(fields: {
  name: string
  prompt: string
  schedule: Schedule
  scope: PermissionScope
}): RoutineExampleId | null {
  for (const id of ROUTINE_EXAMPLES) {
    const example = routineExample(id)
    if (
      fields.name === example.name &&
      fields.prompt === example.prompt &&
      fields.scope.level === example.scope.level &&
      fields.scope.web === example.scope.web &&
      sameExampleSchedule(fields.schedule, example.schedule)
    ) {
      return id
    }
  }
  return null
}
