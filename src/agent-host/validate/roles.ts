// Checks the parameters of the role calls.

import type { HostParams } from '@shared/agent-host'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { PLUGIN_ITEM_NAME } from '@shared/plugins'
import {
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
  countRoleChars,
  normalizeRoleOneLine,
} from '@shared/role-editor-draft'
import { string, fields } from './fields'

export function roleSlug(o: Record<string, unknown>, key: string): string {
  const value = string(o, key, 64)
  if (!PLUGIN_ITEM_NAME.test(value) || value.includes('..')) {
    throw invalidParams(t('roles.invalidSlug'))
  }
  return value
}

function roleNeedList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 20) {
    throw invalidParams(`${field} must be a list of at most 20 names`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 200) {
      throw invalidParams(`${field} must contain non-empty names of at most 200 characters`)
    }
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

export function roleSave(params: unknown): HostParams<'roles.save'> {
  const o = fields(params)
  const slug = roleSlug(o, 'slug')
  const previousSlug = o.previousSlug === undefined ? undefined : roleSlug(o, 'previousSlug')
  if (typeof o.title !== 'string') throw invalidParams('title must be a string')
  if (
    o.title.length > ROLE_FILE_BYTES ||
    countRoleChars(normalizeRoleOneLine(o.title)) > ROLE_TITLE_CHARS
  ) {
    throw invalidParams(t('validate.tooLong', { key: 'title', max: ROLE_TITLE_CHARS }))
  }
  let description: string | undefined
  if (o.description !== undefined) {
    if (typeof o.description !== 'string') throw invalidParams('description must be a string')
    if (
      o.description.length > ROLE_FILE_BYTES ||
      countRoleChars(normalizeRoleOneLine(o.description)) > ROLE_DESCRIPTION_CHARS
    ) {
      throw invalidParams(
        t('validate.tooLong', { key: 'description', max: ROLE_DESCRIPTION_CHARS }),
      )
    }
    description = o.description
  }
  let suggests: HostParams<'roles.save'>['suggests']
  if (o.suggests !== undefined) {
    const raw = fields(o.suggests)
    const next: NonNullable<HostParams<'roles.save'>['suggests']> = {}
    for (const key of ['agent', 'model', 'effort'] as const) {
      const value = raw[key]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string') throw invalidParams(`suggests.${key} must be a string`)
      if (
        value.length > ROLE_FILE_BYTES ||
        countRoleChars(normalizeRoleOneLine(value)) > ROLE_SUGGESTION_CHARS
      ) {
        throw invalidParams(
          t('validate.tooLong', { key: `suggests.${key}`, max: ROLE_SUGGESTION_CHARS }),
        )
      }
      if (value.trim() !== '') next[key] = value
    }
    suggests = next
  }
  let needs: HostParams<'roles.save'>['needs']
  if (o.needs !== undefined) {
    const raw = fields(o.needs)
    needs = {
      skills: roleNeedList(raw.skills, 'needs.skills'),
      mcp: roleNeedList(raw.mcp, 'needs.mcp'),
    }
  }
  if (typeof o.body !== 'string') throw invalidParams('body must be a string')
  if (Buffer.byteLength(o.body, 'utf8') > ROLE_FILE_BYTES * 2) {
    throw invalidParams(t('roles.tooLarge', { bytes: ROLE_FILE_BYTES }))
  }
  const normalizedBody = o.body.replace(/\r\n?/g, '\n').trim()
  if (normalizedBody === '') throw invalidParams(t('roles.noInstructions'))
  if (Buffer.byteLength(normalizedBody, 'utf8') > ROLE_FILE_BYTES) {
    throw invalidParams(t('roles.tooLarge', { bytes: ROLE_FILE_BYTES }))
  }
  return {
    slug,
    ...(previousSlug !== undefined ? { previousSlug } : {}),
    title: o.title,
    ...(description !== undefined ? { description } : {}),
    ...(suggests !== undefined ? { suggests } : {}),
    ...(needs !== undefined ? { needs } : {}),
    body: o.body,
  }
}
