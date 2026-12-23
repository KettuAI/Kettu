// What a plugin's script answers for a view or an action, checked and cut to the format's limits
// before any window sees it. A shape that does not fit is refused with the path of the field; a
// field this Kettu does not know is dropped, since a version of the format only ever adds fields.

import {
  isPluginViewIcon,
  PLUGIN_ACTION_ID,
  PLUGIN_FIELD_KEY,
  PLUGIN_VIEW_ID,
  PLUGIN_VIEW_LIMITS as LIMITS,
  PLUGIN_VIEW_PARAM_KEY,
  PLUGIN_VIEW_TONES,
  type PluginActionsContent,
  type PluginDetailContent,
  type PluginFormContent,
  type PluginFormField,
  type PluginFormValue,
  type PluginFormValues,
  type PluginListContent,
  type PluginListGroup,
  type PluginProgress,
  type PluginViewAction,
  type PluginViewActionResult,
  type PluginViewBadge,
  type PluginDrawnContent,
  type PluginDrawnKind,
  type PluginViewParams,
  type PluginViewRow,
  type PluginViewTone,
} from '@shared/plugin-views'

/** A shape the format does not allow; its message names the field. */
export class ViewDataError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ViewDataError'
  }
}

/** What a view's data may point at: the ids of the plugin's declared views. */
export interface ViewCheck {
  views: ReadonlySet<string>
  /** Hears of what was left out of a page, by the path of it and why. */
  leftOut?(what: string): void
}

export type Raw = Record<string, unknown>

export function bad(path: string, what: string): never {
  throw new ViewDataError(`${path} ${what}`)
}

export function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function at(path: string, key: string): string {
  return path === '' ? key : `${path}.${key}`
}

export function record(value: unknown, path: string): Raw {
  if (!isRecord(value)) return bad(path, 'must be an object')
  return value
}

export function array(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value)) return bad(path, 'must be a list')
  if (value.length > max) return bad(path, `has more than ${max} items`)
  return value
}

/** A text that may be left out, cut at `max`. */
export function optionalText(o: Raw, key: string, path: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return bad(at(path, key), 'must be text')
  return value.slice(0, max)
}

/** A text that must be there and show something, cut at `max`. */
export function requiredText(o: Raw, key: string, path: string, max: number): string {
  const value = optionalText(o, key, path, max)
  if (value === undefined || value.trim() === '') return bad(at(path, key), 'must be text')
  return value
}

