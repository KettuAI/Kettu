// Immutable projection from canonical JSON Schema tool inputSchemas to Gemini / Vertex AI
// FunctionDeclaration schemas (OpenAPI 3.0 subset: single scalar string type, nullable: true,
// no anyOf/oneOf/allOf/not combinators, string-only non-empty enums, and arrays with items).

import type { Tool } from '@modelcontextprotocol/sdk/types.js'

type ScalarType = 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'
type SchemaRecord = Record<string, unknown>

const SCALAR_TYPES: ReadonlySet<string> = new Set<ScalarType>([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
])

const COMBINATOR_KEYS: ReadonlySet<string> = new Set(['anyOf', 'oneOf', 'allOf', 'not'])

const GEMINI_SCHEMA_CLIENT_RE =
  /(?:^|[^a-z0-9])(?:antigravity|agy|gemini)(?:$|[^a-z0-9])|gemini-cli/i

function isRecord(value: unknown): value is SchemaRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalarType(value: unknown): value is ScalarType {
  return typeof value === 'string' && SCALAR_TYPES.has(value)
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (isRecord(value)) {
    const out: SchemaRecord = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = cloneValue(item)
    }
    return out
  }
  return value
}

function isNullOnlySchema(node: SchemaRecord): boolean {
  if (node.type === 'null') return true
  if (Array.isArray(node.type) && node.type.length > 0 && node.type.every((t) => t === 'null')) {
    return true
  }
  if (
    node.type === undefined &&
    Array.isArray(node.enum) &&
    node.enum.length > 0 &&
    node.enum.every((v) => v === null)
  ) {
    return true
  }
  return false
}

function includesNull(node: SchemaRecord): boolean {
  if (isNullOnlySchema(node)) return true
  if (node.nullable === true) return true
  if (Array.isArray(node.type) && node.type.includes('null')) return true
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const list = node[key]
    if (Array.isArray(list) && list.some((entry) => isRecord(entry) && includesNull(entry))) {
      return true
    }
  }
  return false
}

function extractCombinatorBranches(raw: SchemaRecord): SchemaRecord[] | null {
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const value = raw[key]
    if (Array.isArray(value)) {
      const records = value.filter(isRecord)
      if (records.length > 0) return records
    }
  }
  return null
}

function mergeObjectBranches(branches: readonly SchemaRecord[]): SchemaRecord {
  const properties: Record<string, SchemaRecord> = {}
  let commonRequired: string[] | null = null
  let allClosed = true
  for (const branch of branches) {
    if (branch.additionalProperties !== false) allClosed = false
    const branchReq = Array.isArray(branch.required)
      ? branch.required.filter((key): key is string => typeof key === 'string')
      : []
    commonRequired =
      commonRequired === null
        ? [...branchReq]
        : commonRequired.filter((key) => branchReq.includes(key))
    if (!isRecord(branch.properties)) continue
    for (const [key, prop] of Object.entries(branch.properties)) {
      if (!isRecord(prop)) continue
      const existing = properties[key]
      if (!existing) {
        properties[key] = cloneValue(prop) as SchemaRecord
        continue
      }
      if (
        existing.type === 'string' &&
        prop.type === 'string' &&
        Array.isArray(existing.enum) &&
        Array.isArray(prop.enum)
      ) {
        const merged = [...new Set([...existing.enum, ...prop.enum])]
        existing.enum = merged
      }
      if (prop.nullable === true) existing.nullable = true
    }
  }
  const out: SchemaRecord = { type: 'object', properties }
  if (commonRequired && commonRequired.length > 0) out.required = commonRequired
  if (allClosed) out.additionalProperties = false
  return out
}

function pickBranch(
  branches: readonly SchemaRecord[],
  parent: SchemaRecord | null,
  parentNullable: boolean,
): SchemaRecord {
  let hasNull = parentNullable
  const nonNull: SchemaRecord[] = []
  for (const branch of branches) {
    if (includesNull(branch)) hasNull = true
    if (!isNullOnlySchema(branch)) nonNull.push(branch)
  }

  if (nonNull.length === 0) {
    const out: SchemaRecord = { type: 'string', nullable: true }
    if (parent && typeof parent.description === 'string') out.description = parent.description
    if (parent && parent.default !== undefined) out.default = cloneValue(parent.default)
    return out
  }

  if (nonNull.length === 1) {
    const projected = projectNode(nonNull[0]!)
    if (projected.description === undefined && parent && typeof parent.description === 'string') {
      projected.description = parent.description
    }
    if (projected.default === undefined && parent && parent.default !== undefined) {
      projected.default = cloneValue(parent.default)
    }
    if (hasNull) projected.nullable = true
    return projected
  }

  const projectedBranches = nonNull.map((branch) => projectNode(branch))
  if (projectedBranches.some((branch) => branch.nullable === true)) hasNull = true

  const types = new Set(projectedBranches.map((branch) => branch.type as ScalarType))
  let chosen: SchemaRecord
  if (
    types.size === 1 &&
    types.has('object') &&
    projectedBranches.every((branch) => isRecord(branch.properties))
  ) {
    chosen = mergeObjectBranches(projectedBranches)
  } else if (types.size === 2 && types.has('string') && types.has('array')) {
    chosen = projectedBranches.find((branch) => branch.type === 'array')!
  } else if (projectedBranches[0]!.type === 'object') {
    chosen = projectedBranches[0]!
  } else {
    chosen = projectedBranches.find((branch) => branch.type === 'string') ?? projectedBranches[0]!
  }

  const out: SchemaRecord = { ...chosen }
  if (parent && typeof parent.description === 'string') {
    out.description = parent.description
  }
  if (out.default === undefined && parent && parent.default !== undefined) {
    out.default = cloneValue(parent.default)
  }
  if (hasNull) out.nullable = true
  return out
}

