import { describe, expect, it, vi } from 'vitest'
import { gateFor, type AccessTier } from '../permission-gates'
import { chooseAtLimitTakeover, resolveAtLimitRule } from '@shared/at-limit'
import type { SettingsSnapshot } from '@shared/host-control'
import type { ModeRank } from '@shared/permission-modes'
import { DEFAULT_SETTINGS, type SettingsFile, type SettingsPatch } from '@shared/settings'
import {
  CATALOG,
  defaultRowOfPart,
  SETTINGS_PARTS,
  SETTINGS_SECTIONS,
  settingsPlace,
} from '@shared/settings-catalog'
import type { SettingChangeItem } from '@shared/thread'
import { mergeSettings } from '../../main/settings-schema'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import {
  CHANGE_SETTINGS,
  FIND_SETTINGS,
  OPEN_SETTINGS,
  SETTINGS_TOOLS,
  SettingsTools,
  type SettingsTarget,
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

function makeTools(
  initial: Partial<SettingsFile> = {},
  over: Partial<Pick<SettingsToolsDeps, 'platform' | 'words' | 'english'>> = {},
) {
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
    directAccess: () => true,
    ask: () => ({ entryId: 'ask-1', answer: Promise.resolve({ decision: 'change' }) }),
    recorded: () => 'rec-1',
    settle: () => {},
    open: () => true,
    words: (key) => key,
    english: (key) => key,
    ...over,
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
    expect(readFile().general.defaultAgentUnset).toBe('ask')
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

  it('keeps roles and harnesses as top-level sections separate from agents', () => {
    expect(SETTINGS_SECTIONS).toContain('roles')
    expect(SETTINGS_SECTIONS).toContain('harnesses')
    expect(SETTINGS_SECTIONS.indexOf('roles')).toBe(SETTINGS_SECTIONS.indexOf('agents') + 1)
    expect(SETTINGS_SECTIONS.indexOf('harnesses')).toBe(SETTINGS_SECTIONS.indexOf('roles') + 1)
    expect(Object.hasOwn(SETTINGS_PARTS, 'roles')).toBe(false)
    expect(Object.hasOwn(SETTINGS_PARTS, 'harnesses')).toBe(false)
    expect(settingsPlace('roles', null)).toEqual({ section: 'roles', item: null })
    expect(settingsPlace('harnesses', null)).toEqual({ section: 'harnesses', item: null })
    expect(settingsPlace('harnesses', 'codex')).toEqual({ section: 'harnesses', item: 'codex' })
  })

  it('routes agents.user-roles under sections.roles in find_settings', async () => {
    const { tools } = makeTools()
    const res = await tools.call(caller, FIND_SETTINGS, { query: 'roles.groups.custom' })
    expect(res.isError).not.toBe(true)
    const structured = res.structuredContent as {
      rows: Array<{ id: string; place: string }>
    }
    const row = structured.rows.find((item) => item.id === 'agents.user-roles')
    expect(row).toBeDefined()
    expect(row?.place).toContain('sections.roles')
    expect(row?.place).not.toContain('sections.agents')
  })

  it.each([
    ['darwin', { sync: true, badge: true, background: true, closeWindow: false }],
    ['win32', { sync: false, badge: true, background: false, closeWindow: true }],
    ['linux', { sync: false, badge: false, background: false, closeWindow: true }],
  ] as const)(
    'finds only the settings %s has, in either language (#10831)',
    async (platform, has) => {
      const from = (catalog: object) => (key: string) => {
        const value = key
          .split('.')
          .reduce<unknown>(
            (at, part) => (at as Record<string, unknown> | undefined)?.[part],
            catalog,
          )
        return typeof value === 'string' ? value : key
      }
      const { tools } = makeTools(
        {},
        { platform, words: from(zhSettings), english: from(enSettings) },
      )
      const ids = async (query: string) => {
        const res = await tools.call(caller, FIND_SETTINGS, { query })
        return (res.structuredContent as { rows: { id: string }[] }).rows.map((row) => row.id)
      }
      for (const word of ['Finder', '访达', 'Spotlight', '聚焦搜索']) {
        const found = await ids(word)
        expect(found.includes('appearance.mac-sync-app-bundle-icon'), word).toBe(has.sync)
        if (!has.sync) expect(found, word).toEqual([])
      }
      for (const word of ['tray', '托盘']) {
        const found = await ids(word)
        expect(found, word).toContain('general.tray-icon')
        expect(found.includes('general.background'), word).toBe(has.background)
        expect(found.includes('general.close-window'), word).toBe(has.closeWindow)
      }
      for (const word of platform === 'darwin' ? ['Dock', '程序坞'] : ['taskbar', '任务栏']) {
        expect((await ids(word)).includes('notifications.badge'), word).toBe(has.badge)
      }
      for (const word of ['open at login', '登录时启动']) {
        expect(await ids(word), word).toEqual(['general.open-at-login'])
      }
      expect(await ids('注册表')).toEqual([])
      expect(await ids(zhSettings.appearance.toolbar.items.pin)).toContain('appearance.toolbar-pin')
    },
  )

  it('reports open_settings as opened when a desktop window shows the Bot main session and reports missing window otherwise (#7064)', async () => {
    let windowShown = true
    const openedTargets: Array<{ sessionId: string; target: SettingsTarget }> = []
    const { tools } = makeTools()
    const botTools = new SettingsTools({
      ...(tools as unknown as { deps: SettingsToolsDeps }).deps,
      open: (sessionId, target) => {
        if (!windowShown) return false
        openedTargets.push({ sessionId, target })
        return true
      },
    })
    const botCaller = { sessionId: 'bot-main-session', agentId: 'codex' as const, project: '/bot' }

    const opened = await botTools.call(botCaller, OPEN_SETTINGS, { id: 'agents.user-roles' })
    expect(opened.isError).toBeUndefined()
    expect(opened.structuredContent).toMatchObject({ opened: true })
    expect(openedTargets).toEqual([
      {
        sessionId: 'bot-main-session',
        target: { section: 'roles', item: null, row: 'roles-custom', desktop: false },
      },
    ])

    windowShown = false
    const hidden = await botTools.call(botCaller, OPEN_SETTINGS, { id: 'agents.user-roles' })
    expect(hidden.isError).toBeUndefined()
    expect(hidden.structuredContent).toMatchObject({ opened: false })
    const first = hidden.content[0]
    expect(first && 'text' in first ? first.text : '').toContain(
      'No Kettu desktop window shows this session now, so nothing opened.',
    )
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

describe('dedicated global Updates settings section', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  it('places updates right above about in SETTINGS_SECTIONS and routes update settings there', async () => {
    expect(SETTINGS_SECTIONS).toContain('updates')
    expect(SETTINGS_SECTIONS.indexOf('updates')).toBe(SETTINGS_SECTIONS.indexOf('about') - 1)
    expect(settingsPlace('updates', null)).toEqual({ section: 'updates', item: null })

    const { tools } = makeTools()
    const res = await tools.call(caller, FIND_SETTINGS, { query: 'about.automatic.name' })
    expect(res.isError).not.toBe(true)
    const structured = res.structuredContent as {
      rows: Array<{ id: string; place: string }>
    }
    const row = structured.rows.find((item) => item.id === 'about.automatic')
    expect(row).toBeDefined()
    expect(row?.place).toContain('sections.updates')
    expect(row?.place).not.toContain('sections.about')
  })
})

describe('25-entry Settings nav regrouping, aliases, and zh-CN section labels (#8599, #8602)', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  it('lists the exact 25 sections in three blocks and keeps every alias working', () => {
    expect(SETTINGS_SECTIONS).toEqual([
      'general',
      'appearance',
      'layout',
      'conversation',
      'notifications',
      'shortcuts',
      'browser',
      'account',
      'hosts',
      'agents',
      'roles',
      'harnesses',
      'providers',
      'memory',
      'workflows',
      'bots',
      'devtools',
      'artifacts',
      'remote',
      'ssh-servers',
      'permissions',
      'storage',
      'advanced',
      'updates',
      'about',
    ])
    expect(SETTINGS_SECTIONS).toHaveLength(25)

    expect(Object.hasOwn(SETTINGS_PARTS, 'hosts')).toBe(false)
    expect(Object.hasOwn(SETTINGS_PARTS, 'ssh-servers')).toBe(false)
    expect(Object.hasOwn(SETTINGS_PARTS, 'bots')).toBe(false)
    expect(settingsPlace('layout', null)).toEqual({ section: 'layout', item: null })
    expect(settingsPlace('hosts', null)).toEqual({ section: 'hosts', item: null })
    expect(settingsPlace('hosts', 'mac-2')).toEqual({ section: 'hosts', item: 'mac-2' })
    expect(settingsPlace('ssh-servers', null)).toEqual({ section: 'ssh-servers', item: null })
    expect(settingsPlace('ssh-servers', 'servers')).toEqual({
      section: 'ssh-servers',
      item: 'servers',
    })

    expect(settingsPlace('bots', null)).toEqual({ section: 'bots', item: null })
    expect(defaultRowOfPart('bots')).toBeNull()
    expect(settingsPlace('usage', null)).toEqual({ section: 'storage', item: null })
    expect(defaultRowOfPart('usage')).toBe('from-computer')
    expect(settingsPlace('migration', null)).toEqual({ section: 'storage', item: null })
    expect(defaultRowOfPart('migration')).toBe('migration-orca')
    expect(settingsPlace('archived', null)).toEqual({ section: 'storage', item: 'archived' })
    expect(settingsPlace('sync', null)).toEqual({ section: 'account', item: 'sync' })
    expect(settingsPlace('sharing', null)).toEqual({ section: 'artifacts', item: null })
    expect(settingsPlace('git', null)).toEqual({ section: 'devtools', item: null })
    expect(settingsPlace('terminal', null)).toEqual({ section: 'devtools', item: null })
    expect(settingsPlace('devices', null)).toEqual({ section: 'permissions', item: null })
    expect(settingsPlace('computer-use', null)).toEqual({ section: 'permissions', item: null })
    expect(settingsPlace('system-permissions', null)).toEqual({
      section: 'permissions',
      item: null,
    })
    expect(settingsPlace('project-config', null)).toEqual({ section: 'permissions', item: null })
  })

  it('routes moved catalog rows to their new sections and opens workflow-auto under workflows', async () => {
    expect(CATALOG['appearance.sidebar-style'].section).toBe('layout')
    expect(CATALOG['appearance.toolbar-search'].section).toBe('layout')
    expect(CATALOG['appearance.always-on-top'].section).toBe('general')
    expect(CATALOG['general.session-titles'].section).toBe('conversation')
    expect(CATALOG['general.session-title-constraints'].section).toBe('conversation')
    expect(CATALOG['general.localize-upstream-titles'].section).toBe('conversation')
    expect(CATALOG['general.prompt-suggestions'].section).toBe('conversation')
    expect(CATALOG['general.thinking-translation-model'].section).toBe('conversation')
    expect(CATALOG['usage.indicators'].section).toBe('conversation')
    expect(CATALOG['general.prompt-cache-drop-notice'].section).toBe('notifications')
    expect(CATALOG['conversation.prompt-cache-expiry-notice'].section).toBe('notifications')
    expect(CATALOG['agents.bots-manage'].section).toBe('bots')
    expect(CATALOG['agents.bots-manage'].group).toBeUndefined()
    expect(CATALOG['agents.bots-max-concurrent'].section).toBe('bots')
    expect(CATALOG['agents.bots-max-concurrent'].group).toBe('bots.groups.work')
    expect(CATALOG['agents.bots-allow-handoff'].section).toBe('bots')
    expect(CATALOG['agents.bots-allow-handoff'].group).toBe('bots.groups.work')
    expect(CATALOG['conversation.auto-archive-finished-bot-work'].section).toBe('bots')
    expect(CATALOG['conversation.auto-archive-finished-bot-work'].group).toBe('bots.groups.work')
    expect(zhSettings.sections.bots).toBe('Bot')
    expect(enSettings.sections.bots).toBe('Bots')
    expect(CATALOG['agents.workflow-auto'].section).toBe('workflows')
    expect(CATALOG['agents.workflow-auto'].row).toBe('workflow-auto')
    expect(CATALOG['ssh-servers.servers'].section).toBe('ssh-servers')
    expect(CATALOG['migration.orca'].section).toBe('storage')
    expect(CATALOG['migration.cache'].section).toBe('storage')
    expect(CATALOG['usage.from-computer'].section).toBe('storage')
    expect(CATALOG['usage.clear-record'].section).toBe('storage')

    const openedTargets: SettingsTarget[] = []
    const { tools } = makeTools()
    const spyTools = new SettingsTools({
      ...(tools as unknown as { deps: SettingsToolsDeps }).deps,
      open: (_sessionId, target) => {
        openedTargets.push(target)
        return true
      },
    })
    const opened = await spyTools.call(caller, OPEN_SETTINGS, { id: 'agents.workflow-auto' })
    expect(opened.isError).toBeUndefined()
    expect(openedTargets).toEqual([
      { section: 'workflows', item: null, row: 'workflow-auto', desktop: false },
    ])
  })

  it('renames zh-CN providers label to 模型服务商 while keeping 模型 API as a search keyword only', () => {
    expect(zhSettings.sections.providers).toBe('模型服务商')
    expect(zhSettings.providers.keywords).toContain('模型 API')
    expect(zhSettings.providers.keywords).toContain('模型服务商')

    const visibleHits: string[] = []
    const walk = (node: unknown, path: string): void => {
      if (path === 'providers.keywords') return
      if (typeof node === 'string') {
        if (node.includes('模型 API')) visibleHits.push(path)
        return
      }
      if (node && typeof node === 'object') {
        for (const [key, val] of Object.entries(node)) {
          walk(val, path ? `${path}.${key}` : key)
        }
      }
    }
    walk(zhSettings, '')
    expect(visibleHits).toEqual([])
  })
})

describe('SettingsTools changes to several rows of one list', () => {
  const caller = { sessionId: 's1', agentId: 'codex' as const, project: '/project' }

  function makeStoredTools(directAccess: boolean, appearance: Partial<SettingsFile['appearance']>) {
    let file: SettingsFile = structuredClone(DEFAULT_SETTINGS)
    file.appearance = { ...file.appearance, ...appearance }
    const recorded: SettingChangeItem[] = []
    const snapshot = (): SettingsSnapshot => ({ file, facts: {}, desktop: true })
    const tools = new SettingsTools({
      platform: 'darwin',
      read: async () => snapshot(),
      apply: async (patch) => {
        file = mergeSettings(file, patch)
        return snapshot()
      },
      setPluginSetting: async () => {},
      local: async () => ({
        agents: [
          { id: 'codex', name: 'Codex', harnessId: 'codex' },
          { id: 'pi', name: 'Pi', harnessId: 'pi' },
        ],
        harnesses: [],
        modes: {},
        plugins: [],
        facts: {},
      }),
      directAccess: () => directAccess,
      ask: (_sessionId, { items }) => {
        recorded.push(...items)
        return { entryId: 'ask-1', answer: Promise.resolve({ decision: 'change' }) }
      },
      recorded: (_sessionId, items) => {
        recorded.push(...items)
        return 'rec-1'
      },
      settle: () => {},
      open: () => true,
      words: (key) => key,
      english: (key) => key,
    })
    return { tools, recorded, file: () => file }
  }

  it.each([true, false])('applies and undoes every row (direct access: %s)', async (direct) => {
    const h = makeStoredTools(direct, {
      sidebarHidden: ['usage'],
      fonts: { ui: 'Georgia' },
    })
    const before = structuredClone(h.file())
    const res = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'appearance.sidebar-overview', value: false },
        { id: 'appearance.sidebar-artifacts', value: false },
        { id: 'appearance.sidebar-usage', value: true },
        { id: 'agents.enabled:codex', value: false },
        { id: 'agents.enabled:pi', value: false },
        { id: 'appearance.font-code', value: 'Menlo' },
        { id: 'appearance.font-ui', value: '' },
      ],
    })
    expect(res.isError, JSON.stringify(res.content)).not.toBe(true)
    expect(h.file().appearance.sidebarHidden).toEqual(['overview', 'artifacts'])
    expect(h.file().disabledAgents).toEqual(['codex', 'pi'])
    expect(h.file().appearance.fonts).toEqual({ code: 'Menlo' })

    await h.tools.undo(h.recorded)
    expect(h.file().appearance.sidebarHidden).toEqual(before.appearance.sidebarHidden)
    expect(h.file().disabledAgents).toEqual(before.disabledAgents)
    expect(h.file().appearance.fonts).toEqual(before.appearance.fonts)
  })
})

