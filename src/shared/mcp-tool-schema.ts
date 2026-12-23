// An MCP tool's parameters as Kettu compares them: what the host holds a changed tool back by and
// what the review window says changed go by the same form.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** JSON with every object's keys in order, so key order never reads as a change. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = sortKeys(value[key])
  }
  return out
}

// Only the JSON Schema specification's own addresses, so no other text can hide in $schema.
const STANDARD_JSON_SCHEMA_URI =
  /^https?:\/\/json-schema\.org\/(?:draft(?:-\d+|\/\d{4}-\d{2}|\/next)\/)?(?:hyper-)?schema#?$/

// Keywords that hold a map of names to schemas. An empty map means the same as none; every name of
// another one is kept, and only its schemas are normalized.
const EMPTY_OMISSIBLE_SCHEMA_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
])

// Keywords that hold one schema, or a boolean.
const SINGLE_SUBSCHEMA_KEYS = new Set([
  'additionalProperties',
  'additionalItems',
  'unevaluatedProperties',
  'unevaluatedItems',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'contentSchema',
])

// Keywords that hold a list of schemas.
const SUBSCHEMA_ARRAY_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])

function normalizeSchemaMap(map: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(map).sort()) {
    const child = map[key]
    if (child !== undefined) out[key] = normalizeSchemaNode(child)
  }
  return out
}

function normalizeSchemaNode(value: unknown): unknown {
  if (!isRecord(value)) return sortKeys(value)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const child = value[key]
    if (child === undefined) continue

    // The dialect a schema names, such as draft-07, changes nothing; any other value stays.
    if (key === '$schema' && typeof child === 'string' && STANDARD_JSON_SCHEMA_URI.test(child)) {
      continue
    }

    // An empty map, such as "properties": {}, is left out.
    if (EMPTY_OMISSIBLE_SCHEMA_MAPS.has(key) && isRecord(child)) {
      const normalized = normalizeSchemaMap(child)
      if (Object.keys(normalized).length === 0) continue
      out[key] = normalized
      continue
    }

    // An empty "required" is left out, and the order and repeats of another one do not count.
    if (key === 'required' && Array.isArray(child)) {
      if (child.length === 0) continue
      if (child.every((item): item is string => typeof item === 'string')) {
        out[key] = [...new Set(child)].sort()
        continue
      }
    }

    // In draft-07 `items` is one schema or a list of them.
    if (key === 'items') {
      out[key] = Array.isArray(child) ? child.map(normalizeSchemaNode) : normalizeSchemaNode(child)
      continue
    }

    // In draft-07 a dependency is a schema or a list of names, and an empty map means none.
    if (key === 'dependencies' && isRecord(child)) {
      const normalized: Record<string, unknown> = {}
      for (const depKey of Object.keys(child).sort()) {
        const dep = child[depKey]
        if (dep === undefined) continue
        normalized[depKey] = isRecord(dep) ? normalizeSchemaNode(dep) : sortKeys(dep)
      }
      if (Object.keys(normalized).length === 0) continue
      out[key] = normalized
      continue
    }

    if (SINGLE_SUBSCHEMA_KEYS.has(key)) {
      out[key] = normalizeSchemaNode(child)
      continue
    }

    if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(child)) {
      out[key] = child.map(normalizeSchemaNode)
      continue
    }

    // Everything else, such as description, enum or default, stays as it is, keys in order.
    out[key] = sortKeys(child)
  }
  return out
}

/**
 * A tool's inputSchema without the differences that mean nothing, since a server may write the
 * same schema another way for each client that connects.
 */
export function normalizeInputSchema(schema: unknown): unknown {
  return normalizeSchemaNode(schema)
}
