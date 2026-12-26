import { describe, expect, it } from 'vitest'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { BROWSER_TOOLS } from './artifacts/browser-tools'
import { DATA_TOOLS } from './artifacts/runtime/data-tools'
import { TOOLS } from './artifacts/tools'
import { BOT_TOOLS } from './bots/tools'
import { COMPUTER_TOOLS } from './computer/tools'
import { DECISION_TOOLS } from './decision/tools'
import { DEVICE_TOOLS } from './devices/tools'
import { FILE_ACCESS_TOOLS } from './file-access/service'
import { GENUI_TOOLS } from './genui/tools'
import { guideTool } from './guide/guide'
import { INBOX_TOOLS } from './inbox/tools'
import { EXTENSION_TOOLS } from './marketplace/extension-tools'
import { MCP_TOOLS } from './marketplace/mcp-tools'
import { MARKET_TOOLS } from './marketplace/publish-tools'
import { SKILL_TOOLS } from './marketplace/skill-tools'
import {
  isGeminiSchemaClient,
  toGeminiCompatibleInputSchema,
  toGeminiCompatibleTool,
} from './mcp-schema'
import { MEMORY_TOOLS, memoryToolsFor } from './memory/tools'
import { SUGGEST_TOOLS } from './next-message'
import { PLAN_TOOLS } from './plan-tool'
import { REPORT_TOOLS } from './report-tool'
import { ROUTINE_TOOLS } from './routines/tools'
import { SESSION_TOOLS, sessionToolsForRole } from './session-tools/schema'
import { SETTINGS_TOOLS } from './settings/tools'
import { SSH_TOOLS } from './ssh/tools'
import { TERMINAL_TOOLS } from './terminals/tools'
import { FIND, GATEWAY, GATEWAY_WITH_SERVERS } from './tool-gateway'
import { WORKFLOW_TOOLS } from './workflow/tools'

type SchemaNode = Record<string, unknown>

const VALID_SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])
const COMBINATORS = ['anyOf', 'oneOf', 'allOf', 'not'] as const

function isRecord(value: unknown): value is SchemaNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertCanonicalJsonSchema(node: unknown, context: string): void {
  expect(isRecord(node), `${context} must be a schema object`).toBe(true)
  const schema = node as SchemaNode
  const hasType =
    (typeof schema.type === 'string' && schema.type.length > 0) ||
    (Array.isArray(schema.type) && schema.type.length > 0)
  const variants = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null

  expect(
    hasType || (variants !== null && variants.length > 0),
    `${context} must declare a 'type' or non-empty 'anyOf'/'oneOf'`,
  ).toBe(true)

  if (variants) {
    variants.forEach((variant, index) => {
      assertCanonicalJsonSchema(variant, `${context}.variants[${index}]`)
    })
  }

  const isArrayType =
    schema.type === 'array' || (Array.isArray(schema.type) && schema.type.includes('array'))
  if (isArrayType) {
    expect(schema.items, `${context} array schema must declare 'items'`).toBeDefined()
  }

  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      schema.items.forEach((item, index) => {
        assertCanonicalJsonSchema(item, `${context}.items[${index}]`)
      })
    } else {
      assertCanonicalJsonSchema(schema.items, `${context}.items`)
    }
  }

  if (isRecord(schema.properties)) {
    for (const [key, prop] of Object.entries(schema.properties)) {
      assertCanonicalJsonSchema(prop, `${context}.properties.${key}`)
    }
  }

  if (isRecord(schema.additionalProperties)) {
    assertCanonicalJsonSchema(schema.additionalProperties, `${context}.additionalProperties`)
  }
}

