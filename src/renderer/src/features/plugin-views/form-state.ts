import { useCallback, useMemo, useState } from 'react'
import { formStart } from '@shared/plugin-page'
import type { PluginFormField, PluginFormValue, PluginFormValues } from '@shared/plugin-views'

/** Why a value cannot be sent, as a key of the view's texts. */
type Problem = 'number' | 'least' | 'most' | 'url'

/** A number as it is typed: what is no number yet stays on screen and is not sent. */
interface Typed {
  text: string
  value: number | null | undefined
}

export interface FormState {
  values: PluginFormValues
  /** A required field is empty or a value does not fit. */
  incomplete: boolean
  typed: Readonly<Record<string, Typed>>
  problem(field: PluginFormField): Problem | null
  set(key: string, value: PluginFormValue): void
  setTyped(key: string, typed: Typed): void
}

function isUrl(text: string): boolean {
  try {
    return /^https?:$/.test(new URL(text).protocol)
  } catch {
    return false
  }
}

/** A field's own number, when what is typed is one. */
export function readNumber(text: string): number | null | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return null
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed)) return undefined
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : undefined
}

function problemOf(
  field: PluginFormField,
  value: PluginFormValue | undefined,
  typed: Typed | undefined,
): Problem | null {
  if (field.type === 'number') {
    if (typed && typed.value === undefined) return 'number'
    if (typeof value !== 'number') return null
    if (field.min !== undefined && value < field.min) return 'least'
    if (field.max !== undefined && value > field.max) return 'most'
  }
  if (field.type === 'url' && typeof value === 'string' && value.trim() !== '') {
    return isUrl(value.trim()) ? null : 'url'
  }
  return null
}

function isMissing(field: PluginFormField, value: PluginFormValue | undefined): boolean {
  if (!('required' in field) || field.required !== true) return false
  return value === null || value === undefined || String(value).trim() === ''
}

/**
 * The values of a form: what the user changed, over what the script gives. A field nobody touched
 * follows the script when the view is read again, and one the user is in never changes under them.
 */
export function useFormState(fields: readonly PluginFormField[]): FormState {
  const [touched, setTouched] = useState<PluginFormValues>({})
  const [typed, setTypedAll] = useState<Record<string, Typed>>({})
  const values = useMemo(() => {
    const start = formStart(fields)
    const kept = Object.entries(touched).filter(([key]) => Object.hasOwn(start, key))
    return { ...start, ...Object.fromEntries(kept) }
  }, [fields, touched])
  const set = useCallback((key: string, value: PluginFormValue) => {
    setTouched((current) => ({ ...current, [key]: value }))
  }, [])
  const setTyped = useCallback(
    (key: string, next: Typed) => {
      setTypedAll((current) => ({ ...current, [key]: next }))
      if (next.value !== undefined) set(key, next.value)
    },
    [set],
  )
  const problem = (field: PluginFormField) => problemOf(field, values[field.key], typed[field.key])
  const incomplete = fields.some(
    (field) => isMissing(field, values[field.key]) || problem(field) !== null,
  )
  return { values, incomplete, typed, problem, set, setTyped }
}
