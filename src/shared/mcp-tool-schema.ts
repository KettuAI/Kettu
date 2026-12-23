// An MCP tool's parameters as Kettu compares them: what the host holds a changed tool back by and
// what the review window says changed go by the same form.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** JSON with every object's keys in order, so key order never reads as a change. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

/**
 * The object with its keys in order and each value as `read` gives it, without those it gives
 * undefined for. A server may name a parameter `__proto__`: made from entries it stays a key,
 * where assigning it would set the object's prototype and hide what it says.
 */
function mapKeys(
  value: Record<string, unknown>,
  read: (child: unknown, key: string) => unknown,
): Record<string, unknown> {
  const entries = Object.keys(value)
    .sort()
    .map((key): [string, unknown] => [
      key,
      value[key] === undefined ? undefined : read(value[key], key),
    ])
  return Object.fromEntries(entries.filter(([, child]) => child !== undefined))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  return isRecord(value) ? mapKeys(value, sortKeys) : value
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

/** A keyword's value in the form it is compared by, or undefined to leave the keyword out. */
function normalizeKeyword(child: unknown, key: string): unknown {
  // The dialect a schema names, such as draft-07, changes nothing; any other value stays.
  if (key === '$schema' && typeof child === 'string' && STANDARD_JSON_SCHEMA_URI.test(child)) {
    return undefined
  }

  // An empty map, such as "properties": {}, is left out.
  if (EMPTY_OMISSIBLE_SCHEMA_MAPS.has(key) && isRecord(child)) {
    return nonEmpty(mapKeys(child, normalizeSchemaNode))
  }

  // An empty "required" is left out, and the order and repeats of another one do not count.
  if (key === 'required' && Array.isArray(child)) {
    if (child.length === 0) return undefined
    if (child.every((item): item is string => typeof item === 'string')) {
      return [...new Set(child)].sort()
    }
  }

  // In draft-07 `items` is one schema or a list of them.
  if (key === 'items') {
    return Array.isArray(child) ? child.map(normalizeSchemaNode) : normalizeSchemaNode(child)
  }

  // In draft-07 a dependency is a schema or a list of names, and an empty map means none.
  if (key === 'dependencies' && isRecord(child)) {
    return nonEmpty(
      mapKeys(child, (dep) => (isRecord(dep) ? normalizeSchemaNode(dep) : sortKeys(dep))),
    )
  }

  if (SINGLE_SUBSCHEMA_KEYS.has(key)) return normalizeSchemaNode(child)
  if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(child)) return child.map(normalizeSchemaNode)

  // Everything else, such as description, enum or default, stays as it is, keys in order.
  return sortKeys(child)
}

function nonEmpty(map: Record<string, unknown>): Record<string, unknown> | undefined {
  return Object.keys(map).length > 0 ? map : undefined
}

function normalizeSchemaNode(value: unknown): unknown {
  return isRecord(value) ? mapKeys(value, normalizeKeyword) : sortKeys(value)
}

/**
 * A tool's inputSchema without the differences that mean nothing, since a server may write the
 * same schema another way for each client that connects.
 */
export function normalizeInputSchema(schema: unknown): unknown {
  return normalizeSchemaNode(schema)
}
