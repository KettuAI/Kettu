import {
  isValidProjectGroupId,
  MAX_PROJECT_GROUP_NAME,
  validateProjectGroupName,
} from '@shared/project-groups'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { ID_CHARS } from './fields'

/** A Bot group's name as it is kept, refused when it is empty or too long. */
export function botGroupName(raw: unknown): string {
  const checked = validateProjectGroupName(raw)
  if (checked.ok) return checked.name
  throw invalidParams(
    checked.reason === 'too_long'
      ? t('project.groupNameTooLong', { max: MAX_PROJECT_GROUP_NAME })
      : t('project.groupNameEmpty'),
  )
}

export function botGroupId(value: unknown): string {
  if (!isValidProjectGroupId(value)) throw invalidParams('A Bot group needs a valid id')
  return value
}

export function botIdList(value: unknown, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) {
    throw invalidParams(`botIds must be an array of at most ${max} Bot IDs`)
  }
  return value.map((item) => {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
      throw invalidParams('Each botId must be a non-empty string')
    }
    return item.trim()
  })
}
