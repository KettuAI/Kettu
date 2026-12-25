// Single source of truth for Bot grant variants: drives both the MCP tool JSON Schema
// (`BOT_GRANT_INPUT_SCHEMA`) and server-side validation (`isBotGrant`, `parseBotGrantInput`).

import type { BotGrant, BotMcpToolGrant } from './bots'

/** How far a Bot may go in a granted project, folder or computer, lowest first. */
export const BOT_GRANT_LEVELS = ['read', 'write', 'commands', 'full'] as const
export type BotGrantLevel = (typeof BOT_GRANT_LEVELS)[number]

/** How far a Bot may go on a granted Kettu-managed SSH server. */
export const BOT_SSH_GRANT_LEVELS = ['read', 'exec'] as const
export type BotSshGrantLevel = (typeof BOT_SSH_GRANT_LEVELS)[number]

/** SSH grant levels accepted by tool inputs; granted SSH servers always provide full command access. */
export const BOT_SSH_INPUT_GRANT_LEVELS = ['exec'] as const

export type BotInputGrantKind = 'project' | 'folder' | 'computer' | 'ssh'

type GrantFieldName = 'kind' | 'hostId' | 'hostName' | 'path' | 'name' | 'serverId' | 'level'

export interface BotGrantVariantSpec {
  readonly kind: BotInputGrantKind
  readonly description: string
  readonly required: readonly GrantFieldName[]
  readonly optional: readonly GrantFieldName[]
  readonly levels: readonly string[]
}

const HOST_ID_FIELD_SCHEMA = {
  type: ['string', 'null'] as const,
  description: 'Computer host id from list_targets, or null for this computer.',
}

const HOST_NAME_FIELD_SCHEMA = {
  type: 'string' as const,
  description: 'Optional display name of the computer.',
}

const PATH_FIELD_SCHEMA = {
  type: 'string' as const,
  description: 'Project or folder path on that computer.',
}

const NAME_FIELD_SCHEMA = {
  type: 'string' as const,
  description: 'Optional display name.',
}

const SERVER_ID_FIELD_SCHEMA = {
  type: 'string' as const,
  description: 'Kettu-managed SSH server id.',
}

const OPTIONAL_DISPLAY_FIELDS: ReadonlySet<string> = new Set(['hostName', 'name'])

/** Canonical variant specifications shared by MCP tool schemas and server validation. */
export const BOT_GRANT_VARIANT_SPECS: readonly BotGrantVariantSpec[] = [
  {
    kind: 'project',
    description: 'Access to one registered project on a computer.',
    required: ['kind', 'hostId', 'path', 'level'],
    optional: ['hostName', 'name'],
    levels: BOT_GRANT_LEVELS,
  },
  {
    kind: 'folder',
    description: 'Access to one non-project folder on a computer.',
    required: ['kind', 'hostId', 'path', 'level'],
    optional: ['hostName', 'name'],
    levels: BOT_GRANT_LEVELS,
  },
  {
    kind: 'computer',
    description: 'Access to every project on a computer, including ones added later.',
    required: ['kind', 'hostId', 'level'],
    optional: ['hostName'],
    levels: BOT_GRANT_LEVELS,
  },
  {
    kind: 'ssh',
    description:
      'Full access to one Kettu-managed SSH server (runs commands; read-only SSH grants are not supported).',
    required: ['kind', 'serverId', 'level'],
    optional: ['name'],
    levels: BOT_SSH_INPUT_GRANT_LEVELS,
  },
] as const

const VARIANT_SPEC_BY_KIND: Readonly<Record<BotInputGrantKind, BotGrantVariantSpec>> = {
  project: BOT_GRANT_VARIANT_SPECS[0]!,
  folder: BOT_GRANT_VARIANT_SPECS[1]!,
  computer: BOT_GRANT_VARIANT_SPECS[2]!,
  ssh: BOT_GRANT_VARIANT_SPECS[3]!,
}