describe('SettingsTools direct-config fast-path, high-risk confirmation, and bot_work refusal', () => {
  const caller = { sessionId: 'bot-main-1', agentId: 'codex' as const, project: '/bot-space' }

  function makeBotSettingsTools(options: {
    directAccess: boolean
    tier?: AccessTier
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
        ...(patch.cloud ? { cloud: { ...file.cloud, ...patch.cloud } } : {}),
        ...(patch.proxy ? { proxy: patch.proxy } : {}),
        ...(patch.startedSessions
          ? { startedSessions: { ...file.startedSessions, ...patch.startedSessions } }
          : {}),
        ...(patch.bots ? { bots: { ...file.bots, ...patch.bots } } : {}),
        ...(patch.remote?.direct
          ? {
              remote: {
                ...file.remote,
                direct: { ...file.remote.direct, ...patch.remote.direct },
              },
            }
          : {}),
        ...(patch.disabledAgents ? { disabledAgents: patch.disabledAgents } : {}),
        ...(patch.mcp?.kettu?.off
          ? { mcp: { ...file.mcp, kettu: { ...file.mcp.kettu, off: patch.mcp.kettu.off } } }
          : {}),
        ...(patch.agentProxies
          ? {
              agentProxies: {
                ...file.agentProxies,
                ...Object.fromEntries(
                  Object.entries(patch.agentProxies).filter(([, value]) => value !== null),
                ),
              },
            }
          : {}),
        ...(patch.browser ? { browser: { ...file.browser, ...patch.browser } } : {}),
      }
      return { file: structuredClone(file), facts: {}, desktop: true }
    })
    const setMemorySpy = vi.fn(async () => {})
    const deps: SettingsToolsDeps = {
      platform: 'darwin',
      read: async () => ({ file: structuredClone(file), facts: {}, desktop: true }),
      apply: applySpy,
      setPluginSetting: vi.fn(async () => {}),
      setMemorySetting: setMemorySpy,
      local: async () => ({
        agents: [
          { id: 'codex', name: 'Codex', harnessId: 'codex' },
          { id: 'pi', name: 'Pi', harnessId: 'pi' },
        ],
        harnesses: [
          { id: 'codex', name: 'Codex' },
          { id: 'pi', name: 'Pi' },
        ],
        modes: {
          codex: [
            { value: 'read-only', name: 'Read only' },
            { value: 'agent-full-access', name: 'Full access' },
          ],
        },
        plugins: [],
        memoryBackends: [
          {
            id: 'plugin:p0123456789ab:mem0',
            name: 'Mem0',
            layers: ['global', 'project', 'bot'],
          },
        ],
        facts: {
          'memory.defaultBackend': 'builtin',
          'memory.layerOverrides.global': null,
          'memory.layerOverrides.project': null,
          'memory.layerOverrides.bot': null,
        },
      }),
      directAccess: () => options.directAccess,
      gate: (_sessionId, action) => gateFor(options.tier ?? 'ask', action),
      isBotWork: options.isBotWork !== undefined ? () => options.isBotWork! : undefined,
      ask: askSpy,
      recorded: recordedSpy,
      settle: vi.fn(),
      open: () => true,
      words: (key) => key,
      english: (key) => key,
    }
    return {
      tools: new SettingsTools(deps),
      askSpy,
      recordedSpy,
      applySpy,
      setMemorySpy,
      readFile: () => file,
    }
  }

  it('applies ordinary settings directly with inline Undo when directAccess is true', async () => {
    const h = makeBotSettingsTools({ directAccess: true })
    const res = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'general.session-titles', value: false },
        { id: 'advanced.proxy', value: 'http://127.0.0.1:7890' },
        { id: 'agents.proxy:codex', value: 'direct' },
        { id: 'browser.proxy', value: 'direct' },
        { id: 'general.cloud', value: false },
        { id: 'agents.enabled:codex', value: false },
        { id: 'agents.kettu-mcp:codex', value: false },
        { id: 'remote.direct-port', value: 45678 },
        { id: 'agents.started-working', value: 12 },
        { id: 'agents.bots-max-concurrent', value: 10 },
      ],
    })
    expect(res.isError).not.toBe(true)
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.applySpy).toHaveBeenCalledTimes(1)
    expect(h.recordedSpy).toHaveBeenCalledTimes(1)
    expect(h.readFile().general.sessionTitles).toBe(false)
    expect(h.readFile().proxy).toMatchObject({ mode: 'custom', url: 'http://127.0.0.1:7890' })
    expect(h.readFile().cloud.enabled).toBe(false)
    expect(h.readFile().remote.direct.port).toBe(45678)
    expect(h.readFile().startedSessions.working).toBe(12)
    expect(h.readFile().bots.maxConcurrent).toBe(10)
  })

  it('still requires confirmation card for high-risk security boundary settings even when directAccess is true', async () => {
    const highRiskCases: Array<{ id: string; value: boolean | string }> = [
      { id: 'general.agent-passwords', value: true },
      { id: 'computer-use.enabled', value: true },
      { id: 'browser.default-engine', value: 'extension' },
      { id: 'browser.isolate-tabs', value: false },
      { id: 'agents.start-mode:codex', value: 'agent-full-access' },
      { id: 'agents.pi-permission-modes:pi', value: true },
      { id: 'remote.remote', value: true },
      { id: 'remote.direct', value: false },
      { id: 'remote.direct-web', value: true },
      { id: 'remote.discoverable', value: false },
      { id: 'remote.relay', value: false },
      { id: 'remote.own-relay', value: true },
      { id: 'about.source', value: 'github' },
      { id: 'memory.defaultBackend', value: 'plugin:p0123456789ab:mem0' },
      { id: 'memory.layerOverrides.global', value: 'plugin:p0123456789ab:mem0' },
      { id: 'memory.layerOverrides.project', value: 'plugin:p0123456789ab:mem0' },
      { id: 'memory.layerOverrides.bot', value: 'plugin:p0123456789ab:mem0' },
    ]
    for (const item of highRiskCases) {
      const h = makeBotSettingsTools({ directAccess: true, askDecision: 'keep' })
      const res = await h.tools.call(caller, CHANGE_SETTINGS, { changes: [item] })
      expect(h.askSpy, item.id).toHaveBeenCalledTimes(1)
      expect(h.applySpy, item.id).not.toHaveBeenCalled()
      expect(h.setMemorySpy, item.id).not.toHaveBeenCalled()
      expect(res.structuredContent, item.id).toMatchObject({ changed: false })
    }

    // Once user confirms on the card, setMemorySetting is called cleanly.
    const approved = makeBotSettingsTools({ directAccess: true, askDecision: 'change' })
    const okRes = await approved.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'memory.defaultBackend', value: 'plugin:p0123456789ab:mem0' }],
    })
    expect(approved.askSpy).toHaveBeenCalledTimes(1)
    expect(approved.setMemorySpy).toHaveBeenCalledWith(
      'memory.defaultBackend',
      'plugin:p0123456789ab:mem0',
    )
    expect(okRes.structuredContent).toMatchObject({ changed: true })
  })

  it('applies the high-risk security boundary settings directly in Auto with an Undo line', async () => {
    const rows: Array<{ id: string; value: boolean | string }> = [
      { id: 'general.agent-passwords', value: true },
      { id: 'computer-use.enabled', value: true },
      { id: 'agents.start-mode:codex', value: 'agent-full-access' },
      { id: 'remote.remote', value: true },
      { id: 'memory.defaultBackend', value: 'plugin:p0123456789ab:mem0' },
    ]
    for (const item of rows) {
      const h = makeBotSettingsTools({ directAccess: false, tier: 'auto', isBotWork: true })
      const res = await h.tools.call(caller, CHANGE_SETTINGS, { changes: [item] })
      expect(h.askSpy, item.id).not.toHaveBeenCalled()
      expect(h.recordedSpy, item.id).toHaveBeenCalledTimes(1)
      expect(res.structuredContent, item.id).toMatchObject({ changed: true })
    }
  })

  it('requires confirmation card for ordinary settings when directAccess is false', async () => {
    const h = makeBotSettingsTools({ directAccess: false, askDecision: 'keep' })
    const res = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'general.session-titles', value: false }],
    })
    expect(h.askSpy).toHaveBeenCalledTimes(1)
    expect(h.applySpy).not.toHaveBeenCalled()
    expect(res.structuredContent).toMatchObject({ changed: false })
  })

  it('refuses change_settings from bot_work sessions without posting a settings card', async () => {
    const h = makeBotSettingsTools({ directAccess: true, isBotWork: true })
    const res = await h.tools.call({ sessionId: 'bot-work-1', project: '/repo' }, CHANGE_SETTINGS, {
      changes: [{ id: 'general.session-titles', value: false }],
    })
    expect(res.isError).toBe(true)
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.applySpy).not.toHaveBeenCalled()
    const first = res.content[0]
    expect(first && 'text' in first ? first.text : '').toMatch(/main conversation/i)
  })

  it('applies asksAlways settings directly in Full access even when directAccess is false or isBotWork is true', async () => {
    const h = makeBotSettingsTools({ directAccess: false, tier: 'full', isBotWork: true })
    const res = await h.tools.call({ sessionId: 'full-1', project: '/repo' }, CHANGE_SETTINGS, {
      changes: [{ id: 'memory.defaultBackend', value: 'plugin:p0123456789ab:mem0' }],
    })
    expect(res.isError).toBeUndefined()
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.setMemorySpy).toHaveBeenCalledWith(
      'memory.defaultBackend',
      'plugin:p0123456789ab:mem0',
    )
    expect(h.recordedSpy).toHaveBeenCalledTimes(1)
    expect(res.structuredContent).toMatchObject({ changed: true })
  })
})

