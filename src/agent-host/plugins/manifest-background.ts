// When a manifest's script runs without anyone opening it, and the plugins it needs.

import {
  DEFAULT_SCHEDULE,
  everyMs,
  PLUGIN_SCHEDULE_NAME,
  type PluginBackgroundDecl,
  type PluginScheduleDecl,
} from '@shared/plugin-background'
import { parsePluginAddress, pluginAddress } from '@shared/plugin-names'
import { badField, isRecord } from './manifest-fields'

const MAX_LIST = 64

function schedules(value: unknown, field: string): PluginScheduleDecl[] {
  if (!Array.isArray(value) || value.length > MAX_LIST) throw badField(field)
  const names = new Set<string>()
  return value.map((raw: unknown, index): PluginScheduleDecl => {
    const at = `${field}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    for (const key of Object.keys(raw)) {
      if (key !== 'name' && key !== 'every') throw badField(`${at}.${key.slice(0, 100)}`)
    }
    const { name } = raw
    if (typeof name !== 'string' || !PLUGIN_SCHEDULE_NAME.test(name) || names.has(name)) {
      throw badField(`${at}.name`)
    }
    names.add(name)
    const every = everyMs(raw.every)
    if (every === null) throw badField(`${at}.every`)
    return { name, every }
  })
}

/**
 * `background`: `{ start, every, schedules }`, or only the list of schedules. Null when it asks
 * for nothing.
 */
export function parseBackground(value: unknown, field: string): PluginBackgroundDecl | null {
  if (value === undefined) return null
  if (Array.isArray(value)) {
    const listed = schedules(value, field)
    return listed.length > 0 ? { start: false, schedules: listed } : null
  }
  if (!isRecord(value)) throw badField(field)
  for (const key of Object.keys(value)) {
    if (key !== 'start' && key !== 'every' && key !== 'schedules') {
      throw badField(`${field}.${key.slice(0, 100)}`)
    }
  }
  if (value.start !== undefined && typeof value.start !== 'boolean') {
    throw badField(`${field}.start`)
  }
  const listed =
    value.schedules === undefined ? [] : schedules(value.schedules, `${field}.schedules`)
  if (value.every !== undefined) {
    const every = everyMs(value.every)
    if (every === null || listed.some((item) => item.name === DEFAULT_SCHEDULE)) {
      throw badField(`${field}.every`)
    }
    listed.unshift({ name: DEFAULT_SCHEDULE, every })
  }
  const start = value.start === true
  return start || listed.length > 0 ? { start, schedules: listed } : null
}

/** `requires`: the names of the plugins this one needs, as Kettu writes them. */
export function parseRequires(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_LIST) throw badField(field)
  const names = value.map((item: unknown, index) => {
    const parts = parsePluginAddress(item)
    if (!parts) throw badField(`${field}[${index}]`)
    return pluginAddress(parts)
  })
  return [...new Set(names)]
}