export function optionalFlag(o: Raw, key: string, path: string): boolean | undefined {
  const value = o[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') return bad(at(path, key), 'must be true or false')
  return value
}

/** An icon of the fixed set; one that is not in it is left out, since it only decorates. */
export function icon(o: Raw): { icon?: PluginViewRow['icon'] } {
  return isPluginViewIcon(o.icon) ? { icon: o.icon } : {}
}

/** A tone of the set; one that is not in it draws as neutral, like one left out. */
export function tone(o: Raw): { tone?: PluginViewTone } {
  return (PLUGIN_VIEW_TONES as readonly unknown[]).includes(o.tone)
    ? { tone: o.tone as PluginViewTone }
    : {}
}

/** A number that is one: not NaN, not endless and within what a window can count with. */
export function optionalNumber(
  o: Raw,
  key: string,
  path: string,
  min = -Number.MAX_VALUE,
  max = Number.MAX_VALUE,
): number | undefined {
  const value = o[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    const range =
      max < Number.MAX_VALUE
        ? ` from ${min} to ${max}`
        : min > -Number.MAX_VALUE
          ? ` of ${min} or more`
          : ''
    return bad(at(path, key), `must be a number${range}`)
  }
  return value
}

/** The last moment a date can name, in milliseconds. */
export const LAST_MOMENT = 8_640_000_000_000_000

/** A time in milliseconds since the epoch. */
export function optionalTime(o: Raw, key: string, path: string): number | undefined {
  return optionalNumber(o, key, path, 0, LAST_MOMENT)
}

export function parseProgress(value: unknown, path: string): PluginProgress | undefined {
  if (value === undefined || value === null) return undefined
  const o = record(value, path)
  const done = optionalNumber(o, 'done', path, 0)
  if (done === undefined) return bad(`${path}.done`, 'must be a number of 0 or more')
  const total = optionalNumber(o, 'total', path, 0) ?? 100
  if (total === 0) return bad(`${path}.total`, 'must be more than 0')
  return { done, total, ...tone(o) }
}

export function set<T extends object>(out: T, key: string, value: unknown): void {
  if (value !== undefined) (out as Record<string, unknown>)[key] = value
}

/** The parameters a view is opened with. */
export function parseParams(value: unknown, path: string): PluginViewParams {
  if (value === undefined || value === null) return {}
  const o = record(value, path)
  const keys = Object.keys(o)
  if (keys.length > LIMITS.params) return bad(path, `has more than ${LIMITS.params} entries`)
  const out: PluginViewParams = {}
  for (const key of keys) {
    if (!PLUGIN_VIEW_PARAM_KEY.test(key)) return bad(`${path}.${key.slice(0, 40)}`, 'is not a name')
    const item = o[key]
    if (typeof item !== 'string') return bad(`${path}.${key}`, 'must be text')
    out[key] = item.slice(0, LIMITS.paramValue)
  }
  return out
}

export function parseAction(value: unknown, path: string, check: ViewCheck): PluginViewAction {
  const o = record(value, path)
  const { id } = o
  if (typeof id !== 'string' || !PLUGIN_ACTION_ID.test(id)) return bad(`${path}.id`, 'is not an id')
  const action: PluginViewAction = {
    id,
    label: requiredText(o, 'label', path, LIMITS.actionLabel),
    ...icon(o),
  }
  set(action, 'description', optionalText(o, 'description', path, LIMITS.actionDescription))
  set(action, 'confirm', optionalText(o, 'confirm', path, LIMITS.confirm))
  for (const key of ['primary', 'destructive', 'disabled'] as const) {
    const flag = optionalFlag(o, key, path)
    if (flag === true) action[key] = true
  }
  if (o.open !== undefined && o.open !== null) {
    const open = record(o.open, `${path}.open`)
    const view = open.view
    if (typeof view !== 'string' || !PLUGIN_VIEW_ID.test(view) || !check.views.has(view)) {
      return bad(`${path}.open.view`, 'is not a view of this plugin')
    }
    const params = parseParams(open.params, `${path}.open.params`)
    action.open = Object.keys(params).length > 0 ? { view, params } : { view }
  }
  return action
}

export function parseActions(
  value: unknown,
  path: string,
  max: number,
  check: ViewCheck,
): PluginViewAction[] | undefined {
  if (value === undefined || value === null) return undefined
  const actions = array(value, path, max).map((item, i) =>
    parseAction(item, `${path}[${i}]`, check),
  )
  const ids = new Set<string>()
  for (const [i, action] of actions.entries()) {
    if (ids.has(action.id)) return bad(`${path}[${i}].id`, 'is used by another action')
    ids.add(action.id)
  }
  if (actions.filter((action) => action.primary).length > 1) {
    return bad(path, 'has more than one primary action')
  }
  return actions
}

export function parseBadges(value: unknown, path: string): PluginViewBadge[] | undefined {
  if (value === undefined || value === null) return undefined
  return array(value, path, LIMITS.badges).map((item, i) => {
    const o = record(item, `${path}[${i}]`)
    return { text: requiredText(o, 'text', `${path}[${i}]`, LIMITS.badgeText), ...tone(o) }
  })
}

function parseScope(value: unknown, path: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  return array(value, path, LIMITS.scope).map((item, i) => {
    if (typeof item !== 'string') return bad(`${path}[${i}]`, 'must be text')
    return item.slice(0, LIMITS.scopePart)
  })
}

interface Common {
  scope?: string[]
  refreshSeconds?: number
  actions?: PluginViewAction[]
}

/** What every kind may carry: its scope, how often it is read again and the buttons at its foot. */
export function common(o: Raw, check: ViewCheck): Common {
  const out: Common = {}
  set(out, 'scope', parseScope(o.scope, 'scope'))
  const seconds = optionalNumber(o, 'refreshSeconds', '')
  if (seconds !== undefined && seconds > 0) {
    out.refreshSeconds = Math.min(LIMITS.refreshMost, Math.max(LIMITS.refreshLeast, seconds))
  }
  set(out, 'actions', parseActions(o.actions, 'actions', LIMITS.actions, check))
  return out
}

/** A row's id, which no other row of the same list or table has. */
export function rowId(o: Raw, path: string, ids: Set<string>): string {
  const { id } = o
  if (typeof id !== 'string' || id === '' || id.length > LIMITS.rowId) {
    return bad(`${path}.id`, `must be text of 1 to ${LIMITS.rowId} characters`)
  }
  if (ids.has(id)) return bad(`${path}.id`, 'is used by another row')
  ids.add(id)
  return id
}

export function parseEmpty(
  value: unknown,
  path: string,
): { title: string; description?: string } | undefined {
  if (value === undefined || value === null) return undefined
  const empty = record(value, path)
  const out: { title: string; description?: string } = {
    title: requiredText(empty, 'title', path, LIMITS.emptyTitle),
  }
  set(out, 'description', optionalText(empty, 'description', path, LIMITS.emptyDescription))
  return out
}

export function parseGroups(value: unknown, path: string): PluginListGroup[] | undefined {
  if (value === undefined || value === null) return undefined
  const ids = new Set<string>()
  const groups = array(value, path, LIMITS.groups).map((item, i): PluginListGroup => {
    const o = record(item, `${path}[${i}]`)
    const group: PluginListGroup = {
      id: rowId(o, `${path}[${i}]`, ids),
      title: requiredText(o, 'title', `${path}[${i}]`, LIMITS.groupTitle),
    }
    set(group, 'end', optionalText(o, 'end', `${path}[${i}]`, LIMITS.end))
    return group
  })
  return groups.length > 0 ? groups : undefined
}

/** A list's rows, the first `max` of them; one that names no group of the list stands in none. */
export function parseRows(
  value: unknown,
  at: string,
  max: number,
  groups: readonly PluginListGroup[] | undefined,
  check: ViewCheck,
): { rows: PluginViewRow[]; truncated: boolean } {
  if (!Array.isArray(value)) return bad(at, 'must be a list')
  const given = value.slice(0, max)
  const known = new Set(groups?.map((group) => group.id))
  const ids = new Set<string>()
  const rows = given.map((item, i): PluginViewRow => {
    const path = `${at}[${i}]`
    const o = record(item, path)
    const id = rowId(o, path, ids)
    const row: PluginViewRow = {
      id,
      title: requiredText(o, 'title', path, LIMITS.title),
      ...icon(o),
    }
    set(row, 'subtitle', optionalText(o, 'subtitle', path, LIMITS.subtitle))
    if (optionalFlag(o, 'mono', path)) row.mono = true
    set(row, 'badges', parseBadges(o.badges, `${path}.badges`))
    set(row, 'end', optionalText(o, 'end', path, LIMITS.end))
    if (typeof o.group === 'string' && known.has(o.group)) row.group = o.group
    set(row, 'progress', parseProgress(o.progress, `${path}.progress`))
    set(row, 'since', optionalTime(o, 'since', path))
    set(row, 'actions', parseActions(o.actions, `${path}.actions`, LIMITS.rowActions, check))
    return row
  })
  return { rows, truncated: value.length > given.length }
}

function parseList(o: Raw, check: ViewCheck): PluginListContent {
  const groups = parseGroups(o.groups, 'groups')
  const { rows, truncated } = parseRows(o.rows, 'rows', LIMITS.rows, groups, check)
  const content: PluginListContent = { kind: 'list', ...common(o, check), rows }
  if (groups) content.groups = groups
  if (truncated) content.truncated = true
  set(content, 'empty', parseEmpty(o.empty, 'empty'))
  return content
}

function parseDetail(o: Raw, check: ViewCheck): PluginDetailContent {
  const content: PluginDetailContent = { kind: 'detail', ...common(o, check), ...icon(o) }
  set(content, 'title', optionalText(o, 'title', '', LIMITS.title))
  set(content, 'subtitle', optionalText(o, 'subtitle', '', LIMITS.subtitle))
  set(content, 'badges', parseBadges(o.badges, 'badges'))
  set(content, 'body', optionalText(o, 'body', '', LIMITS.body))
  if (o.fields !== undefined && o.fields !== null) {
    content.fields = array(o.fields, 'fields', LIMITS.fields).map((item, i) => {
      const path = `fields[${i}]`
      const field = record(item, path)
      const out: { label: string; value: string; mono?: true } = {
        label: requiredText(field, 'label', path, LIMITS.fieldLabel),
        value: optionalText(field, 'value', path, LIMITS.fieldValue) ?? '',
      }
      if (optionalFlag(field, 'mono', path)) out.mono = true
      return out
    })
  }
  return content
}

function parseOptions(value: unknown, path: string): { value: string; label: string }[] {
  const options = array(value, path, LIMITS.options).map((item, n) => {
    const option = record(item, `${path}[${n}]`)
    return {
      value: requiredText(option, 'value', `${path}[${n}]`, LIMITS.optionValue),
      label: requiredText(option, 'label', `${path}[${n}]`, LIMITS.formLabel),
    }
  })
  if (options.length === 0) return bad(path, 'must have a choice')
  return options
}

/** The most characters a text of a form takes. */
function maxLength(o: Raw, path: string): number {
  const given = o.maxLength
  if (given === undefined || given === null) return LIMITS.textDefaultMax
  if (typeof given !== 'number' || !Number.isInteger(given) || given < 1) {
    return bad(`${path}.maxLength`, 'must be a whole number from 1')
  }
  return Math.min(given, LIMITS.textValue)
}

/** The fields only a page's forms have, since the apps that draw no page do not know them. */
function parsePageField(
  o: Raw,
  base: { key: string; label: string; description?: string },
  path: string,
): PluginFormField | null {
  if (o.type === 'number') {
    const field: PluginFormField = {
      ...base,
      type: 'number',
      value: optionalNumber(o, 'value', path) ?? null,
    }
    set(field, 'min', optionalNumber(o, 'min', path))
    set(field, 'max', optionalNumber(o, 'max', path))
    set(field, 'step', optionalNumber(o, 'step', path, Number.MIN_VALUE))
    set(field, 'unit', optionalText(o, 'unit', path, LIMITS.end))
    if (optionalFlag(o, 'required', path)) field.required = true
    return field
  }
  if (o.type === 'choices') {
    const options = parseOptions(o.options, `${path}.options`)
    const values = new Set(options.map((option) => option.value))
    if (values.size < options.length) return bad(`${path}.options`, 'has a value twice')
    const chosen = o.value === undefined || o.value === null ? [] : o.value
    const given = new Set(array(chosen, `${path}.value`, LIMITS.options))
    // In the order of the options, whatever order the script has them in.
    const value = [...values].filter((item) => given.has(item))
    if (value.length < given.size) {
      return bad(`${path}.value`, 'has something that is not one of the options')
    }
    return { ...base, type: 'choices', options, value }
  }
  if (o.type === 'secret') {
    const field: PluginFormField = { ...base, type: 'secret', maxLength: maxLength(o, path) }
    set(field, 'placeholder', optionalText(o, 'placeholder', path, LIMITS.placeholder))
    if (optionalFlag(o, 'required', path)) field.required = true
    return field
  }
  if (o.type === 'url') {
    const field: PluginFormField = {
      ...base,
      type: 'url',
      value: optionalText(o, 'value', path, LIMITS.textValue) ?? '',
    }
    set(field, 'placeholder', optionalText(o, 'placeholder', path, LIMITS.placeholder))
    if (optionalFlag(o, 'required', path)) field.required = true
    return field
  }
  return null
}

/** One field of a form; `inPage` takes the types only a page's forms have too. */
function parseField(
  value: unknown,
  path: string,
  keys: Set<string>,
  inPage: boolean,
): PluginFormField {
  const o = record(value, path)
  const { key, type } = o
  if (typeof key !== 'string' || !PLUGIN_FIELD_KEY.test(key))
    return bad(`${path}.key`, 'is not a name')
  if (keys.has(key)) return bad(`${path}.key`, 'is used by another field')
  keys.add(key)
  const base: { key: string; label: string; description?: string } = {
    key,
    label: requiredText(o, 'label', path, LIMITS.formLabel),
  }
  set(base, 'description', optionalText(o, 'description', path, LIMITS.formDescription))
  if (type === 'switch') {
    return { ...base, type, value: optionalFlag(o, 'value', path) ?? false }
  }
  if (type === 'choice') {
    const options = parseOptions(o.options, `${path}.options`)
    const given = o.value
    if (given !== undefined && given !== null) {
      if (typeof given !== 'string' || !options.some((option) => option.value === given)) {
        return bad(`${path}.value`, 'is not one of the options')
      }
    }
    return { ...base, type, options, value: (given as string | undefined) ?? options[0]!.value }
  }
  if (type === 'text') {
    const max = maxLength(o, path)
    const field: PluginFormField = {
      ...base,
      type,
      value: optionalText(o, 'value', path, max) ?? '',
      maxLength: max,
    }
    set(field, 'placeholder', optionalText(o, 'placeholder', path, LIMITS.placeholder))
    if (optionalFlag(o, 'required', path)) field.required = true
    const lines = optionalNumber(o, 'lines', path, 1)
    if (lines !== undefined && lines >= 2) {
      field.lines = Math.min(LIMITS.textLines, Math.floor(lines))
    }
    return field
  }
  const field = inPage ? parsePageField(o, base, path) : null
  if (field) return field
  return bad(
    `${path}.type`,
    inPage
      ? 'must be switch, choice, choices, text, number, url or secret'
      : 'must be switch, choice or text',
  )
}

/** What a form is made of: its fields and the button that sends them, with others beside it. */
export function parseFormParts(
  o: Raw,
  path: string,
  actions: PluginViewAction[] | undefined,
  check: ViewCheck,
  inPage: boolean,
): { fields: PluginFormField[]; submit: PluginViewAction } {
  const keys = new Set<string>()
  const fields = array(o.fields, at(path, 'fields'), LIMITS.formFields).map((item, i) =>
    parseField(item, `${at(path, 'fields')}[${i}]`, keys, inPage),
  )
  if (fields.length === 0) return bad(at(path, 'fields'), 'must have a field')
  const submit = parseAction(o.submit, at(path, 'submit'), check)
  if (submit.open) {
    return bad(at(path, 'submit'), 'cannot open a view, since it sends the values')
  }
  if (actions?.some((action) => action.id === submit.id)) {
    return bad(at(path, 'actions'), 'has the id of submit')
  }
  return { fields, submit }
}

function parseForm(o: Raw, check: ViewCheck): PluginFormContent {
  const others = common(o, check)
  return { kind: 'form', ...others, ...parseFormParts(o, '', others.actions, check, false) }
}

function parseActionsView(o: Raw, check: ViewCheck): PluginActionsContent {
  const others = common(o, check)
  if (!others.actions || others.actions.length === 0) return bad('actions', 'must have an action')
  const content: PluginActionsContent = { kind: 'actions', ...others, actions: others.actions }
  set(content, 'text', optionalText(o, 'text', '', LIMITS.text))
  return content
}

/**
 * Checks what a view's script answered against the kind the manifest declared for it. A page is
 * checked block by block, in `page-data.ts`.
 */
export function parseViewContent(
  kind: Exclude<PluginDrawnKind, 'page'>,
  value: unknown,
  check: ViewCheck,
): PluginDrawnContent {
  if (!isRecord(value)) return bad('The answer', 'must be an object')
  switch (kind) {
    case 'list':
      return parseList(value, check)
    case 'detail':
      return parseDetail(value, check)
    case 'form':
      return parseForm(value, check)
    case 'actions':
      return parseActionsView(value, check)
  }
}

/**
 * Checks what an action's script answered: nothing, or a notice to show, or a view to go to. A
 * script that returns `error` refuses the action, and says why in its own words.
 */
export function parseActionResult(value: unknown, check: ViewCheck): PluginViewActionResult {
  if (value === undefined || value === null) return { ok: true }
  const o = record(value, 'The answer')
  const error = optionalText(o, 'error', '', LIMITS.error)
  if (error !== undefined && error.trim() !== '') {
    return { ok: false, error: { code: 'failed', detail: error } }
  }
  const result: Extract<PluginViewActionResult, { ok: true }> = { ok: true }
  set(result, 'notice', optionalText(o, 'notice', '', LIMITS.notice))
  if (o.open !== undefined && o.open !== null) {
    const open = record(o.open, 'open')
    const view = open.view
    if (typeof view !== 'string' || !PLUGIN_VIEW_ID.test(view) || !check.views.has(view)) {
      return bad('open.view', 'is not a view of this plugin')
    }
    const params = parseParams(open.params, 'open.params')
    result.open = Object.keys(params).length > 0 ? { view, params } : { view }
  }
  return result
}

/** One value a window sends with an action; undefined for what no field gives. */
function formValue(value: unknown): PluginFormValue | undefined {
  if (typeof value === 'boolean' || value === null) return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') return value.length <= LIMITS.textValue ? value : undefined
  if (!Array.isArray(value) || value.length > LIMITS.options) return undefined
  const texts = value.filter(
    (item): item is string => typeof item === 'string' && item.length <= LIMITS.optionValue,
  )
  return texts.length === value.length ? texts : undefined
}

/** The values a window sends with an action, by the keys of the form's fields. */
export function parseFormValues(value: unknown, path: string): PluginFormValues {
  const o = record(value, path)
  const keys = Object.keys(o)
  if (keys.length > LIMITS.formFields)
    return bad(path, `has more than ${LIMITS.formFields} entries`)
  const out: PluginFormValues = {}
  for (const key of keys) {
    if (!PLUGIN_FIELD_KEY.test(key)) return bad(`${path}.${key.slice(0, 40)}`, 'is not a name')
    const item = formValue(o[key])
    if (item === undefined) {
      return bad(`${path}.${key}`, 'must be true, false, a number, short text or a list of it')
    }
    out[key] = item
  }
  return out
}