describe('SettingsTools for a plugin, which asks nobody', () => {
  const plugin = {
    sessionId: 'plugin-caller:1:p0123456789ab',
    project: '',
    external: { starterId: 'plugin:p0123456789ab', label: 'Digest', transport: 'plugin' as const },
  }

  function setup(cloud = true, ceiling: ModeRank = 3) {
    const applied: SettingsPatch[] = []
    const read = async (): Promise<SettingsSnapshot> => ({
      file: structuredClone({
        ...DEFAULT_SETTINGS,
        cloud: { ...DEFAULT_SETTINGS.cloud, enabled: cloud },
      }),
      facts: {},
      desktop: true,
    })
    const tools = new SettingsTools({
      platform: 'darwin',
      read,
      apply: async (patch) => {
        applied.push(patch)
        return read()
      },
      setPluginSetting: vi.fn(async () => {}),
      pluginCeiling: async (pluginId, agentId) =>
        pluginId === 'p0123456789ab' && agentId === 'claude-code' ? ceiling : 1,
      local: async () => ({
        agents: [{ id: 'claude-code', name: 'Claude Code', harnessId: 'claude-code' }],
        harnesses: [],
        modes: {
          'claude-code': [
            { value: 'default', name: 'Ask' },
            { value: 'auto', name: 'Auto' },
            { value: 'bypassPermissions', name: 'Full access' },
          ],
        },
        plugins: [],
        facts: {},
      }),
      directAccess: () => false,
      gate: () => 'allow',
      ask: () => {
        throw new Error('A plugin has no session to ask in')
      },
      recorded: () => null,
      settle: () => {},
      open: () => false,
      words: (key) => key,
      english: (key) => key,
    })
    const change = async (id: string, value: unknown) => {
      const result = await tools.call(plugin, CHANGE_SETTINGS, { changes: [{ id, value }] })
      const [content] = result.content
      return { failed: result.isError === true, text: content?.type === 'text' ? content.text : '' }
    }
    return { tools, applied, change }
  }

  it('refuses every row that is closed to plugins, with the reason, and changes nothing', async () => {
    const { change, applied } = setup()
    for (const [id, value] of [
      ['remote.remote', true],
      ['remote.direct', true],
      ['remote.discoverable', true],
      ['remote.relay', false],
      ['general.strict-permissions', false],
      ['browser.isolate-tabs', false],
      ['browser.confirm-links', false],
      ['computer-use.enabled', true],
      ['general.cloud', false],
      ['about.source', 'github'],
    ] as const) {
      const { failed, text } = await change(id, value)
      expect(failed, id).toBe(true)
      expect(text, id).toContain('closed to plugins: it is the user’s own answer')
    }
    // The Marketplace's catalog, which says what is recalled, has a row while the cloud is off.
    const { text } = await setup(false).change('general.marketplace-catalog', false)
    expect(text).toContain('closed to plugins')
    // One closed row keeps the others of the call from changing.
    const both = await setup().tools.call(plugin, CHANGE_SETTINGS, {
      changes: [
        { id: 'general.session-titles', value: false },
        { id: 'remote.remote', value: true },
      ],
    })
    expect(both.isError).toBe(true)
    expect(applied).toEqual([])
  })

  it('takes a start mode up to Auto, and applies an open row without a card', async () => {
    const { change, applied } = setup()
    for (const mode of ['bypassPermissions', null]) {
      const { failed, text } = await change('agents.start-mode:claude-code', mode)
      expect(failed).toBe(true)
      expect(text).toContain('a mode no wider than Auto')
    }
    expect(applied).toEqual([])
    expect(await change('agents.start-mode:claude-code', 'auto')).toMatchObject({ failed: false })
    const { failed, text } = await change('agents.idle-compact', true)
    expect(failed).toBe(false)
    expect(text).not.toContain('thread')
    expect(applied).toEqual([
      { startModes: { 'claude-code': 'auto' } },
      { idleSessions: { compact: true } },
    ])
  })

  // "Same as my new sessions" follows the start mode, so a plugin could let itself go further.
  it('takes no start mode past what the user lets the plugin do, and none past Auto anyway', async () => {
    const row = 'agents.start-mode:claude-code'
    const asks = setup(true, 1)
    const { failed, text } = await asks.change(row, 'auto')
    expect(failed).toBe(true)
    expect(text).toContain('The user lets this plugin set modes up to "ask"')
    expect(asks.applied).toEqual([])
    expect(await asks.change(row, 'default')).toMatchObject({ failed: false })

    const full = setup(true, 4)
    expect((await full.change(row, 'bypassPermissions')).text).toContain('no wider than Auto')
    expect(full.applied).toEqual([])
  })

  it('lists the closed rows as ones it cannot change, and only to a plugin', async () => {
    const { tools } = setup()
    type Found = { id: string; change: string; access: string; values?: { value: unknown }[] }
    const list = async (caller: Parameters<SettingsTools['call']>[0]) => {
      const { structuredContent } = await tools.call(caller, FIND_SETTINGS, {})
      return new Map((structuredContent as { rows: Found[] }).rows.map((row) => [row.id, row]))
    }
    const found = await list(plugin)
    expect(found.get('remote.remote')).toMatchObject({
      change: 'no',
      access: expect.stringContaining('closed to plugins'),
    })
    expect(found.get('general.session-titles')).toMatchObject({ change: 'yes' })
    expect(found.get('agents.start-mode:claude-code')).toMatchObject({
      change: 'yes',
      values: [{ value: 'default' }, { value: 'auto' }],
    })
    const session = await list({ sessionId: 's1', project: '/project' })
    expect(session.get('remote.remote')).toMatchObject({ change: 'asks' })
    expect(session.get('agents.start-mode:claude-code')!.values).toHaveLength(4)
  })

  it('exposes Antigravity threshold auto-compact and idle-compact policy controls for change_settings', async () => {
    const applied: SettingsPatch[] = []
    let file = structuredClone(DEFAULT_SETTINGS)
    const snapshot = (): SettingsSnapshot => ({
      file: structuredClone(file),
      facts: {},
      desktop: true,
    })
    const tools = new SettingsTools({
      platform: 'darwin',
      read: async () => snapshot(),
      apply: async (patch) => {
        applied.push(patch)
        file = mergeSettings(file, patch)
        return snapshot()
      },
      setPluginSetting: vi.fn(async () => {}),
      local: async () => ({
        agents: [
          { id: 'antigravity', name: 'Google Antigravity', harnessId: 'antigravity' },
          { id: 'claude-code', name: 'Claude Code', harnessId: 'claude-code' },
        ],
        harnesses: [
          { id: 'antigravity', name: 'Google Antigravity' },
          { id: 'claude-code', name: 'Claude Code' },
        ],
        modes: {},
        plugins: [],
        facts: {},
      }),
      directAccess: () => true,
      ask: () => ({ entryId: 'ask-1', answer: Promise.resolve({ decision: 'change' }) }),
      recorded: () => 'rec-1',
      settle: () => {},
      open: () => true,
      words: (key) => key,
      english: (key) => key,
    })
    const caller = { sessionId: 's1', project: '/project' }
    const res = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'agents.antigravity-auto-compact:antigravity', value: 75 },
        { id: 'agents.idle-compact-min-percent', value: 70 },
        { id: 'agents.idle-compact-lead-minutes', value: 10 },
        { id: 'agents.idle-compact-short-cache', value: true },
      ],
    })
    expect(res.isError).toBeUndefined()
    expect(applied).toEqual([
      {
        agents: { antigravity: { autoCompactThreshold: 75 } },
        idleSessions: {
          compactMinPercent: 70,
          compactLeadMinutes: 10,
          compactShortCache: true,
        },
      },
    ])
    const offRes = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.antigravity-auto-compact:antigravity', value: false }],
    })
    expect(offRes.isError).toBeUndefined()
    expect(file.agents.antigravity?.autoCompactThreshold).toBeUndefined()
  })

  it('resolves sidebar-arrangement choices to strings (#13362)', async () => {
    const readKey = (catalog: object) => (key: string) => {
      const value = key
        .split('.')
        .reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], catalog)
      if (value !== null && typeof value === 'object') {
        throw new Error(`key '${key}' returned an object instead of string.`)
      }
      return typeof value === 'string' ? value : key
    }
    expect(() => readKey(enSettings)('appearance.sidebarArrangement.byHost')).toThrow('object')
    expect(() => readKey(zhSettings)('appearance.sidebarArrangement.flat')).toThrow('object')
    for (const [catalog, expected] of [
      [enSettings, ['By computer', 'Flat']],
      [zhSettings, ['按电脑', '平铺']],
    ] as const) {
      const { tools } = makeTools({}, { words: readKey(catalog), english: readKey(enSettings) })
      const res = await tools.call({ sessionId: 's1', project: '/project' }, FIND_SETTINGS, {
        query: 'sidebar arrangement',
      })
      expect(res.isError).not.toBe(true)
      const { rows } = res.structuredContent as {
        rows: { id: string; valueText?: string; values?: { label: string }[] }[]
      }
      const row = rows.find((item) => item.id === 'appearance.sidebar-arrangement')
      expect(row?.valueText).toBe(expected[0])
      expect(row?.values?.map((option) => option.label)).toEqual(expected)
    }
  })
})