function projectNode(raw: SchemaRecord): SchemaRecord {
  let resolvedType: ScalarType | undefined
  let nullable = raw.nullable === true

  if (isScalarType(raw.type)) {
    resolvedType = raw.type
  } else if (raw.type === 'null') {
    nullable = true
  } else if (Array.isArray(raw.type)) {
    const nonNull: ScalarType[] = []
    for (const item of raw.type) {
      if (item === 'null') {
        nullable = true
      } else if (isScalarType(item)) {
        nonNull.push(item)
      }
    }
    if (nonNull.length > 0) {
      resolvedType =
        nonNull.includes('integer') && nonNull.includes('number') ? 'number' : nonNull[0]!
    }
  }

  if (resolvedType === undefined) {
    const branches = extractCombinatorBranches(raw)
    if (branches !== null) {
      return pickBranch(branches, raw, nullable)
    }
  }

  if (resolvedType === undefined) {
    if (isRecord(raw.properties)) resolvedType = 'object'
    else if (raw.items !== undefined) resolvedType = 'array'
    else resolvedType = 'string'
  }

  const out: SchemaRecord = { type: resolvedType }
  if (nullable) out.nullable = true

  for (const [key, value] of Object.entries(raw)) {
    if (
      key === 'type' ||
      key === 'nullable' ||
      key === 'enum' ||
      key === 'properties' ||
      key === 'items' ||
      key === 'additionalProperties' ||
      COMBINATOR_KEYS.has(key)
    ) {
      continue
    }
    if (value !== undefined) {
      out[key] = cloneValue(value)
    }
  }

  if (resolvedType === 'string' && Array.isArray(raw.enum)) {
    const validEnum = raw.enum.filter(
      (entry): entry is string => typeof entry === 'string' && entry.length > 0,
    )
    if (validEnum.length > 0) {
      out.enum = validEnum
    }
  }

  if (resolvedType === 'array') {
    if (Array.isArray(raw.items)) {
      const tupleItems = raw.items.filter(isRecord)
      out.items = tupleItems.length > 0 ? pickBranch(tupleItems, null, false) : { type: 'string' }
    } else if (isRecord(raw.items)) {
      out.items = projectNode(raw.items)
    } else {
      out.items = { type: 'string' }
    }
  }

  if (resolvedType === 'object') {
    if (isRecord(raw.properties)) {
      const props: Record<string, SchemaRecord> = {}
      for (const [propKey, propVal] of Object.entries(raw.properties)) {
        props[propKey] = projectNode(isRecord(propVal) ? propVal : {})
      }
      out.properties = props
    }
    if (typeof raw.additionalProperties === 'boolean') {
      out.additionalProperties = raw.additionalProperties
    } else if (isRecord(raw.additionalProperties)) {
      out.additionalProperties = projectNode(raw.additionalProperties)
    }
  }

  return out
}

/**
 * Returns whether an external MCP client name identifies a Gemini-backed client (such as
 * Antigravity CLI or Gemini CLI) that requires Gemini FunctionDeclaration inputSchemas.
 */
export function isGeminiSchemaClient(clientName: string | undefined): boolean {
  return typeof clientName === 'string' && GEMINI_SCHEMA_CLIENT_RE.test(clientName)
}

/**
 * Projects a canonical JSON Schema tool inputSchema into a Gemini FunctionDeclaration-compatible
 * schema without mutating the input.
 */
export function toGeminiCompatibleInputSchema(schema: Tool['inputSchema']): Tool['inputSchema'] {
  const projected = projectNode(schema as SchemaRecord)
  if (projected.type !== 'object') {
    projected.type = 'object'
  }
  return projected as Tool['inputSchema']
}

/**
 * Returns a shallow copy of `tool` whose `inputSchema` is projected for Gemini FunctionDeclaration
 * compatibility, leaving the source tool, `_meta`, `annotations`, and `outputSchema` untouched.
 */
export function toGeminiCompatibleTool(tool: Tool): Tool {
  return {
    ...tool,
    inputSchema: toGeminiCompatibleInputSchema(tool.inputSchema),
  }
}