function assertGeminiFunctionSchema(node: unknown, context: string): void {
  expect(isRecord(node), `${context} must be a schema object`).toBe(true)
  const schema = node as SchemaNode

  expect(typeof schema.type, `${context}.type must be a scalar string`).toBe('string')
  expect(
    VALID_SCALAR_TYPES.has(schema.type as string),
    `${context}.type (${String(schema.type)}) must be a valid Gemini scalar type`,
  ).toBe(true)

  for (const combinator of COMBINATORS) {
    expect(schema[combinator], `${context} must not contain ${combinator}`).toBeUndefined()
  }

  if (schema.enum !== undefined) {
    expect(schema.type, `${context}.enum is only valid on string schemas`).toBe('string')
    expect(Array.isArray(schema.enum), `${context}.enum must be an array`).toBe(true)
    const values = schema.enum as unknown[]
    expect(values.length, `${context}.enum must be non-empty`).toBeGreaterThan(0)
    for (const value of values) {
      expect(
        typeof value === 'string' && value.length > 0,
        `${context}.enum must only contain non-empty strings (got ${JSON.stringify(value)})`,
      ).toBe(true)
    }
  }

  if (schema.type === 'array') {
    expect(isRecord(schema.items), `${context} array schema must have a single object items`).toBe(
      true,
    )
    assertGeminiFunctionSchema(schema.items, `${context}.items`)
  }

  if (isRecord(schema.properties)) {
    for (const [key, prop] of Object.entries(schema.properties)) {
      assertGeminiFunctionSchema(prop, `${context}.properties.${key}`)
    }
  }

  if (isRecord(schema.additionalProperties)) {
    assertGeminiFunctionSchema(schema.additionalProperties, `${context}.additionalProperties`)
  }
}

function fullCatalog(): Tool[] {
  return [
    ...TOOLS,
    ...BROWSER_TOOLS,
    ...DATA_TOOLS,
    ...SESSION_TOOLS,
    ...BOT_TOOLS,
    ...ROUTINE_TOOLS,
    ...SETTINGS_TOOLS,
    ...EXTENSION_TOOLS,
    ...MCP_TOOLS,
    ...MARKET_TOOLS,
    ...SKILL_TOOLS,
    ...MEMORY_TOOLS,
    ...memoryToolsFor({ globalProject: false, bot: true }),
    ...WORKFLOW_TOOLS,
    ...DEVICE_TOOLS,
    ...TERMINAL_TOOLS,
    ...COMPUTER_TOOLS,
    ...SSH_TOOLS,
    ...INBOX_TOOLS,
    ...DECISION_TOOLS,
    ...GENUI_TOOLS,
    ...FILE_ACCESS_TOOLS,
    ...PLAN_TOOLS,
    ...REPORT_TOOLS,
    ...SUGGEST_TOOLS,
    GATEWAY,
    GATEWAY_WITH_SERVERS,
    FIND,
    guideTool({
      computer: true,
      market: true,
      extensions: true,
      suggest: true,
      workflows: true,
      memory: true,
      passwords: true,
      ssh: true,
      devices: true,
    }),
  ]
}

describe('isGeminiSchemaClient', () => {
  it('matches Antigravity and Gemini CLI client names case-insensitively', () => {
    for (const name of [
      'antigravity',
      'Antigravity',
      'antigravity-cli',
      'antigravity_mcp',
      'Antigravity CLI',
      'agy',
      'agy 1.5.30',
      'agy-cli',
      'gemini',
      'gemini-cli',
      'gemini-cli-mcp-client',
      'Gemini CLI',
      'google_gemini_cli',
    ]) {
      expect(isGeminiSchemaClient(name), `expected ${name} to match`).toBe(true)
    }
  })

  it('rejects non-Gemini clients and empty values', () => {
    for (const name of [
      undefined,
      '',
      '   ',
      'claude-code',
      'codex',
      'Cursor',
      'opencode',
      'pi',
      'pedagogy',
      'ext-test',
    ]) {
      expect(isGeminiSchemaClient(name), `expected ${String(name)} not to match`).toBe(false)
    }
  })
})