describe('SettingsTools agents.at-limit failover chain preservation (#13373)', () => {
  const caller = { sessionId: 's1', project: '/project' }
  const localAgents = [
    { id: 'codex', name: 'Codex', harnessId: 'codex' },
    { id: 'codex~2', name: 'Codex 2', harnessId: 'codex' },
    { id: 'claude-code', name: 'Claude Code', harnessId: 'claude-code' },
  ] as const

  function makeAtLimitTools(
    directAccess: boolean,
    initial: Partial<SettingsFile> = {},
    agents: Awaited<ReturnType<SettingsToolsDeps['local']>>['agents'] = [...localAgents],
  ) {
    let file: SettingsFile = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...initial,
      general: { ...DEFAULT_SETTINGS.general, ...initial.general },
    }
    const recorded: SettingChangeItem[] = []
    const applySpy = vi.fn(async (patch: SettingsPatch) => {
      file = mergeSettings(file, patch)
      return snapshot()
    })
    const snapshot = (): SettingsSnapshot => ({
      file: structuredClone(file),
      facts: {},
      desktop: true,
    })
    const tools = new SettingsTools({
      platform: 'linux',
      read: async () => snapshot(),
      apply: applySpy,
      setPluginSetting: vi.fn(async () => {}),
      local: async () => ({
        agents,
        harnesses: [
          { id: 'codex', name: 'Codex' },
          { id: 'claude-code', name: 'Claude Code' },
        ],
        modes: {},
        plugins: [],
        facts: {},
      }),
      directAccess: () => directAccess,
      ask: (_sessionId, { items }) => {
        recorded.push(...items)
        return { entryId: 'ask-1', answer: Promise.resolve({ decision: 'change' }) }
      },
      recorded: (_sessionId, items) => {
        recorded.push(...items)
        return 'rec-1'
      },
      settle: () => {},
      open: () => true,
      words: (key) => key,
      english: (key) => key,
    })
    return {
      tools,
      recorded,
      applySpy,
      file: () => file,
      setFile: (next: SettingsFile) => {
        file = next
      },
    }
  }

  it('preserves existing failover chains and avoids writing empty swap rules', async () => {
    const h = makeAtLimitTools(true, {
      agentOrder: ['pi'],
      general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: true },
    })

    const liveCtx = {
      platform: 'linux' as const,
      desktop: true,
      cloud: false,
      agents: [...localAgents],
      harnesses: [
        { id: 'codex' as const, name: 'Codex' },
        { id: 'claude-code' as const, name: 'Claude Code' },
      ],
      modes: {},
      plugins: [],
    }
    // Without ctx, stale agentOrder ['pi'] has no same-harness peer, so legacy mode is wait.
    expect(CATALOG['agents.at-limit'].patch?.('wait', h.file(), 'codex')).toEqual({})
    expect(() => CATALOG['agents.at-limit'].patch?.('swap', h.file(), 'codex')).toThrow()
    // With ctx exposing live codex~2, legacy mode is swap and patch returns {} instead of to: [].
    expect(CATALOG['agents.at-limit'].patch?.('swap', h.file(), 'codex', liveCtx)).toEqual({})
    expect(h.file().atLimit.codex).toBeUndefined()

    // Switching away from legacy swap records wait; switching back clears the empty rule so
    // legacy fallback stays active instead of pinning an explicit chain or writing to: [].
    await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'wait' }],
    })
    expect(h.file().atLimit.codex).toEqual({ mode: 'wait', to: [] })
    await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(h.file().atLimit.codex).toBeUndefined()
    expect(
      resolveAtLimitRule({
        agentId: 'codex',
        atLimit: h.file().atLimit,
        autoSwitchAccountOnLimit: true,
        agentOrder: ['codex', 'codex~2'],
      }),
    ).toEqual({
      mode: 'swap',
      to: [{ agent: 'codex~2' }],
      waitWhenAllExhausted: true,
      legacy: true,
    })

    // Existing custom chain stays intact across mode changes.
    h.setFile(
      mergeSettings(h.file(), {
        atLimit: { codex: { mode: 'swap', to: [{ agent: 'claude-code', model: 'opus' }] } },
      }),
    )
    await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'stop' }],
    })
    expect(h.file().atLimit.codex).toEqual({
      mode: 'stop',
      to: [{ agent: 'claude-code', model: 'opus' }],
    })

    // Unset agent with no enabled same-harness peer refuses swap instead of seeding a model-less
    // cross-harness step that fails at runtime with model_unavailable.
    const next = structuredClone(h.file())
    delete next.atLimit.codex
    next.general.autoSwitchAccountOnLimit = false
    next.disabledAgents = ['codex~2']
    h.setFile(next)
    const refused = await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(refused.isError).toBe(true)
    expect(h.file().atLimit.codex).toBeUndefined()

    // Core same-harness prefill branch: autoSwitchAccountOnLimit is false, codex has no rule,
    // codex~3 is disabled, and claude-code is cross-harness. Only enabled same-harness peers
    // are written, and the persisted h.file().atLimit feeds resolveAtLimitRule + takeover cleanly.
    const peerAgents = [
      { id: 'codex' as const, name: 'Codex', harnessId: 'codex' as const },
      { id: 'codex~2' as const, name: 'Codex 2', harnessId: 'codex' as const },
      { id: 'codex~3' as const, name: 'Codex 3', harnessId: 'codex' as const },
      { id: 'claude-code' as const, name: 'Claude Code', harnessId: 'claude-code' as const },
    ]
    const hSeed = makeAtLimitTools(
      true,
      {
        agentOrder: ['codex', 'codex~2', 'codex~3', 'claude-code'],
        disabledAgents: ['codex~3'],
        general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: false },
      },
      peerAgents,
    )
    const seededRes = await hSeed.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(seededRes.isError).not.toBe(true)
    expect(hSeed.file().atLimit.codex).toEqual({ mode: 'swap', to: [{ agent: 'codex~2' }] })

    // Existing empty wait rule also prefills enabled same-harness peers when switching to swap.
    const hEmptyWait = makeAtLimitTools(
      true,
      {
        agentOrder: ['codex', 'codex~3', 'codex~2', 'claude-code'],
        atLimit: { codex: { mode: 'wait', to: [] } },
        general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: false },
      },
      peerAgents,
    )
    const orderedRes = await hEmptyWait.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(orderedRes.isError).not.toBe(true)
    expect(hEmptyWait.file().atLimit.codex).toEqual({
      mode: 'swap',
      to: [{ agent: 'codex~3' }, { agent: 'codex~2' }],
    })

    // End-to-end verification: use the actual persisted hSeed.file().atLimit (not a hardcoded rule).
    const modelOption = {
      id: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      value: 'gpt-5',
      choices: [{ value: 'gpt-5', name: 'GPT-5', modelId: 'gpt-5' }],
    }
    const seededRule = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: hSeed.file().atLimit,
      agentOrder: ['codex', 'codex~2', 'codex~3', 'claude-code'],
    })
    const takeover = chooseAtLimitTakeover({
      home: { agentId: 'codex', model: 'gpt-5' },
      currentAgentId: 'codex',
      rule: seededRule,
      homeConfig: [modelOption],
      candidates: [
        { id: 'codex', name: 'Codex', state: 'ready', config: [modelOption] },
        { id: 'codex~2', name: 'Codex 2', state: 'ready', config: [modelOption] },
        { id: 'codex~3', name: 'Codex 3', state: 'ready', config: [modelOption] },
        { id: 'claude-code', name: 'Claude Code', state: 'ready', config: [] },
      ],
      now: 1,
    })
    expect(takeover.target?.agentId).toBe('codex~2')
    expect(takeover.skipped).toEqual([])
  })

  it('aligns legacy mode with resolveAtLimitRule and avoids empty swap rules (Triggers A & B)', async () => {
    const ctx = {
      platform: 'linux' as const,
      desktop: true,
      cloud: false,
      agents: [...localAgents],
      harnesses: [
        { id: 'codex' as const, name: 'Codex' },
        { id: 'claude-code' as const, name: 'Claude Code' },
      ],
      modes: {},
      plugins: [],
    }

    // Trigger A (registered-but-disabled peer): matches runtime ruleFor (swap), writes wait
    // override cleanly, and clears it back to undefined on swap instead of throwing or writing [].
    const hDisabled = makeAtLimitTools(true, {
      agentOrder: ['codex', 'codex~2', 'claude-code'],
      disabledAgents: ['codex~2'],
      general: {
        ...DEFAULT_SETTINGS.general,
        autoSwitchAccountOnLimit: true,
        continueAfterLimit: true,
      },
    })
    const expectedDisabled = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: hDisabled.file().atLimit,
      autoSwitchAccountOnLimit: true,
      continueAfterLimit: true,
      agentOrder: ['codex', 'codex~2', 'claude-code'],
    })
    expect(expectedDisabled.mode).toBe('swap')
    expect(CATALOG['agents.at-limit'].get?.(hDisabled.file(), 'codex', ctx)).toBe('swap')
    const found = await hDisabled.tools.call(caller, FIND_SETTINGS, {
      query: 'agents.atLimit.name',
    })
    expect(found.isError).not.toBe(true)
    const foundRows = (found.structuredContent as { rows: { id: string; value: unknown }[] }).rows
    expect(foundRows.find((row) => row.id === 'agents.at-limit:codex')?.value).toBe('swap')
    const setWait = await hDisabled.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'wait' }],
    })
    expect(setWait.isError).not.toBe(true)
    expect(hDisabled.file().atLimit.codex).toEqual({ mode: 'wait', to: [] })
    const backToSwap = await hDisabled.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(backToSwap.isError).not.toBe(true)
    expect(hDisabled.file().atLimit.codex).toBeUndefined()
    const foundAfter = await hDisabled.tools.call(caller, FIND_SETTINGS, {
      query: 'agents.atLimit.name',
    })
    const afterRows = (foundAfter.structuredContent as { rows: { id: string; value: unknown }[] })
      .rows
    expect(afterRows.find((row) => row.id === 'agents.at-limit:codex')?.value).toBe('swap')

    // Hidden default agent matches runtime orderedAgentIds, while added peers remain visible.
    const hiddenFile = structuredClone(hDisabled.file())
    hiddenFile.disabledAgents = []
    hiddenFile.agents = { codex: { hidden: true } }
    delete hiddenFile.atLimit.codex
    expect(CATALOG['agents.at-limit'].get?.(hiddenFile, 'codex~2', ctx)).toBe('wait')
    expect(CATALOG['agents.at-limit'].get?.(hiddenFile, 'codex', ctx)).toBe('swap')

    // Trigger A (0 registered same-harness peers): only cross-harness claude-code is registered.
    const noPeerAgents = localAgents.filter((agent) => agent.id !== 'codex~2')
    const noPeerCtx = { ...ctx, agents: noPeerAgents }
    const hA = makeAtLimitTools(
      true,
      {
        agentOrder: ['codex', 'claude-code'],
        general: {
          ...DEFAULT_SETTINGS.general,
          autoSwitchAccountOnLimit: true,
          continueAfterLimit: true,
        },
      },
      noPeerAgents,
    )
    const expectedA = resolveAtLimitRule({
      agentId: 'codex',
      atLimit: hA.file().atLimit,
      autoSwitchAccountOnLimit: true,
      continueAfterLimit: true,
      agentOrder: ['codex', 'claude-code'],
    })
    expect(expectedA.mode).toBe('wait')
    expect(CATALOG['agents.at-limit'].get?.(hA.file(), 'codex', noPeerCtx)).toBe('wait')
    expect(CATALOG['agents.at-limit'].patch?.('wait', hA.file(), 'codex', noPeerCtx)).toEqual({})
    expect(() =>
      CATALOG['agents.at-limit'].patch?.('swap', hA.file(), 'codex', noPeerCtx),
    ).toThrow()

    await hA.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'stop' }],
    })
    expect(hA.file().atLimit.codex).toEqual({ mode: 'stop', to: [] })
    await hA.tools.undo(hA.recorded)
    expect(hA.file().atLimit.codex).toBeUndefined()

    const stopFile = structuredClone(hA.file())
    stopFile.general.continueAfterLimit = false
    expect(CATALOG['agents.at-limit'].get?.(stopFile, 'codex', noPeerCtx)).toBe('stop')
    expect(
      resolveAtLimitRule({
        agentId: 'codex',
        autoSwitchAccountOnLimit: true,
        continueAfterLimit: false,
        agentOrder: ['codex', 'claude-code'],
      }).mode,
    ).toBe('stop')

    // Trigger B: autoSwitchAccountOnLimit is on with only one enabled agent.
    const soloAgents = [{ id: 'codex' as const, name: 'Codex', harnessId: 'codex' as const }]
    const hB = makeAtLimitTools(
      true,
      {
        agentOrder: ['codex'],
        general: {
          ...DEFAULT_SETTINGS.general,
          autoSwitchAccountOnLimit: true,
          continueAfterLimit: true,
        },
      },
      soloAgents,
    )
    expect(
      CATALOG['agents.at-limit'].get?.(hB.file(), 'codex', { ...ctx, agents: soloAgents }),
    ).toBe('wait')
    await hB.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'stop' }],
    })
    await hB.tools.undo(hB.recorded)
    expect(hB.file().atLimit.codex).toBeUndefined()
    // Adding a peer later still picks up legacy fallback automatically.
    expect(
      resolveAtLimitRule({
        agentId: 'codex',
        atLimit: hB.file().atLimit,
        autoSwitchAccountOnLimit: true,
        agentOrder: ['codex', 'codex~2'],
      }),
    ).toEqual({
      mode: 'swap',
      to: [{ agent: 'codex~2' }],
      waitWhenAllExhausted: true,
      legacy: true,
    })

    // Existing empty wait rule refuses swap when no peer exists instead of storing { mode: 'swap', to: [] }.
    hB.setFile(mergeSettings(hB.file(), { atLimit: { codex: { mode: 'wait', to: [] } } }))
    const denied = await hB.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(denied.isError).toBe(true)
    expect(hB.file().atLimit.codex).toEqual({ mode: 'wait', to: [] })
  })

  it('handles partial snapshots, filters fake-agent without ctx, and skips empty apply', async () => {
    const partial = {
      atLimit: { codex: { mode: 'wait' } },
      general: { autoSwitchAccountOnLimit: true },
    } as unknown as SettingsFile
    expect(CATALOG['agents.at-limit'].get?.(partial, 'codex')).toBe('wait')
    expect(CATALOG['agents.at-limit'].patch?.('wait', partial, 'codex')).toEqual({
      atLimit: { codex: null },
    })

    const noCtxFile = {
      ...structuredClone(DEFAULT_SETTINGS),
      agentOrder: ['fake-agent', 'fake-agent~2'],
      general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: true },
    } as SettingsFile
    expect(CATALOG['agents.at-limit'].get?.(noCtxFile, 'fake-agent')).toBe('wait')
    expect(() => CATALOG['agents.at-limit'].patch?.('swap', noCtxFile, 'fake-agent')).toThrow()

    // Empty merged patch skips deps.apply when the state changed to match before approval applied.
    const h = makeAtLimitTools(false, {
      agentOrder: ['codex', 'codex~2'],
      general: {
        ...DEFAULT_SETTINGS.general,
        autoSwitchAccountOnLimit: false,
        continueAfterLimit: true,
      },
    })
    const staleEntry = structuredClone(h.file())
    const answerResolve: { fn?: () => void } = {}
    let markAskReady!: () => void
    const askReady = new Promise<void>((resolve) => {
      markAskReady = resolve
    })
    let readCount = 0
    const tools = new SettingsTools({
      platform: 'linux',
      read: async () => {
        readCount += 1
        if (readCount >= 2) {
          const matched = structuredClone(staleEntry)
          matched.general.autoSwitchAccountOnLimit = true
          return { file: matched, facts: {}, desktop: true }
        }
        return { file: structuredClone(staleEntry), facts: {}, desktop: true }
      },
      apply: h.applySpy,
      setPluginSetting: vi.fn(async () => {}),
      local: async () => ({
        agents: [...localAgents],
        harnesses: [
          { id: 'codex', name: 'Codex' },
          { id: 'claude-code', name: 'Claude Code' },
        ],
        modes: {},
        plugins: [],
        facts: {},
      }),
      directAccess: () => false,
      ask: () => {
        markAskReady()
        return {
          entryId: 'ask-empty',
          answer: new Promise((resolve) => {
            answerResolve.fn = () => resolve({ decision: 'change' })
          }),
        }
      },
      recorded: () => 'rec-empty',
      settle: () => {},
      open: () => true,
      words: (key) => key,
      english: (key) => key,
    })
    const pending = tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    await askReady
    answerResolve.fn?.()
    await pending
    expect(h.applySpy).not.toHaveBeenCalled()
  })

  it('forwards catalog context through approval (answered) and undo paths', async () => {
    const h = makeAtLimitTools(false, {
      agentOrder: [],
      general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: true },
    })

    // Approval path: legacy swap -> wait records wait; undo forwards ctx and clears back to unset.
    await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'wait' }],
    })
    expect(h.file().atLimit.codex).toEqual({ mode: 'wait', to: [] })
    await h.tools.undo(h.recorded)
    expect(h.file().atLimit.codex).toBeUndefined()

    // Approval path: wait with empty steps -> swap forwards ctx and clears back to unset (not []).
    h.setFile(mergeSettings(h.file(), { atLimit: { codex: { mode: 'wait', to: [] } } }))
    await h.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(h.file().atLimit.codex).toBeUndefined()
  })

  it('restores legacy swap state on undo without throwing or pinning an explicit chain', async () => {
    // 1. autoSwitchAccountOnLimit: true with codex~2 disabled and no own rule: wait -> undo
    // clears the empty override back to undefined and find_settings reports swap again.
    const hDisabledUndo = makeAtLimitTools(true, {
      agentOrder: ['codex', 'codex~2', 'claude-code'],
      disabledAgents: ['codex~2'],
      general: {
        ...DEFAULT_SETTINGS.general,
        autoSwitchAccountOnLimit: true,
        continueAfterLimit: true,
      },
    })
    const waitDisabled = await hDisabledUndo.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'wait' }],
    })
    expect(waitDisabled.isError).not.toBe(true)
    expect(hDisabledUndo.file().atLimit.codex).toEqual({ mode: 'wait', to: [] })
    await hDisabledUndo.tools.undo(hDisabledUndo.recorded)
    expect(hDisabledUndo.file().atLimit.codex).toBeUndefined()
    const foundDisabled = await hDisabledUndo.tools.call(caller, FIND_SETTINGS, {
      query: 'agents.atLimit.name',
    })
    const disabledRows = (
      foundDisabled.structuredContent as { rows: { id: string; value: unknown }[] }
    ).rows
    expect(disabledRows.find((row) => row.id === 'agents.at-limit:codex')?.value).toBe('swap')

    // 2. autoSwitchAccountOnLimit: true, continueAfterLimit: false, codex~2 enabled, no own rule:
    // wait -> undo clears back to undefined so legacy: true and waitWhenAllExhausted: false hold.
    const hNoWaitUndo = makeAtLimitTools(true, {
      agentOrder: ['codex', 'codex~2', 'claude-code'],
      general: {
        ...DEFAULT_SETTINGS.general,
        autoSwitchAccountOnLimit: true,
        continueAfterLimit: false,
      },
    })
    const waitNoContinue = await hNoWaitUndo.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'wait' }],
    })
    expect(waitNoContinue.isError).not.toBe(true)
    expect(hNoWaitUndo.file().atLimit.codex).toEqual({ mode: 'wait', to: [] })
    await hNoWaitUndo.tools.undo(hNoWaitUndo.recorded)
    expect(hNoWaitUndo.file().atLimit.codex).toBeUndefined()
    expect(
      resolveAtLimitRule({
        agentId: 'codex',
        atLimit: hNoWaitUndo.file().atLimit,
        autoSwitchAccountOnLimit: true,
        continueAfterLimit: false,
        agentOrder: ['codex', 'codex~2', 'claude-code'],
      }),
    ).toEqual({
      mode: 'swap',
      to: [{ agent: 'codex~2' }],
      waitWhenAllExhausted: false,
      legacy: true,
    })
    expect(
      resolveAtLimitRule({
        agentId: 'codex',
        atLimit: hNoWaitUndo.file().atLimit,
        autoSwitchAccountOnLimit: true,
        continueAfterLimit: false,
        agentOrder: ['codex', 'codex~2', 'codex~3'],
      }).to,
    ).toEqual([{ agent: 'codex~2' }, { agent: 'codex~3' }])
  })

  it('restores peer availability before rebuilding swap rules on undo and rejects unavailable final swaps', async () => {
    for (const changes of [
      [
        { id: 'agents.at-limit:codex', value: 'wait' },
        { id: 'agents.enabled:codex~2', value: false },
      ],
      [
        { id: 'agents.enabled:codex~2', value: false },
        { id: 'agents.at-limit:codex', value: 'wait' },
      ],
    ]) {
      const h = makeAtLimitTools(true, {
        agentOrder: ['codex', 'codex~2', 'claude-code'],
        general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: true },
      })
      const res = await h.tools.call(caller, CHANGE_SETTINGS, { changes })
      expect(res.isError).not.toBe(true)
      expect(h.file().disabledAgents).toEqual(['codex~2'])
      expect(h.file().atLimit.codex).toEqual({ mode: 'wait', to: [] })

      await h.tools.undo(h.recorded)
      expect(h.file().disabledAgents).toEqual([])
      expect(h.file().atLimit.codex).toBeUndefined()
    }

    // Same-batch swap + disabling the only same-harness peer must still be refused.
    const hFinal = makeAtLimitTools(true, {
      agentOrder: ['codex', 'codex~2', 'claude-code'],
      general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: false },
    })
    const denied = await hFinal.tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'agents.at-limit:codex', value: 'swap' },
        { id: 'agents.enabled:codex~2', value: false },
      ],
    })
    expect(denied.isError).toBe(true)
    expect(hFinal.file().disabledAgents).toEqual([])
    expect(hFinal.file().atLimit.codex).toBeUndefined()

    // With legacy !== 'swap', undoing only the wait change back to an empty swap rule after the
    // peer was disabled separately must still refuse instead of writing { mode: 'swap', to: [] }.
    const hSeparate = makeAtLimitTools(true, {
      agentOrder: ['codex', 'codex~2', 'claude-code'],
      atLimit: { codex: { mode: 'swap', to: [] } },
      general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: false },
    })
    await hSeparate.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'wait' }],
    })
    expect(hSeparate.file().atLimit.codex).toBeUndefined()
    hSeparate.setFile(mergeSettings(hSeparate.file(), { disabledAgents: ['codex~2'] }))
    await expect(hSeparate.tools.undo(hSeparate.recorded)).rejects.toThrow(
      'No enabled same-harness backup agent for codex.',
    )
    expect(hSeparate.file().atLimit.codex).toBeUndefined()

    // With autoSwitchAccountOnLimit: false, batch undo must re-enable codex~2 before rebuilding
    // codex's swap rule; without filePatches() sorting, the swap patch throws when codex~2 is off.
    for (const changes of [
      [
        { id: 'agents.at-limit:codex', value: 'wait' },
        { id: 'agents.enabled:codex~2', value: false },
      ],
      [
        { id: 'agents.enabled:codex~2', value: false },
        { id: 'agents.at-limit:codex', value: 'wait' },
      ],
    ]) {
      const hBatchUndo = makeAtLimitTools(true, {
        agentOrder: ['codex', 'codex~2', 'claude-code'],
        atLimit: { codex: { mode: 'swap', to: [] } },
        general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: false },
      })
      const batchRes = await hBatchUndo.tools.call(caller, CHANGE_SETTINGS, { changes })
      expect(batchRes.isError).not.toBe(true)
      expect(hBatchUndo.file().disabledAgents).toEqual(['codex~2'])
      expect(hBatchUndo.file().atLimit.codex).toBeUndefined()

      await hBatchUndo.tools.undo(hBatchUndo.recorded)
      expect(hBatchUndo.file().disabledAgents).toEqual([])
      expect(hBatchUndo.file().atLimit.codex).toEqual({
        mode: 'swap',
        to: [{ agent: 'codex~2' }],
      })
    }

    // Same-batch enabling codex~2 and setting codex to swap must succeed because filePatches()
    // applies non-at-limit changes first.
    const hBatchEnable = makeAtLimitTools(true, {
      agentOrder: ['codex', 'codex~2', 'claude-code'],
      disabledAgents: ['codex~2'],
      general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: false },
    })
    const enableRes = await hBatchEnable.tools.call(caller, CHANGE_SETTINGS, {
      changes: [
        { id: 'agents.at-limit:codex', value: 'swap' },
        { id: 'agents.enabled:codex~2', value: true },
      ],
    })
    expect(enableRes.isError).not.toBe(true)
    expect(hBatchEnable.file().disabledAgents).toEqual([])
    expect(hBatchEnable.file().atLimit.codex).toEqual({
      mode: 'swap',
      to: [{ agent: 'codex~2' }],
    })
  })

  it('pre-validates before showing confirmation cards and keeps auto-prefilled chains on scalar undo', async () => {
    // directAccess: false with no enabled same-harness backup fails fast before calling ask().
    const askSpy = vi.fn(() => ({
      entryId: 'ask-never',
      answer: Promise.resolve({ decision: 'change' as const }),
    }))
    const initial: SettingsFile = {
      ...structuredClone(DEFAULT_SETTINGS),
      agentOrder: ['codex', 'codex~2', 'claude-code'],
      disabledAgents: ['codex~2'],
      general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: false },
    }
    const applySpy = vi.fn(async (patch: SettingsPatch) => ({
      file: mergeSettings(initial, patch),
      facts: {},
      desktop: true,
    }))
    const tools = new SettingsTools({
      platform: 'linux',
      read: async () => ({ file: structuredClone(initial), facts: {}, desktop: true }),
      apply: applySpy,
      setPluginSetting: vi.fn(async () => {}),
      local: async () => ({
        agents: [...localAgents],
        harnesses: [
          { id: 'codex', name: 'Codex' },
          { id: 'claude-code', name: 'Claude Code' },
        ],
        modes: {},
        plugins: [],
        facts: {},
      }),
      directAccess: () => false,
      ask: askSpy,
      recorded: () => 'rec-never',
      settle: () => {},
      open: () => true,
      words: (key) => key,
      english: (key) => key,
    })
    const fastFail = await tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(fastFail.isError).toBe(true)
    expect((fastFail.content[0] as { text: string }).text).toContain('Nothing was changed')
    expect(askSpy).not.toHaveBeenCalled()
    expect(applySpy).not.toHaveBeenCalled()

    // Intended scalar undo behavior after auto-prefill: under autoSwitchAccountOnLimit: false
    // with no initial rule, switching to swap prefills codex~2, and undoing the scalar mode
    // preserves the generated failover chain on the wait rule rather than discarding it.
    const hUndo = makeAtLimitTools(true, {
      agentOrder: ['codex', 'codex~2', 'claude-code'],
      general: { ...DEFAULT_SETTINGS.general, autoSwitchAccountOnLimit: false },
    })
    const swapped = await hUndo.tools.call(caller, CHANGE_SETTINGS, {
      changes: [{ id: 'agents.at-limit:codex', value: 'swap' }],
    })
    expect(swapped.isError).not.toBe(true)
    expect(hUndo.file().atLimit.codex).toEqual({ mode: 'swap', to: [{ agent: 'codex~2' }] })
    await hUndo.tools.undo(hUndo.recorded)
    expect(hUndo.file().atLimit.codex).toEqual({ mode: 'wait', to: [{ agent: 'codex~2' }] })
  })
})
