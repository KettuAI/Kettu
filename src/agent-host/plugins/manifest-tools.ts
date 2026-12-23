// The functions a manifest declares: the tools its script gives agents, and what it offers other
// plugins. Both say what they take in the same small part of JSON Schema.

import { PLUGIN_FUNCTION_NAME, type PluginProvide } from '@shared/plugin-names'
import {
  PLUGIN_SETTING_KEY,
  PLUGIN_TOOL_LIMITS,
  PLUGIN_TOOL_NAME,
  type PluginTool,
  type PluginToolArgument,
  type PluginToolSchema,
} from '@shared/plugins'
import { badField, isRecord, MAX_TEXT } from './manifest-fields'

const TOOL_ARGUMENT_TYPES = ['string', 'number', 'integer', 'boolean'] as const

function toolArgument(raw: unknown, at: string): PluginToolArgument {
  if (!isRecord(raw)) throw badField(at)
  const type = (TOOL_ARGUMENT_TYPES as readonly unknown[]).includes(raw.type)
    ? (raw.type as PluginToolArgument['type'])
    : null
  if (type === null) throw badField(`${at}.type`)
  for (const key of Object.keys(raw)) {
    if (!['type', 'description', 'enum', 'minimum', 'maximum'].includes(key)) {
      throw badField(`${at}.${key.slice(0, 100)}`)
    }
  }
  const argument: PluginToolArgument = { type }
  const { description } = raw
  if (description !== undefined) {
    if (typeof description !== 'string' || description.length > MAX_TEXT) {
      throw badField(`${at}.description`)
    }
    argument.description = description
  }
  if (raw.enum !== undefined) {
    const values = raw.enum
    if (
      type !== 'string' ||
      !Array.isArray(values) ||
      values.length === 0 ||
      values.length > PLUGIN_TOOL_LIMITS.enumValues ||
      !values.every(
        (value) => typeof value === 'string' && value.length <= PLUGIN_TOOL_LIMITS.enumChars,
      )
    ) {
      throw badField(`${at}.enum`)
    }
    argument.enum = values as string[]
  }
  for (const bound of ['minimum', 'maximum'] as const) {
    const value = raw[bound]
    if (value === undefined) continue
    if (
      type === 'string' ||
      type === 'boolean' ||
      typeof value !== 'number' ||
      !Number.isFinite(value)
    ) {
      throw badField(`${at}.${bound}`)
    }
    argument[bound] = value
  }
  return argument
}

function functionDescription(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_TEXT) {
    throw badField(at)
  }
  return value
}

/** What a function takes: an object with only the arguments named, each of a plain type. */
function toolSchema(inputSchema: unknown, at: string): PluginToolSchema {
  const properties: Record<string, PluginToolArgument> = {}
  let required: string[] = []
  if (inputSchema !== undefined) {
    if (!isRecord(inputSchema) || inputSchema.type !== 'object') {
      throw badField(at)
    }
    for (const key of Object.keys(inputSchema)) {
      if (!['type', 'properties', 'required', 'additionalProperties'].includes(key)) {
        throw badField(`${at}.${key.slice(0, 100)}`)
      }
    }
    if (
      inputSchema.additionalProperties !== undefined &&
      inputSchema.additionalProperties !== false
    ) {
      throw badField(`${at}.additionalProperties`)
    }
    const declared = inputSchema.properties ?? {}
    if (!isRecord(declared)) {
      throw badField(`${at}.properties`)
    }
    for (const [key, argument] of Object.entries(declared)) {
      if (!PLUGIN_SETTING_KEY.test(key)) throw badField(`${at}.properties.${key.slice(0, 100)}`)
      properties[key] = toolArgument(argument, `${at}.properties.${key}`)
    }
    if (inputSchema.required !== undefined) {
      const list = inputSchema.required
      if (
        !Array.isArray(list) ||
        !list.every((key) => typeof key === 'string' && Object.hasOwn(properties, key))
      ) {
        throw badField(`${at}.required`)
      }
      required = [...new Set(list as string[])]
    }
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}

/** The tools a plugin gives agents: a name, a description and the arguments each takes. */
export function parseTools(value: unknown, field: string): PluginTool[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw badField(field)
  const names = new Set<string>()
  return value.map((raw: unknown, index): PluginTool => {
    const at = `${field}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { name, inputSchema } = raw
    if (typeof name !== 'string' || !PLUGIN_TOOL_NAME.test(name) || names.has(name)) {
      throw badField(`${at}.name`)
    }
    names.add(name)
    return {
      name,
      description: functionDescription(raw.description, `${at}.description`),
      inputSchema: toolSchema(inputSchema, `${at}.inputSchema`),
    }
  })
}

/** The functions a manifest offers other plugins. */
export function parseProvides(value: unknown, field: string): PluginProvide[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw badField(field)
  const names = new Set<string>()
  return value.map((raw: unknown, index): PluginProvide => {
    const at = `${field}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { name, inputSchema } = raw
    if (typeof name !== 'string' || !PLUGIN_FUNCTION_NAME.test(name) || names.has(name)) {
      throw badField(`${at}.name`)
    }
    names.add(name)
    return {
      name,
      description: functionDescription(raw.description, `${at}.description`),
      ...(inputSchema === undefined
        ? {}
        : { inputSchema: toolSchema(inputSchema, `${at}.inputSchema`) }),
    }
  })
}