describe('toGeminiCompatibleInputSchema & toGeminiCompatibleTool', () => {
  it('converts nullable array types to scalar type + nullable: true and prefers number over integer', () => {
    const projected = toGeminiCompatibleInputSchema({
      type: 'object',
      properties: {
        str: { type: ['string', 'null'], maxLength: 64, description: 'Nullable text' },
        int: { type: ['integer', 'null'], minimum: 0 },
        num: { type: ['integer', 'number', 'null'] },
        obj: {
          type: ['object', 'null'],
          properties: { nested: { type: ['boolean', 'null'] } },
        },
        arr: { type: ['array', 'null'], items: { type: ['string', 'null'] } },
        onlyNull: { type: ['null'], description: 'Always null' },
        scalarNull: { type: 'null', description: 'Scalar null' },
      },
    })

    const props = projected.properties as Record<string, SchemaNode>
    expect(props.str).toEqual({
      type: 'string',
      nullable: true,
      maxLength: 64,
      description: 'Nullable text',
    })
    expect(props.int).toEqual({ type: 'integer', nullable: true, minimum: 0 })
    expect(props.num).toEqual({ type: 'number', nullable: true })
    expect(props.obj).toEqual({
      type: 'object',
      nullable: true,
      properties: { nested: { type: 'boolean', nullable: true } },
    })
    expect(props.arr).toEqual({
      type: 'array',
      nullable: true,
      items: { type: 'string', nullable: true },
    })
    expect(props.onlyNull).toEqual({
      type: 'string',
      nullable: true,
      description: 'Always null',
    })
    expect(props.scalarNull).toEqual({
      type: 'string',
      nullable: true,
      description: 'Scalar null',
    })
  })

  it('collapses single-branch and multi-branch combinators deterministically and strips all combinator keys', () => {
    const projected = toGeminiCompatibleInputSchema({
      type: 'object',
      properties: {
        singleNullable: {
          anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }],
          description: 'Parent description',
          default: null,
        },
        singleKeepsChildMeta: {
          oneOf: [
            { type: 'string', description: 'Child description', default: 'abc' },
            { type: 'null' },
          ],
          description: 'Parent description',
          default: 'xyz',
        },
        stringOrArray: {
          oneOf: [
            { type: 'string', enum: ['all'] },
            { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 50 },
          ],
          description: 'All or list of agents.',
        },
        objectFirstUnion: {
          anyOf: [
            { type: 'object' },
            { type: 'array', items: { type: 'string' } },
            { type: 'string' },
            { type: 'null' },
          ],
          description: 'Any JSON document.',
        },
        stringAmongUnion: {
          anyOf: [{ type: 'boolean' }, { type: 'number' }, { type: 'string' }, { type: 'null' }],
          description: 'Setting value.',
        },
        fallbackFirstUnion: {
          anyOf: [{ type: 'integer', minimum: 1 }, { type: 'boolean' }],
          description: 'Count or flag.',
        },
        typedWithCombinators: {
          type: 'object',
          properties: { a: { type: 'string' } },
          anyOf: [{ required: ['a'] }],
          not: { required: ['b'] },
        },
        allOfSingle: {
          allOf: [{ type: 'string', minLength: 2 }],
          description: 'From allOf',
        },
        notOnly: {
          not: { type: 'null' },
          description: 'Not null',
        },
      },
    })

    const props = projected.properties as Record<string, SchemaNode>
    expect(props.singleNullable).toEqual({
      type: 'integer',
      minimum: 1,
      description: 'Parent description',
      default: null,
      nullable: true,
    })
    expect(props.singleKeepsChildMeta).toEqual({
      type: 'string',
      description: 'Child description',
      default: 'abc',
      nullable: true,
    })
    expect(props.stringOrArray).toEqual({
      type: 'array',
      items: { type: 'string', maxLength: 80 },
      maxItems: 50,
      description: 'All or list of agents.',
    })
    expect(props.objectFirstUnion).toEqual({
      type: 'object',
      description: 'Any JSON document.',
      nullable: true,
    })
    expect(props.stringAmongUnion).toEqual({
      type: 'string',
      description: 'Setting value.',
      nullable: true,
    })
    expect(props.fallbackFirstUnion).toEqual({
      type: 'integer',
      minimum: 1,
      description: 'Count or flag.',
    })
    expect(props.typedWithCombinators).toEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
    })
    expect(props.allOfSingle).toEqual({
      type: 'string',
      minLength: 2,
      description: 'From allOf',
    })
    expect(props.notOnly).toEqual({
      type: 'string',
      description: 'Not null',
    })
    assertGeminiFunctionSchema(projected, 'projected')
  })

  it('filters enum values to non-empty strings on string schemas and omits enum otherwise', () => {
    const projected = toGeminiCompatibleInputSchema({
      type: 'object',
      properties: {
        nullableStringEnum: {
          type: ['string', 'null'],
          enum: ['ask', 'auto', '', null, 42],
        },
        emptyOnlyEnum: {
          type: 'string',
          enum: ['', null],
        },
        integerEnum: {
          type: ['integer', 'null'],
          enum: [15, 30, 0, null],
        },
        booleanEnum: {
          type: 'boolean',
          enum: [true],
        },
      },
    })

    const props = projected.properties as Record<string, SchemaNode>
    expect(props.nullableStringEnum).toEqual({
      type: 'string',
      nullable: true,
      enum: ['ask', 'auto'],
    })
    expect(props.emptyOnlyEnum).toEqual({ type: 'string' })
    expect(props.integerEnum).toEqual({ type: 'integer', nullable: true })
    expect(props.booleanEnum).toEqual({ type: 'boolean' })
  })

  it('fills missing types, defaults missing array items, merges tuple items, and projects additionalProperties', () => {
    const projected = toGeminiCompatibleInputSchema({
      type: 'object',
      properties: {
        inferredObj: {
          properties: { k: { description: 'Untyped leaf' } },
          additionalProperties: { type: ['integer', 'null'] },
        },
        inferredArr: {
          items: { type: ['string', 'null'] },
        },
        untypedLeaf: {
          description: 'Anything',
        },
        arrayWithoutItems: {
          type: 'array',
        },
        tupleArray: {
          type: 'array',
          items: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
        },
        closedObj: {
          type: 'object',
          properties: { a: { type: 'string' } },
          additionalProperties: false,
        },
      },
    })

    const props = projected.properties as Record<string, SchemaNode>
    expect(props.inferredObj).toEqual({
      type: 'object',
      properties: { k: { type: 'string', description: 'Untyped leaf' } },
      additionalProperties: { type: 'integer', nullable: true },
    })
    expect(props.inferredArr).toEqual({
      type: 'array',
      items: { type: 'string', nullable: true },
    })
    expect(props.untypedLeaf).toEqual({
      type: 'string',
      description: 'Anything',
    })
    expect(props.arrayWithoutItems).toEqual({
      type: 'array',
      items: { type: 'string' },
    })
    expect(props.tupleArray).toEqual({
      type: 'array',
      items: { type: 'string', nullable: true },
    })
    expect(props.closedObj).toEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
      additionalProperties: false,
    })
  })

  it('is pure and immutable while preserving non-inputSchema tool metadata', () => {
    const source: Tool = {
      name: 'demo_tool',
      title: 'Demo tool',
      description: 'Demonstrates immutability.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: ['string', 'null'], description: 'Target project.' },
          items: { type: 'array' },
        },
        required: ['project'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          id: { type: ['string', 'null'] },
        },
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { 'anthropic/alwaysLoad': true, 'antigravity/alwaysLoad': true },
    }
    const snapshot = structuredClone(source)

    const projected = toGeminiCompatibleTool(source)

    expect(source).toEqual(snapshot)
    expect(projected).not.toBe(source)
    expect(projected.inputSchema).not.toBe(source.inputSchema)
    expect(projected.name).toBe(source.name)
    expect(projected.title).toBe(source.title)
    expect(projected.description).toBe(source.description)
    expect(projected.annotations).toEqual(source.annotations)
    expect(projected._meta).toEqual(source._meta)
    expect(projected.outputSchema).toEqual(source.outputSchema)

    // Mutating projected schema fields does not leak back into source.
    projected.inputSchema.required?.push('mutated')
    ;(projected.inputSchema.properties as Record<string, SchemaNode>).project.description =
      'Changed'
    expect(source).toEqual(snapshot)
  })
})

