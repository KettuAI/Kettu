import { describe, expect, it, vi } from 'vitest'
import type { SettingsSnapshot } from '@shared/host-control'
import { DEFAULT_SETTINGS, type SettingsFile, type SettingsPatch } from '@shared/settings'
import { SETTINGS_PARTS, SETTINGS_SECTIONS, settingsPlace } from '@shared/settings-catalog'
import {
  CHANGE_SETTINGS,
  FIND_SETTINGS,
  SETTINGS_TOOLS,
  SettingsTools,
  type SettingsToolsDeps,
} from './tools'

type SchemaNode = Record<string, unknown>

/** Recursively asserts strict JSON Schema compatibility: every schema node has `type` or typed `anyOf`/`oneOf`. */
function assertStrictJsonSchema(node: unknown, context: string): void {
  expect(node, `${context} must be an object`).toBeTypeOf('object')
  expect(node, `${context} must not be null`).not.toBeNull()
  const schema = node as SchemaNode
  const hasType = typeof schema.type === 'string' || Array.isArray(schema.type)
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
    variants.forEach((variant, i) => {
      assertStrictJsonSchema(variant, `${context}.anyOf[${i}]`)
    })
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [key, prop] of Object.entries(schema.properties as Record<string, unknown>)) {
      assertStrictJsonSchema(prop, `${context}.properties.${key}`)
    }
  }
  if (schema.items !== undefined) {
    assertStrictJsonSchema(schema.items, `${context}.items`)
  }
}

function makeTools(initial: Partial<SettingsFile> = {}) {
  let file: SettingsFile = structuredClone({
    ...DEFAULT_SETTINGS,
    ...initial,
    general: { ...DEFAULT_SETTINGS.general, ...initial.general },
    startedSessions: { ...DEFAULT_SETTINGS.startedSessions, ...initial.startedSessions },
  })
  const applied: SettingsPatch[] = []
  const snapshot = (): SettingsSnapshot => ({
    file: structuredClone(file),
    facts: {},
    desktop: true,
  })
  const deps: SettingsToolsDeps = {
    platform: 'darwin',
    read: async () => snapshot(),
    apply: async (patch) => {
      applied.push(patch)
      file = {
        ...file,
        ...(patch.general ? { general: { ...file.general, ...patch.general } } : {}),
        ...(patch.startedSessions
          ? { startedSessions: { ...file.startedSessions, ...patch.startedSessions } }
          : {}),
      }
      return snapshot()
    },
    setPluginSetting: vi.fn(async () => {}),
    local: async () => ({
      agents: [{ id: 'codex', name: 'Codex', harnessId: 'codex' }],
      harnesses: [{ id: 'codex', name: 'Codex' }],
      modes: {},
      plugins: [],
      facts: {},
    }),
    fullAccess: () => true,
    ask: () => ({ entryId: 'ask-1', answer: Promise.resolve({ decision: 'change' }) }),
    recorded: () => 'rec-1',
    settle: () => {},
    open: () => true,
    words: (key) => key,
    english: (key) => key,
  }
  return { tools: new SettingsTools(deps), applied, readFile: () => file }
}

describe('SETTINGS_TOOLS JSON Schema (#5289)', () => {
  it('declares explicit JSON Schema types on every property of every settings tool', () => {
    for (const tool of SETTINGS_TOOLS) {
      assertStrictJsonSchema(tool.inputSchema, `${tool.name}.inputSchema`)
    }
  })

  it('declares boolean, number, string, and null variants for change_settings value', () => {
    const tool = SETTINGS_TOOLS.find((item) => item.name === CHANGE_SETTINGS)
    expect(tool).toBeDefined()
    const changes = (tool!.inputSchema.properties as Record<string, SchemaNode>).changes
    const item = changes.items as SchemaNode
    const props = item.properties as Record<string, SchemaNode>
    expect(item.required).toEqual(['id', 'value'])
    expect(item.additionalProperties).toBe(false)
    expect(props.value.anyOf).toEqual([
      { type: 'boolean' },
      { type: 'number' },
      { type: 'string' },
      { type: 'null' },
    ])
    expect(typeof props.value.description).toBe('string')
  })
})

describe('SettingsTools change_settings runtime value validation (#5289)', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  it('accepts boolean, integer, string, and null values according to catalog rules', async () => {
    const { tools, readFile } = makeTools({
      general: {
        ...DEFAULT_SETTINGS.general,
        sessionTitles: true,
        defaultAgent: 'codex',
        sendKey: 'enter',
      },
      startedSessions: { ...DEFAULT_SETTINGS.startedSessions, working: 10 },
    })

    const res = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'general.session-titles', value: false },
        { id: 'general.send-key', value: 'mod-enter' },
        { id: 'general.default-agent', value: null },
        { id: 'agents.started-working', value: 5 },
      ],
    })

    expect(res.isError).not.toBe(true)
    expect(readFile().general.sessionTitles).toBe(false)
    expect(readFile().general.sendKey).toBe('mod-enter')
    expect(readFile().general.defaultAgent).toBeNull()
    expect(readFile().startedSessions.working).toBe(5)
  })

  it('rejects invalid scalar types and non-integer numbers per catalog contract', async () => {
    const { tools } = makeTools()

    const badBool = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.session-titles', value: 123 }],
    })
    expect(badBool.isError).toBe(true)

    const badFloat = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.started-working', value: 3.5 }],
    })
    expect(badFloat.isError).toBe(true)

    const badObject = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.send-key', value: { nested: true } }],
    })
    expect(badObject.isError).toBe(true)
  })
})