const ALL_INPUT_GRANT_KEYS: ReadonlySet<string> = new Set(
  BOT_GRANT_VARIANT_SPECS.flatMap((spec) => [...spec.required, ...spec.optional]),
)

/** Allowed object keys per BotGrant kind, derived from `BOT_GRANT_VARIANT_SPECS`. */
export const BOT_GRANT_KEYS: Record<BotGrant['kind'], ReadonlySet<string>> = {
  project: new Set([
    ...VARIANT_SPEC_BY_KIND.project.required,
    ...VARIANT_SPEC_BY_KIND.project.optional,
  ]),
  folder: new Set([
    ...VARIANT_SPEC_BY_KIND.folder.required,
    ...VARIANT_SPEC_BY_KIND.folder.optional,
  ]),
  computer: new Set([
    ...VARIANT_SPEC_BY_KIND.computer.required,
    ...VARIANT_SPEC_BY_KIND.computer.optional,
  ]),
  ssh: new Set([...VARIANT_SPEC_BY_KIND.ssh.required, ...VARIANT_SPEC_BY_KIND.ssh.optional]),
  mcp_tool: new Set(['kind', 'server', 'tool', 'grantedAt']),
}

function fieldSchemaFor(spec: BotGrantVariantSpec, field: GrantFieldName): Record<string, unknown> {
  switch (field) {
    case 'kind':
      return { type: 'string', enum: [spec.kind], description: spec.description }
    case 'hostId':
      return { ...HOST_ID_FIELD_SCHEMA }
    case 'hostName':
      return { ...HOST_NAME_FIELD_SCHEMA }
    case 'path':
      return { ...PATH_FIELD_SCHEMA }
    case 'name':
      return { ...NAME_FIELD_SCHEMA }
    case 'serverId':
      return { ...SERVER_ID_FIELD_SCHEMA }
    case 'level':
      return {
        type: 'string',
        enum: [...spec.levels],
        description:
          spec.kind === 'ssh'
            ? 'exec (full access on the granted SSH server; read-only SSH grants are not supported).'
            : 'read, write (read-write files), commands (read-write + commands) or full (full access).',
      }
  }
}

function buildVariantSchema(spec: BotGrantVariantSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (const field of [...spec.required, ...spec.optional]) {
    properties[field] = fieldSchemaFor(spec, field)
  }
  return {
    type: 'object',
    description: spec.description,
    properties,
    required: [...spec.required],
    additionalProperties: false,
  }
}

/**
 * Discriminated JSON Schema for each entry in `create_bot` / `update_bot` `grants`.
 * Built directly from `BOT_GRANT_VARIANT_SPECS` so `project`, `folder`, and `computer` grants
 * never declare or require SSH-only `serverId`, and schema stays in lockstep with validation.
 */
export const BOT_GRANT_INPUT_SCHEMA = {
  anyOf: BOT_GRANT_VARIANT_SPECS.map(buildVariantSchema),
}

export function isBotGrantLevel(value: unknown): value is BotGrantLevel {
  return (BOT_GRANT_LEVELS as readonly unknown[]).includes(value)
}

export function isBotSshGrantLevel(value: unknown): value is BotSshGrantLevel {
  return (BOT_SSH_GRANT_LEVELS as readonly unknown[]).includes(value)
}

/** Whether a raw tool grant input attempts to request an unsupported read-only SSH grant. */
export function isSshReadGrantInput(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  return raw.kind === 'ssh' && raw.level === 'read'
}

/** Valid concrete MCP server or tool identifier: non-empty, no whitespace, wildcards, or control characters. */
const BOT_MCP_IDENTIFIER_RE = /^[^\s*?,;]+$/

