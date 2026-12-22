// Checks the parameters of the memory calls.

import { longer } from '@shared/artifacts'
import {
  isMemoryEntryId,
  isMemoryScope,
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryBackendId,
  type MemoryDraft,
  type MemoryLayer,
  type MemoryLayerOverrides,
  type MemoryProvidersPatch,
  type MemoryProvidersUpdate,
  type MemoryScope,
} from '@shared/memory'
import { isValidMemoryBackendId, MEMORY_LAYERS, PLUGIN_MEMORY_LIMITS } from '@shared/plugin-memory'
import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import { type Fields, absolutePath, fields } from './fields'

/** Bytes a renderer hands over, not empty and not too large. */
/** Bytes up to `max`; empty only when `empty`, as an uploaded file may be. */
export function memoryDecision(o: Fields): 'remember' | 'skip' {
  if (o.decision !== 'remember' && o.decision !== 'skip') {
    throw invalidParams('decision must be remember or skip')
  }
  return o.decision
}

export function memoryScope(value: unknown, platform: Platform): MemoryScope {
  if (!isMemoryScope(value)) {
    throw invalidParams(
      'scope must be { layer: global }, { layer: project, project }, or { layer: bot, botId }',
    )
  }
  if (value.layer === 'global') return { layer: 'global' }
  if (value.layer === 'bot') return { layer: 'bot', botId: value.botId }
  return { layer: 'project', project: absolutePath(value, 'project', platform) }
}

export function memoryId(o: Fields, key = 'id'): string {
  const value = o[key]
  if (!isMemoryEntryId(value)) {
    throw invalidParams(`${key} is not a memory id`)
  }
  return value
}

export function memoryBackendId(o: Fields, key = 'backendId'): MemoryBackendId {
  const value = o[key]
  if (!isValidMemoryBackendId(value)) {
    throw invalidParams(`${key} must be "builtin" or a valid plugin memory backend id`)
  }
  return value
}

export function memoryListParams(
  params: unknown,
  platform: Platform,
): { scope: MemoryScope; query?: string; offset?: number; limit?: number } {
  const o = fields(params)
  const out: { scope: MemoryScope; query?: string; offset?: number; limit?: number } = {
    scope: memoryScope(o.scope, platform),
  }
  if (o.query !== undefined) {
    if (typeof o.query !== 'string' || longer(o.query, PLUGIN_MEMORY_LIMITS.maxQueryChars)) {
      throw invalidParams(`query must be at most ${PLUGIN_MEMORY_LIMITS.maxQueryChars} characters`)
    }
    out.query = o.query
  }
  if (o.offset !== undefined) {
    if (typeof o.offset !== 'number' || !Number.isSafeInteger(o.offset) || o.offset < 0) {
      throw invalidParams('offset must be a non-negative integer')
    }
    out.offset = o.offset
  }
  if (o.limit !== undefined) {
    if (
      typeof o.limit !== 'number' ||
      !Number.isSafeInteger(o.limit) ||
      o.limit < 1 ||
      o.limit > PLUGIN_MEMORY_LIMITS.maxListLimit
    ) {
      throw invalidParams(
        `limit must be an integer between 1 and ${PLUGIN_MEMORY_LIMITS.maxListLimit}`,
      )
    }
    out.limit = o.limit
  }
  return out
}

function memoryLayerOverrides(
  raw: unknown,
  prefix: string,
  treatUndefinedAsNull: boolean,
): MemoryLayerOverrides {
  const rawOverrides = fields(raw)
  const layerOverrides: MemoryLayerOverrides = {}
  for (const [key, value] of Object.entries(rawOverrides)) {
    if (!(MEMORY_LAYERS as readonly string[]).includes(key)) {
      throw invalidParams(`Unknown memory layer ${key}`)
    }
    const layer = key as MemoryLayer
    if (value === undefined) {
      if (treatUndefinedAsNull) layerOverrides[layer] = null
      continue
    }
    if (value === null) {
      layerOverrides[layer] = null
      continue
    }
    if (!isValidMemoryBackendId(value)) {
      throw invalidParams(`${prefix}.${layer} must be a valid backend id or null`)
    }
    layerOverrides[layer] = value
  }
  return layerOverrides
}

function memoryProvidersPatch(raw: unknown): MemoryProvidersPatch {
  const o = fields(raw)
  const patch: MemoryProvidersPatch = {}
  let hasChange = false
  if (o.defaultBackend !== undefined) {
    patch.defaultBackend = memoryBackendId(o, 'defaultBackend')
    hasChange = true
  }
  if (o.layerOverrides !== undefined) {
    const layerOverrides = memoryLayerOverrides(o.layerOverrides, 'patch.layerOverrides', false)
    if (Object.keys(layerOverrides).length > 0) {
      patch.layerOverrides = layerOverrides
      hasChange = true
    }
  }
  if (!hasChange) {
    throw invalidParams('patch must specify defaultBackend or at least one layer override')
  }
  return patch
}

export function memoryProviders(params: unknown): MemoryProvidersUpdate {
  const o = fields(params)
  const patch = o.patch !== undefined ? memoryProvidersPatch(o.patch) : undefined
  if (patch !== undefined && o.defaultBackend === undefined && o.layerOverrides === undefined) {
    return { patch }
  }
  const defaultBackend = memoryBackendId(o, 'defaultBackend')
  if (o.layerOverrides === undefined) {
    return patch !== undefined ? { defaultBackend, patch } : { defaultBackend }
  }
  const layerOverrides = memoryLayerOverrides(o.layerOverrides, 'layerOverrides', true)
  return patch !== undefined
    ? { defaultBackend, layerOverrides, patch }
    : { defaultBackend, layerOverrides }
}

function memoryText(o: Fields, key: string, max: number, blank: boolean): string {
  const value = o[key]
  if (typeof value !== 'string' || longer(value, max) || (!blank && value.trim() === '')) {
    throw invalidParams(`${key} must be ${blank ? 0 : 1} to ${max} characters`)
  }
  return value
}

export function memoryDraft(value: unknown): MemoryDraft {
  const o = fields(value)
  return {
    title: memoryText(o, 'title', MEMORY_TITLE_CHARS, false),
    description: memoryText(o, 'description', MEMORY_DESCRIPTION_CHARS, true),
    body: memoryText(o, 'body', MEMORY_BODY_CHARS, true),
  }
}