describe('standalone Harnesses settings section', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  it('keeps harnesses as its own top-level section separate from agents', () => {
    expect(SETTINGS_SECTIONS).toContain('harnesses')
    expect(SETTINGS_SECTIONS.indexOf('harnesses')).toBe(SETTINGS_SECTIONS.indexOf('agents') + 1)
    expect(Object.hasOwn(SETTINGS_PARTS, 'harnesses')).toBe(false)
    expect(settingsPlace('harnesses', null)).toEqual({ section: 'harnesses', item: null })
    expect(settingsPlace('harnesses', 'codex')).toEqual({ section: 'harnesses', item: 'codex' })
  })

  it('reports harness settings under sections.harnesses in find_settings', async () => {
    const { tools } = makeTools()
    const res = await tools.call(caller, FIND_SETTINGS, { query: 'harnesses.autoUpdate.name' })
    expect(res.isError).not.toBe(true)
    const structured = res.structuredContent as {
      rows: Array<{ id: string; place: string }>
    }
    const row = structured.rows.find((item) => item.id === 'harnesses.auto-update:codex')
    expect(row).toBeDefined()
    expect(row?.place).toContain('sections.harnesses')
    expect(row?.place).not.toContain('sections.agents')
  })
})

describe('SettingsTools Bot Full-access fast-path and bot_work refusal (Module 3)', () => {
  const caller = { sessionId: 'bot-main-1', agentId: 'codex' as const, project: '/bot-space' }

  function makeBotSettingsTools(options: {
    fullAccess: boolean
    isBotWork?: boolean
    askDecision?: 'change' | 'keep'
  }) {
    let file: SettingsFile = structuredClone(DEFAULT_SETTINGS)
    const askSpy = vi.fn(() => ({
      entryId: 'ask-1',
      answer: Promise.resolve({ decision: options.askDecision ?? 'change' }),
    }))
    const recordedSpy = vi.fn(() => 'rec-1')
    const applySpy = vi.fn(async (patch: SettingsPatch) => {
      file = {
        ...file,
        ...(patch.general ? { general: { ...file.general, ...patch.general } } : {}),
      }
      return { file: structuredClone(file), facts: {}, desktop: true }
    })
    const deps: SettingsToolsDeps = {
      platform: 'darwin',
      read: async () => ({ file: structuredClone(file), facts: {}, desktop: true }),
      apply: applySpy,
      setPluginSetting: vi.fn(async () => {}),
      local: async () => ({
        agents: [{ id: 'codex', name: 'Codex', harnessId: 'codex' }],
        harnesses: [{ id: 'codex', name: 'Codex' }],
        modes: {},
        plugins: [],
        facts: {},
      }),
      fullAccess: () => options.fullAccess,
      isBotWork: options.isBotWork !== undefined ? () => options.isBotWork! : undefined,
      ask: askSpy,
      recorded: recordedSpy,
      settle: vi.fn(),
      open: () => true,
      words: (key) => key,
      english: (key) => key,
    }
    return { tools: new SettingsTools(deps), askSpy, recordedSpy, applySpy, readFile: () => file }
  }

  it('applies non-sensitive settings directly with inline Undo when fullAccess is true', async () => {
    const h = makeBotSettingsTools({ fullAccess: true })
    const res = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.session-titles', value: false }],
    })
    expect(res.isError).not.toBe(true)
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.applySpy).toHaveBeenCalledTimes(1)
    expect(h.recordedSpy).toHaveBeenCalledTimes(1)
    expect(h.readFile().general.sessionTitles).toBe(false)
  })

  it('still requires confirmation card for ask-level sensitive settings even in Full access', async () => {
    const h = makeBotSettingsTools({ fullAccess: true, askDecision: 'keep' })
    const res = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.agent-passwords', value: true }],
    })
    expect(h.askSpy).toHaveBeenCalledTimes(1)
    expect(h.applySpy).not.toHaveBeenCalled()
    expect(res.structuredContent).toMatchObject({ changed: false })
  })

  it('requires confirmation card for non-sensitive settings when fullAccess is false', async () => {
    const h = makeBotSettingsTools({ fullAccess: false, askDecision: 'keep' })
    const res = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.session-titles', value: false }],
    })
    expect(h.askSpy).toHaveBeenCalledTimes(1)
    expect(h.applySpy).not.toHaveBeenCalled()
    expect(res.structuredContent).toMatchObject({ changed: false })
  })

  it('refuses change_settings from bot_work sessions without posting a settings card', async () => {
    const h = makeBotSettingsTools({ fullAccess: true, isBotWork: true })
    const res = await h.tools.call(
      { sessionId: 'bot-work-1', project: '/repo' },
      CHANGE_SETTINGS,
      { changes: [{ id: 'general.session-titles', value: false }] },
    )
    expect(res.isError).toBe(true)
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.applySpy).not.toHaveBeenCalled()
    const first = res.content[0]
    expect(first && 'text' in first ? first.text : '').toMatch(/main conversation/i)
  })
})