describe('built-in Kettu MCP tool catalog schema regression guard (#6548)', () => {
  const catalog = fullCatalog()

  it('has valid canonical JSON Schema on every built-in MCP tool inputSchema', () => {
    expect(catalog.length).toBeGreaterThan(80)
    for (const tool of catalog) {
      assertCanonicalJsonSchema(tool.inputSchema, `${tool.name}.inputSchema`)
    }
  })

  it('projects every built-in MCP tool inputSchema to a valid Gemini FunctionDeclaration schema', () => {
    for (const tool of catalog) {
      const before = structuredClone(tool.inputSchema)
      const projected = toGeminiCompatibleTool(tool)
      expect(tool.inputSchema, `${tool.name}.inputSchema must not be mutated`).toEqual(before)
      assertGeminiFunctionSchema(projected.inputSchema, `${tool.name}.inputSchema`)
    }

    // Role-scoped start_session variants (top-level user, derived/manual child, Bot, automated).
    const roleVariants = [
      { origin: 'user' as const, isDerived: false },
      { origin: 'user' as const, isDerived: true },
      { origin: 'user' as const, isDerived: false, isSubsession: true },
      { origin: 'bot_main' as const, isDerived: false },
      { origin: 'task' as const, isDerived: false },
    ]
    for (const role of roleVariants) {
      const start = sessionToolsForRole(role).find((tool) => tool.name === 'start_session')
      expect(start).toBeDefined()
      assertCanonicalJsonSchema(start!.inputSchema, `start_session(${role.origin}).inputSchema`)
      const projected = toGeminiCompatibleTool(start!)
      assertGeminiFunctionSchema(projected.inputSchema, `start_session(${role.origin}).inputSchema`)
    }
  })

  it('uses single scalar string types at source for core and workflow-step parameters', () => {
    const byName = new Map(catalog.map((tool) => [tool.name, tool]))

    for (const toolName of [
      'list_agents',
      'get_session',
      'archive_session',
      'send_message',
      'start_session',
    ]) {
      const props = byName.get(toolName)!.inputSchema.properties as Record<string, SchemaNode>
      expect(props.host.type, `${toolName}.host should be scalar string at source`).toBe('string')
    }

    const startProps = byName.get('start_session')!.inputSchema.properties as Record<
      string,
      SchemaNode
    >
    expect(startProps.replaces).toEqual({
      type: 'array',
      items: { type: 'string' },
      description: 'Idle child id(s) to auto-archive.',
    })
    // Canonical start_session.project stays nullable for JSON Schema clients and projects cleanly for Gemini.
    expect(startProps.project.type).toEqual(['string', 'null'])
    const projectedStart = toGeminiCompatibleTool(byName.get('start_session')!)
    const projectedStartProps = projectedStart.inputSchema.properties as Record<string, SchemaNode>
    expect(projectedStartProps.project.type).toBe('string')
    expect(projectedStartProps.project.nullable).toBe(true)

    const pickProps = byName.get('pick_step_agents')!.inputSchema.properties as Record<
      string,
      SchemaNode
    >
    const pickItemProps = (pickProps.picks.items as SchemaNode).properties as Record<
      string,
      SchemaNode
    >
    expect(pickItemProps.model.type).toBe('string')
    expect(pickItemProps.effort.type).toBe('string')

    // write_artifact_data.value declares explicit JSON Schema anyOf and projects to nullable object.
    const writeDataProps = byName.get('write_artifact_data')!.inputSchema.properties as Record<
      string,
      SchemaNode
    >
    expect(Array.isArray(writeDataProps.value.anyOf)).toBe(true)
    const projectedWriteData = toGeminiCompatibleTool(byName.get('write_artifact_data')!)
    const projectedWriteProps = projectedWriteData.inputSchema.properties as Record<
      string,
      SchemaNode
    >
    expect(projectedWriteProps.value).toEqual({
      type: 'object',
      nullable: true,
      description: 'The whole document, any JSON.',
    })

    // update_bot.grants uses discriminated anyOf at source and merges all 4 grant kinds for Gemini
    // without requiring SSH-only serverId.
    const projectedUpdateBot = toGeminiCompatibleTool(byName.get('update_bot')!)
    const projectedUpdateProps = projectedUpdateBot.inputSchema.properties as Record<
      string,
      SchemaNode
    >
    const grantItems = projectedUpdateProps.grants.items as SchemaNode
    const grantItemProps = grantItems.properties as Record<string, SchemaNode>
    expect(grantItems.type).toBe('object')
    expect(grantItems.required).toEqual(['kind', 'level'])
    expect(grantItemProps.kind.enum).toEqual(['project', 'folder', 'computer', 'ssh'])
    expect(grantItemProps.level.enum).toEqual(['read', 'write', 'commands', 'full', 'exec'])
    expect(grantItemProps.hostId.nullable).toBe(true)
  })
})
