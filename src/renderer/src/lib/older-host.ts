import { errorCode } from './host'
import { i18n } from './i18n'

/** The error in words when the task's computer runs a Kettu too old to know the request. */
export function tooOldForTask(error: unknown): unknown {
  if (errorCode(error) !== 'unknown_method') return error
  return Object.assign(new Error(i18n.t('tasks:hostTooOld')), { code: 'unknown_method' })
}