function isValidBotMcpIdentifier(value: string): boolean {
  if (!BOT_MCP_IDENTIFIER_RE.test(value)) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

function isEmptyPlaceholder(value: unknown): boolean {
  return value === undefined || value === null || value === ''
}

/** Whether a value is a well-formed grant with no unknown keys. */
export function isBotGrant(value: unknown): value is BotGrant {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  if (
    o.kind !== 'project' &&
    o.kind !== 'folder' &&
    o.kind !== 'computer' &&
    o.kind !== 'ssh' &&
    o.kind !== 'mcp_tool'
  ) {
    return false
  }
  if (!Object.keys(o).every((key) => BOT_GRANT_KEYS[o.kind as BotGrant['kind']].has(key))) {
    return false
  }
  const optionalText = (v: unknown) => v === undefined || (typeof v === 'string' && v.length <= 200)
  if (o.kind === 'mcp_tool') {
    if (typeof o.server !== 'string' || typeof o.tool !== 'string') return false
    const server = o.server.trim()
    const tool = o.tool.trim()
    return (
      server.length > 0 &&
      server.length <= 128 &&
      isValidBotMcpIdentifier(server) &&
      tool.length > 0 &&
      tool.length <= 256 &&
      isValidBotMcpIdentifier(tool) &&
      (o.grantedAt === undefined ||
        (typeof o.grantedAt === 'number' && Number.isFinite(o.grantedAt) && o.grantedAt >= 0))
    )
  }
  if (o.kind === 'ssh') {
    return (
      typeof o.serverId === 'string' &&
      o.serverId.trim().length > 0 &&
      o.serverId.length <= 200 &&
      optionalText(o.name) &&
      isBotSshGrantLevel(o.level)
    )
  }
  const hostOk =
    o.hostId === null ||
    (typeof o.hostId === 'string' && o.hostId.trim().length > 0 && o.hostId.length <= 200)
  if (!hostOk || !optionalText(o.hostName) || !isBotGrantLevel(o.level)) return false
  if (o.kind === 'computer') return true
  return (
    typeof o.path === 'string' &&
    o.path.trim().length > 0 &&
    o.path.length <= 4096 &&
    optionalText(o.name)
  )
}

/**
 * Validates one MCP tool grant argument against `BOT_GRANT_VARIANT_SPECS`.
 *
 * - Strips empty/null cross-variant placeholders from strict or flattened tool clients (such as
 *   `serverId: ""` on a local `project` grant), while still rejecting any non-empty cross-variant
 *   value or unknown key.
 * - Accepts an `mcp_tool` entry ONLY when it already exists verbatim in `existingMcpGrants` (so
 *   `get_bot` output round-trips cleanly without letting tools propose new `mcp_tool` grants).
 */
export function parseBotGrantInput(
  value: unknown,
  existingMcpGrants: readonly BotMcpToolGrant[] = [],
): { ok: true; grant: BotGrant } | { ok: false } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false }
  const raw = value as Record<string, unknown>
  if (raw.kind === 'mcp_tool') {
    if (!isBotGrant(raw) || raw.kind !== 'mcp_tool') return { ok: false }
    const server = raw.server.trim()
    const tool = raw.tool.trim()
    const matched = existingMcpGrants.find(
      (item) => item.server.trim() === server && item.tool.trim() === tool,
    )
    return matched ? { ok: true, grant: matched } : { ok: false }
  }
  if (
    raw.kind !== 'project' &&
    raw.kind !== 'folder' &&
    raw.kind !== 'computer' &&
    raw.kind !== 'ssh'
  ) {
    return { ok: false }
  }
  const allowed = BOT_GRANT_KEYS[raw.kind]
  const cleaned: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (allowed.has(key)) {
      if (OPTIONAL_DISPLAY_FIELDS.has(key) && isEmptyPlaceholder(entry)) continue
      cleaned[key] = entry
    } else if (ALL_INPUT_GRANT_KEYS.has(key) && isEmptyPlaceholder(entry)) {
      // Flattened/strict schema clients may supply empty/null placeholders for other grant variants.
      continue
    } else {
      return { ok: false }
    }
  }
  if (!isBotGrant(cleaned)) return { ok: false }
  if (
    cleaned.kind === 'ssh' &&
    !(VARIANT_SPEC_BY_KIND.ssh.levels as readonly string[]).includes(cleaned.level)
  ) {
    return { ok: false }
  }
  return { ok: true, grant: cleaned }
}
