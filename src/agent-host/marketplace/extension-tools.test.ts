import { gateFor, type AccessTier } from '../permission-gates'
import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { HostThemeSummary } from '@shared/host-control'
import type { InstalledCard } from '@shared/market-cards'
import type { CommunityDirectory, CommunityItem, CommunityListing } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import type { BuiltinSkillInfo, CatalogSkill, MarketSkill } from '@shared/marketplace'
import type { InstalledKettuPlugin, PluginContents, PluginPlan } from '@shared/plugins'
import type {
  ExtensionChangeOutcome,
  ExtensionInstallPreview,
  ExtensionRestore,
} from '@shared/thread'
import {
  ExtensionStaleUndo,
  ExtensionTools,
  INSTALL_EXTENSION,
  LIST_EXTENSIONS,
  SEARCH_MARKETPLACE,
  SWITCH_EXTENSION,
  type ExtensionAnswer,
  type ExtensionAsk,
  type ExtensionToolsDeps,
} from './extension-tools'
import { CardStaleError } from '../reply-cards/store'
import type { AgentCall } from '../workflow/agent-approval'

const CALLER = { sessionId: 'sess-1', project: '/repo' }

function makeContents(overrides: Partial<PluginContents> = {}): PluginContents {
  return {
    name: 'demo-plugin',
    title: 'Demo Plugin',
    description: 'A demo plugin',
    version: '1.0.0',
    author: 'Kettu Labs',
    homepage: null,
    repository: null,
    license: 'MIT',
    titles: {},
    descriptions: {},
    kettu: null,
    icon: null,
    skills: [],
    servers: [],
    commands: [],
    roles: [],
    workflows: [],
    themes: [],
    templates: [],
    script: null,
    permissions: [],
    events: [],
    settings: [],
    tools: [],
    views: [],
    mentions: [],
    links: [],
    hooks: false,
    warnings: [],
    ...overrides,
  }
}

function makeListing(overrides: Partial<MarketListing> = {}): MarketListing {
  return {
    id: 'abcdefgh23',
    handle: 'kettu-labs',
    slug: 'demo-plugin',
    name: 'Demo Plugin',
    kind: 'agent-plugin',
    description: 'Official demo plugin',
    visibility: 'public',
    official: true,
    mine: false,
    version: '1.0.0',
    versions: ['1.0.0'],
    installs: 42,
    updatedAt: '2026-12-14T00:00:00Z',
    ...overrides,
  }
}

function makeInstalledPlugin(overrides: Partial<InstalledKettuPlugin> = {}): InstalledKettuPlugin {
  return {
    id: 'p111111111111',
    source: { kind: 'kettu', id: 'abcdefgh23' },
    development: false,
    enabled: true,
    installedAt: 1_000,
    updatedAt: 1_000,
    revision: '1.0.0',
    origin: '@kettu-labs/demo-plugin',
    contents: makeContents(),
    kept: { skills: [], servers: [], workflows: [] },
    previous: null,
    held: null,
    updateError: null,
    toolAgents: 'all',
    ...overrides,
  }
}

function makeInstalledCard(overrides: Partial<InstalledCard> = {}): InstalledCard {
  return {
    id: 'heatmap',
    ref: 'kettu-labs/heatmap',
    author: 'kettu-labs',
    version: '1.0.0',
    name: 'Heatmap',
    description: 'Activity heatmap card',
    use: 'shows daily activity on a calendar grid',
    columns: ['Date', 'Count'],
    source: {
      kind: 'marketplace',
      listingId: 'cardlist23',
      handle: 'kettu-labs',
      slug: 'heatmap',
      version: '1.0.0',
    },
    sample: 'title: Activity\n| Date | Count |\n|---|---|\n| 2026-01-01 | 4 |',
    enabled: true,
    installedAt: 1_000,
    ...overrides,
  }
}

function makeAgent(id: 'claude-code' | 'codex' | 'pi', name: string): AgentStatus {
  return {
    id,
    name,
    harnessId: id,
    harnessName: name,
    installed: true,
    registered: true,
  } as unknown as AgentStatus
}

function createHarness(
  options: {
    directAccess?: boolean
    tier?: AccessTier
    isBotWork?: boolean
    plugins?: InstalledKettuPlugin[]
    skills?: MarketSkill[]
    builtinSkills?: BuiltinSkillInfo[]
    disabledBuiltin?: string[]
    themes?: HostThemeSummary[]
    chosenTheme?: string
    cards?: InstalledCard[]
    listings?: Record<string, CommunityListing>
    directory?: CommunityDirectory
    skillCatalog?: CatalogSkill[]
    inspectPlan?: (source: PluginPlan['source']) => PluginPlan
    previewLocalSkill?: ExtensionToolsDeps['previewLocalSkill']
    previewLocalCard?: ExtensionToolsDeps['previewLocalCard']
    decision?: ExtensionAnswer['decision']
    agents?: AgentStatus[]
  } = {},
) {
  const workflowCalls: { call: AgentCall; workflowIds: readonly string[] }[] = []
  let plugins = [...(options.plugins ?? [])]
  let skills = [...(options.skills ?? [])]
  let disabledBuiltin = [...(options.disabledBuiltin ?? [])]
  let themes: HostThemeSummary[] = [
    ...(options.themes ?? [{ id: 'kettu', name: 'Kettu', active: true, source: 'builtin' }]),
  ]
  let chosenTheme = options.chosenTheme ?? 'kettu'
  let cards: InstalledCard[] = [...(options.cards ?? [])]

  const recorded: {
    ask: ExtensionAsk
    outcome: ExtensionChangeOutcome
    restore: ExtensionRestore[]
  }[] = []
  const asked: {
    ask: ExtensionAsk
    settled?: {
      outcome: ExtensionChangeOutcome
      restore?: ExtensionRestore[]
      install?: ExtensionInstallPreview
    }
  }[] = []
  const discarded: string[] = []
  let nextPluginSeq = 1
  const plans = new Map<string, PluginPlan>()

  const deps: ExtensionToolsDeps = {
    searchCommunity: async () =>
      options.directory ?? {
        signedIn: true,
        items: [],
        next: null,
        yours: [],
        error: null,
      },
    getListing: async (id) => options.listings?.[id] ?? { state: 'gone' },
    skillCatalog: async () => ({
      catalog: options.skillCatalog ?? [],
      error: null,
    }),
    searchMcpCatalog: async () => ({ items: [], error: null }),
    mcpServers: () => [],
    listPlugins: async () => plugins.map((p) => ({ ...p })),
    inspectPlugin: async (source) => {
      const plan = options.inspectPlan
        ? options.inspectPlan(source)
        : {
            token: `tok-${nextPluginSeq++}`,
            source,
            contents: makeContents(),
            replaces: null,
            blocked: null,
            skipped: [],
          }
      plans.set(plan.token, plan)
      return plan
    },
    installPlugin: async (token) => {
      const plan = plans.get(token)
      if (!plan) throw new Error('Plan expired or discarded')
      plans.delete(token)
      const installed = makeInstalledPlugin({
        id: `p${String(nextPluginSeq++).padStart(12, '0')}`,
        source: plan.source,
        contents: plan.contents,
        kept: { skills: [], servers: [], workflows: plan.contents.workflows.map((w) => w.name) },
        installedAt: 2_000,
        updatedAt: 2_000,
      })
      plugins.push(installed)
      return installed
    },
    startPlugin: async () => 'started',
    pluginLogs: () => [],
    pluginView: async () => ({ ok: false, error: { code: 'not_found' } }),
    pluginAction: async () => ({ ok: false, error: { code: 'not_found' } }),
    discardPlugin: (token) => {
      discarded.push(token)
      plans.delete(token)
    },
    uninstallPlugin: async (id) => {
      plugins = plugins.filter((p) => p.id !== id)
    },
    setPluginEnabled: async (id, enabled) => {
      const target = plugins.find((p) => p.id === id)
      if (!target) throw new Error('Plugin not found')
      target.enabled = enabled
      target.updatedAt += 10
      return { ...target }
    },
    setPluginToolAgents: async (id, agents) => {
      const target = plugins.find((p) => p.id === id)
      if (!target) throw new Error('Plugin not found')
      target.toolAgents = agents === 'all' ? 'all' : [...agents]
      target.updatedAt += 10
      return { ...target }
    },
    listSkills: () => skills.map((s) => ({ ...s })),
    builtinSkills: () => options.builtinSkills ?? [],
    disabledBuiltinSkills: () => [...disabledBuiltin],
    previewLocalSkill:
      options.previewLocalSkill ??
      (async (folder) => ({
        path: folder,
        name: 'local-helper',
        description: 'Local helper skill',
        license: null,
        allowedTools: ['Bash'],
        skillMd: '# local-helper',
        files: [{ path: 'SKILL.md', size: 14 }],
        conflict: skills.find((s) => s.name === 'local-helper')
          ? {
              id: skills.find((s) => s.name === 'local-helper')!.id,
              name: 'local-helper',
              origin: '/existing',
              description: 'Existing',
              skillMd: '',
            }
          : null,
      })),
    releaseLocalSkill: async () => {},
    addSkill: async (source) => {
      if (source.kind === 'catalog') {
        const name = source.id.split(':')[1] ?? 'pdf'
        return {
          id: source.id,
          name,
          description: 'Catalog skill',
          source: 'catalog',
          origin: 'https://github.com/anthropics/skills',
          version: 'abc123',
          agents: 'all',
          on: true,
        }
      }
      if (source.kind === 'kettu') {
        return {
          id: `kettu:${source.id}`,
          name: 'market-skill',
          description: 'Marketplace skill',
          source: 'kettu',
          origin: '@kettu-labs/market-skill',
          version: '1.0.0',
          agents: 'all',
          on: true,
        }
      }
      if (source.kind === 'github') {
        return {
          id: 'github:acme/skills/my-skill',
          name: 'my-skill',
          description: 'GitHub skill',
          source: 'github',
          origin: 'https://github.com/acme/skills',
          version: 'main',
          agents: 'all',
          on: true,
        }
      }
      return {
        id: 'local:001',
        name: 'local-helper',
        description: 'Local helper skill',
        source: 'local',
        origin: source.path,
        version: null,
        agents: 'all',
        on: true,
      }
    },
    putSkills: async (put) => {
      for (const item of put) {
        const idx = skills.findIndex((s) => s.id === item.id)
        if (idx >= 0) skills[idx] = { ...item }
        else skills.push({ ...item })
      }
    },
    removeSkills: async (ids) => {
      const drop = new Set(ids)
      skills = skills.filter((s) => !drop.has(s.id))
    },
    setDisabledBuiltinSkills: async (names) => {
      disabledBuiltin = [...names]
    },
    listThemes: async () => ({
      chosen: chosenTheme,
      themes: themes.map((t) => ({ ...t, active: t.id === chosenTheme })),
    }),
    installMarketplaceTheme: async (listingId, use) => {
      const id = 'midnight-fox'
      themes = [
        ...themes.filter((t) => t.id !== id),
        {
          id,
          name: 'Midnight Fox',
          active: use,
          source: 'marketplace',
          listingId,
          handle: 'kettu-labs',
          official: true,
        },
      ]
      if (use) chosenTheme = id
      return { result: { status: 'installed', id, ignored: [] }, chosen: chosenTheme }
    },
    removeTheme: async (id) => {
      const before = themes.length
      themes = themes.filter((t) => t.id !== id)
      return themes.length < before
    },
    setActiveTheme: async (id) => {
      chosenTheme = id
    },
    listCards: async () => cards.map((c) => ({ ...c })),
    previewLocalCard:
      options.previewLocalCard ??
      (async () => ({
        ok: true,
        manifest: {
          format: 1,
          id: 'local-gantt',
          version: '1.0.0',
          name: 'Local Gantt',
          description: 'Local timeline card',
          use: 'plans tasks with dates',
          columns: ['Task', 'Start', 'End'],
        },
      })),
    installMarketplaceCard: async (listingId) => {
      const found = options.listings?.[listingId]
      const listing = found?.state === 'listed' ? found.listing : null
      const slug = listing?.slug ?? 'heatmap'
      const handle = listing?.handle ?? 'kettu-labs'
      const installed = makeInstalledCard({
        id: slug,
        ref: `${handle}/${slug}`,
        author: handle,
        name: listing?.name ?? 'Heatmap',
        description: listing?.description ?? 'Activity heatmap card',
        use: listing?.card?.use ?? 'shows daily activity on a calendar grid',
        columns: listing?.card?.columns ?? ['Date', 'Count'],
        source: {
          kind: 'marketplace',
          listingId,
          handle,
          slug,
          version: listing?.version ?? '1.0.0',
        },
        installedAt: 2_000,
      })
      cards = [...cards.filter((c) => c.ref !== installed.ref), installed]
      return { ...installed }
    },
    installLocalCard: async (folder) => {
      const installed = makeInstalledCard({
        id: 'local-gantt',
        ref: 'me/local-gantt',
        author: 'me',
        name: 'Local Gantt',
        description: 'Local timeline card',
        use: 'plans tasks with dates',
        columns: ['Task', 'Start', 'End'],
        source: { kind: 'local', path: folder },
        folder,
        installedAt: 2_100,
      })
      cards = [...cards.filter((c) => c.ref !== installed.ref), installed]
      return { ...installed }
    },
    installGithubCard: async (url) => {
      const installed = makeInstalledCard({
        id: 'gh-heatmap',
        ref: 'me/gh-heatmap',
        author: 'me',
        name: 'GH Heatmap',
        description: 'GitHub heatmap card',
        use: 'shows daily activity on a calendar grid',
        columns: ['Date', 'Count'],
        source: { kind: 'github', url },
        installedAt: 2_200,
      })
      cards = [...cards.filter((c) => c.ref !== installed.ref), installed]
      return { ...installed }
    },
    removeCard: async (ref, expected) => {
      if (expected) {
        const current = cards.find((c) => c.ref === ref)
        if (!current) throw new CardStaleError('The installed card is no longer present.')
        if (
          current.installedAt !== expected.installedAt ||
          (expected.enabled !== undefined && current.enabled !== expected.enabled)
        ) {
          throw new CardStaleError(
            `${current.name} was changed since it was installed, so nothing was undone.`,
          )
        }
      }
      cards = cards.filter((c) => c.ref !== ref)
    },
    setCardEnabled: async (ref, enabled, expected) => {
      const target = cards.find((c) => c.ref === ref)
      if (!target) {
        throw expected
          ? new CardStaleError('A card this change switched is no longer installed.')
          : new Error('Card not found')
      }
      if (
        expected &&
        (target.installedAt !== expected.installedAt ||
          (expected.enabled !== undefined && target.enabled !== expected.enabled))
      ) {
        throw new CardStaleError(`${target.name} was changed again since, so nothing was undone.`)
      }
      target.enabled = enabled
    },
    agents: () =>
      options.agents ?? [makeAgent('claude-code', 'Claude Code'), makeAgent('codex', 'Codex')],
    directAccess: () => options.directAccess ?? true,
    gate: (_sessionId, action) => gateFor(options.tier ?? 'ask', action),
    fullAccess: () => options.tier === 'full',
    pluginChanges: async () => [],
    isBotWork: () => options.isBotWork ?? false,
    approvePluginWorkflows: async (call, workflowIds) => {
      workflowCalls.push({ call, workflowIds })
      return call.direct
        ? {
            approved: workflowIds.map((id) => ({
              id,
              name: id,
              version: '1.0.0',
              hash: 'a'.repeat(64),
            })),
            held: [],
          }
        : { approved: [], held: [] }
    },
    recorded: (_sid, ask, outcome, restore) => {
      recorded.push({ ask, outcome, restore })
      return `rec-${recorded.length}`
    },
    ask: (_sid, ask) => {
      const entry = { ask }
      asked.push(entry)
      const decision = options.decision ?? 'confirm'
      return {
        entryId: `ask-${asked.length}`,
        answer: Promise.resolve({ decision } as ExtensionAnswer),
      }
    },
    settle: (_sid, entryId, outcome, restore, install) => {
      const idx = Number(entryId.replace('ask-', '')) - 1
      if (asked[idx]) {
        asked[idx]!.settled = { outcome, restore, install }
      }
    },
  }

  return {
    tools: new ExtensionTools(deps),
    workflowCalls,
    recorded,
    asked,
    discarded,
    getPlugins: () => plugins,
    getSkills: () => skills,
    getDisabledBuiltin: () => disabledBuiltin,
    getThemes: () => ({ chosen: chosenTheme, themes }),
    getCards: () => cards,
  }
}

describe('ExtensionTools: search_marketplace & list_extensions', () => {
  it('merges community, built-in skill catalog, and MCP results with offline fallback', async () => {
    const pluginListingId = 'abcdefgh23'
    const h = createHarness({
      plugins: [makeInstalledPlugin()],
      directory: {
        signedIn: false,
        items: [],
        next: null,
        yours: [],
        error: 'Cloud services are off',
      },
      skillCatalog: [
        {
          id: 'anthropics/skills:pdf',
          name: 'pdf',
          description: 'Work with PDF files',
          publisher: 'Anthropic',
          official: true,
          trust: 'official',
          category: 'documents',
          repository: 'https://github.com/anthropics/skills',
          path: 'skills/pdf',
          version: 'abc',
          license: 'MIT',
          allowedTools: [],
        },
      ],
    })

    const res = await h.tools.call(CALLER, SEARCH_MARKETPLACE, { query: 'pdf', kind: 'skill' })
    expect(res.isError).toBeUndefined()
    const sc = res.structuredContent as { items: Array<Record<string, unknown>>; notes: string[] }
    expect(sc.items).toHaveLength(1)
    expect(sc.items[0]).toMatchObject({
      id: 'anthropics/skills:pdf',
      kind: 'skill',
      trust: 'official',
      installed: false,
      riskSummary: 'content-only',
    })
    expect(sc.notes[0]).toContain('Cloud services are off')

    // Also verify installed flag + riskSummary for community plugins & MCP hint
    const h2 = createHarness({
      plugins: [makeInstalledPlugin()],
      directory: {
        signedIn: true,
        items: [
          {
            id: pluginListingId,
            handle: 'kettu-labs',
            slug: 'demo-plugin',
            name: 'Demo Plugin',
            kind: 'agent-plugin',
            description: 'Demo',
            visibility: 'public',
            official: true,
            version: '1.0.0',
            installs: 10,
            updatedAt: '2026-12-14T00:00:00Z',
            runtimeTier: 2,
          },
          {
            id: 'bcdefghj24',
            handle: 'acme',
            slug: 'acme-mcp',
            name: 'Acme MCP',
            kind: 'mcp-server',
            description: 'Acme tools',
            visibility: 'public',
            official: false,
            version: '1.0.0',
            installs: 5,
            updatedAt: '2026-12-14T00:00:00Z',
          },
        ],
        next: null,
        yours: [],
        error: null,
      },
    })
    const res2 = await h2.tools.call(CALLER, SEARCH_MARKETPLACE, {})
    const sc2 = res2.structuredContent as { items: Array<Record<string, unknown>> }
    const plug = sc2.items.find((i) => i.id === pluginListingId)
    expect(plug).toMatchObject({
      installed: true,
      riskSummary: 'sandbox-script',
      trust: 'official',
    })
    const mcp = sc2.items.find((i) => i.kind === 'mcp')
    expect(mcp?.note).toContain('add_mcp_server')
  })

  it('tells what a Marketplace plugin says it runs, and never guesses content only', async () => {
    const said: [string, Partial<CommunityItem>, string][] = [
      ['script in adds', { adds: [{ label: 'script', items: [] }] }, 'sandbox-script'],
      ['tier 2', { runtimeTier: 2 }, 'sandbox-script'],
      [
        'script beside servers',
        { adds: ['servers', 'script'].map((label) => ({ label, items: ['x'] })) },
        'sandbox-script',
      ],
      [
        'script despite tier 1',
        { runtimeTier: 1, adds: [{ label: 'script', items: ['network'] }] },
        'sandbox-script',
      ],
      [
        'native in adds',
        { adds: ['script', 'native'].map((label) => ({ label, items: ['darwin arm64'] })) },
        'native-tier3',
      ],
      ['tier 3', { runtimeTier: 3 }, 'native-tier3'],
      ['servers', { adds: [{ label: 'servers', items: ['notes'] }] }, 'includes-mcp'],
      ['tier 1', { runtimeTier: 1 }, 'content-only'],
      ['nothing', {}, 'unknown'],
      ['skills alone', { adds: [{ label: 'skills', items: ['pdf'] }] }, 'unknown'],
    ]
    const h = createHarness({
      directory: {
        signedIn: false,
        items: said.map(([name, says], index) => ({
          id: `abcdefgh2${index}`,
          handle: 'made-up',
          slug: `plugin-${index}`,
          name,
          kind: 'agent-plugin',
          description: 'Made up',
          visibility: 'public',
          official: false,
          version: '1.0.0',
          installs: 1,
          updatedAt: '2026-12-14T00:00:00Z',
          ...says,
        })),
        next: null,
        yours: [],
        error: null,
      },
    })
    const res = await h.tools.call(CALLER, SEARCH_MARKETPLACE, { kind: 'plugin', limit: 30 })
    const { items } = res.structuredContent as {
      items: { title: string; riskSummary: string; note?: string }[]
    }
    expect(Object.fromEntries(items.map((item) => [item.title, item.riskSummary]))).toEqual(
      Object.fromEntries(said.map(([name, , risk]) => [name, risk])),
    )
    const text = (res.content[0] as { text: string }).text
    expect(text).toMatch(/nothing by .*\(plugin, community, unknown, not installed\)/)
    expect(text.match(/install card shows what it may do/g)).toHaveLength(2)
  })

  it('lists installed plugins, skills, and themes without exposing secret values', async () => {
    const plugin = makeInstalledPlugin({
      contents: makeContents({
        script: { entry: 'dist/index.js', api: 1 },
        settings: [
          { key: 'apiToken', type: 'secret', title: 'API Token', required: true },
          { key: 'endpoint', type: 'url', title: 'Endpoint', required: true },
        ],
      }),
      values: { endpoint: 'https://api.example.com' },
      secretsSet: [],
      held: {
        version: '2.0.0',
        revision: '2.0.0',
        script: false,
        permissions: ['sessions.content'],
        foundAt: 1_500,
      },
    })
    const h = createHarness({
      plugins: [plugin],
      skills: [
        {
          id: 'anthropics/skills:pdf',
          name: 'pdf',
          description: 'PDF skill',
          source: 'catalog',
          origin: 'https://github.com/anthropics/skills',
          version: 'abc',
          agents: ['claude-code'],
          on: true,
        },
      ],
      builtinSkills: [
        {
          name: 'kettu-marketplace',
          description: 'Marketplace skill',
          enabled: true,
          skillMd: '',
          files: [],
        },
      ],
    })

    const res = await h.tools.call(CALLER, LIST_EXTENSIONS, {})
    expect(res.isError).toBeUndefined()
    const sc = res.structuredContent as {
      plugins: Array<Record<string, unknown>>
      skills: Array<Record<string, unknown>>
      themes: Array<Record<string, unknown>>
    }
    expect(sc.plugins[0]).toMatchObject({
      id: plugin.id,
      runtimeTier: 2,
      status: 'needsSetup',
      needsSetup: ['apiToken'],
      hasHeldUpdate: true,
    })
    expect(JSON.stringify(res)).not.toContain('secret-value')
    expect(sc.skills).toHaveLength(2)
    expect(sc.themes).toHaveLength(1)
  })
})

describe('ExtensionTools: install_extension security matrix', () => {
  const PLUGIN_ID = 'abcdefgh23'
  const SKILL_ID = 'bcdefghj24'
  const THEME_ID = 'cdefghjk25'

  it('installs Marketplace theme directly + Undo when directAccess is true, and restores on Undo', async () => {
    const h = createHarness({
      directAccess: true,
      listings: {
        [THEME_ID]: {
          state: 'listed',
          listing: makeListing({
            id: THEME_ID,
            kind: 'theme',
            slug: 'midnight-fox',
            name: 'Midnight Fox',
          }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })

    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'theme', id: THEME_ID })
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(0)
    expect(h.recorded).toHaveLength(1)
    expect(h.getThemes().chosen).toBe('midnight-fox')

    // Undo restores previous theme and removes newly installed theme
    await h.tools.undo(h.recorded[0]!.restore)
    expect(h.getThemes().chosen).toBe('kettu')
    expect(h.getThemes().themes.some((t) => t.id === 'midnight-fox')).toBe(false)
  })

  it('installs trusted built-in catalog skill and Marketplace skill directly + Undo', async () => {
    const h = createHarness({
      directAccess: true,
      skillCatalog: [
        {
          id: 'anthropics/skills:pdf',
          name: 'pdf',
          description: 'PDF skill',
          publisher: 'Anthropic',
          official: true,
          trust: 'official',
          category: 'documents',
          repository: 'https://github.com/anthropics/skills',
          path: 'skills/pdf',
          version: 'abc',
          license: 'MIT',
          allowedTools: [],
        },
      ],
      listings: {
        [SKILL_ID]: {
          state: 'listed',
          listing: makeListing({
            id: SKILL_ID,
            kind: 'skill',
            slug: 'market-skill',
            name: 'Market Skill',
            official: true,
          }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })

    const res1 = await h.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'skill',
      id: 'anthropics/skills:pdf',
      agents: ['claude-code'],
    })
    expect(res1.isError).toBeUndefined()
    expect(h.asked).toHaveLength(0)
    expect(h.recorded).toHaveLength(1)
    expect(h.getSkills()[0]).toMatchObject({ id: 'anthropics/skills:pdf', agents: ['claude-code'] })

    const res2 = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'skill', id: SKILL_ID })
    expect(res2.isError).toBeUndefined()
    expect(h.asked).toHaveLength(0)
    expect(h.recorded).toHaveLength(2)

    await h.tools.undo(h.recorded[0]!.restore)
    expect(h.getSkills().some((s) => s.id === 'anthropics/skills:pdf')).toBe(false)
  })

  it('ALWAYS asks for a skill with allowed-tools or from the community', async () => {
    const catalogEntry = {
      id: 'anthropics/skills:git',
      name: 'git',
      description: 'Git skill',
      publisher: 'Anthropic',
      official: true,
      trust: 'official' as const,
      category: 'development' as const,
      repository: 'https://github.com/anthropics/skills',
      path: 'skills/git',
      version: 'abc',
      license: 'MIT',
      allowedTools: ['Bash(git:*)'],
    }
    const h = createHarness({
      directAccess: true,
      decision: 'decline',
      skillCatalog: [
        catalogEntry,
        {
          ...catalogEntry,
          id: 'someone/skills:notes',
          name: 'notes',
          official: false,
          trust: 'community',
          allowedTools: [],
        },
      ],
      listings: {
        [SKILL_ID]: {
          state: 'listed',
          listing: makeListing({
            id: SKILL_ID,
            kind: 'skill',
            slug: 'market-skill',
            name: 'Market Skill',
            official: false,
          }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })

    await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'skill', id: 'anthropics/skills:git' })
    expect(h.asked).toHaveLength(1)
    await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'skill', id: 'someone/skills:notes' })
    expect(h.asked).toHaveLength(2)
    await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'skill', id: SKILL_ID })
    expect(h.asked).toHaveLength(3)
    expect(h.recorded).toHaveLength(0)
    expect(h.getSkills()).toHaveLength(0)
  })

  it('ALWAYS pops confirmation card for external GitHub URL and local folder skills', async () => {
    const h = createHarness({ directAccess: true, decision: 'confirm' })
    const gh = await h.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'skill',
      source: 'https://github.com/acme/skills/tree/main/my-skill',
    })
    expect(gh.isError).toBeUndefined()
    expect(h.asked).toHaveLength(1)
    expect(h.recorded).toHaveLength(0)

    const local = await h.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'skill',
      source: '/tmp/my-local-skill',
    })
    expect(local.isError).toBeUndefined()
    expect(h.asked).toHaveLength(2)
    expect(h.recorded).toHaveLength(0)
  })

  it('adds no skill for a plugin that the user would be asked about', async () => {
    const h = createHarness({
      tier: 'full',
      listings: {
        [SKILL_ID]: {
          state: 'listed',
          listing: makeListing({ id: SKILL_ID, kind: 'skill', official: false }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })
    const plugin = { ...CALLER, sessionId: 'plugin-caller:1:p0123456789ab' }
    for (const from of [
      { source: 'https://github.com/acme/skills/tree/main/my-skill' },
      { source: '/tmp/my-local-skill' },
      { id: SKILL_ID },
    ]) {
      const input = { kind: 'skill', ...from }
      const refused = await h.tools.call(plugin, INSTALL_EXTENSION, input)
      expect(refused.isError, JSON.stringify(from)).toBe(true)
      expect(JSON.stringify(refused.content)).toContain('Only they add it')
    }
    expect(h.recorded).toHaveLength(0)
    expect(h.asked).toHaveLength(0)
  })

  it('takes a plugin for no other kind, which would get around its card', async () => {
    const h = createHarness({
      tier: 'full',
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })
    const plugin = { ...CALLER, sessionId: 'plugin-caller:1:p0123456789ab' }
    for (const caller of [CALLER, plugin]) {
      for (const kind of ['skill', 'theme']) {
        const refused = await h.tools.call(caller, INSTALL_EXTENSION, { kind, id: PLUGIN_ID })
        expect(refused.isError, kind).toBe(true)
        expect(JSON.stringify(refused.content)).toContain(`not a ${kind}`)
      }
    }
    expect(h.recorded).toHaveLength(0)
  })

  it('installs Tier 1 content-only Marketplace plugin directly + Undo', async () => {
    const h = createHarness({
      directAccess: true,
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID, official: false }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
      inspectPlan: (source) => ({
        token: 'tok-tier1',
        source,
        contents: makeContents({
          commands: [{ name: 'hello', description: 'hi', path: 'sh.kettu/commands/hello.md' }],
        }),
        replaces: null,
        blocked: null,
        skipped: [],
      }),
    })

    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'plugin', id: PLUGIN_ID })
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(0)
    expect(h.recorded).toHaveLength(1)
    expect(h.getPlugins()).toHaveLength(1)

    await h.tools.undo(h.recorded[0]!.restore)
    expect(h.getPlugins()).toHaveLength(0)
  })

  it.each(['full', 'auto'] as const)(
    'approves the workflows a plugin brings in %s and not in Ask',
    async (tier) => {
      const withWorkflow = (given: AccessTier) =>
        createHarness({
          directAccess: true,
          tier: given,
          listings: {
            [PLUGIN_ID]: {
              state: 'listed',
              listing: makeListing({ id: PLUGIN_ID, official: false }),
              server: null,
              bundle: null,
              icon: null,
            },
          },
          inspectPlan: (source) => ({
            token: 'tok-wf',
            source,
            contents: makeContents({
              workflows: [
                {
                  name: 'release',
                  description: 'Release',
                  path: 'sh.kettu/workflows/release.yaml',
                },
              ],
            }),
            replaces: null,
            blocked: null,
            skipped: [],
          }),
        })

      const full = withWorkflow(tier)
      const approved = await full.tools.call(CALLER, INSTALL_EXTENSION, {
        kind: 'plugin',
        id: PLUGIN_ID,
      })
      expect(full.workflowCalls).toEqual([
        { call: { sessionId: CALLER.sessionId, direct: true }, workflowIds: ['release'] },
      ])
      expect(JSON.stringify(approved.content)).toContain('Approved its workflows')

      const gated = withWorkflow('ask')
      const waiting = await gated.tools.call(CALLER, INSTALL_EXTENSION, {
        kind: 'plugin',
        id: PLUGIN_ID,
      })
      expect(gated.workflowCalls).toEqual([
        { call: { sessionId: CALLER.sessionId, direct: false }, workflowIds: ['release'] },
      ])
      expect(JSON.stringify(waiting.content)).toContain('wait for the user to approve them')
    },
  )

  it('ALWAYS asks for Tier 1 plugin containing MCP server and discards plan on decline', async () => {
    const h = createHarness({
      directAccess: true,
      decision: 'decline',
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID, official: true }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
      inspectPlan: (source) => ({
        token: 'tok-mcp',
        source,
        contents: makeContents({
          servers: [{ name: 'srv', type: 'stdio', runs: 'npx demo-mcp' }],
        }),
        replaces: null,
        blocked: null,
        skipped: [],
      }),
    })

    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'plugin', id: PLUGIN_ID })
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(1)
    expect(h.recorded).toHaveLength(0)
    expect(h.getPlugins()).toHaveLength(0)
    expect(h.discarded).toContain('tok-mcp')
  })

  it('ALWAYS asks for an official Tier 2 sandbox script plugin, even with only normal permissions', async () => {
    const h = createHarness({
      directAccess: true,
      decision: 'decline',
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID, official: true }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
      inspectPlan: (source) => ({
        token: 'tok-t2-normal',
        source,
        contents: makeContents({
          script: { entry: 'dist/index.js', api: 1 },
          permissions: ['sessions.summary', 'tools', 'network:api.linear.app'],
        }),
        replaces: null,
        blocked: null,
        skipped: [],
      }),
    })

    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'plugin', id: PLUGIN_ID })
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(1)
    expect(h.recorded).toHaveLength(0)
    expect(h.getPlugins()).toHaveLength(0)
    expect(h.discarded).toContain('tok-t2-normal')
  })

  it('ALWAYS asks for Official Tier 2 plugin with caution/high permission OR community Tier 2 script', async () => {
    // Official + high permission
    const hHigh = createHarness({
      directAccess: true,
      decision: 'decline',
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID, official: true }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
      inspectPlan: (source) => ({
        token: 'tok-t2-high',
        source,
        contents: makeContents({
          script: { entry: 'dist/index.js', api: 1 },
          permissions: ['sessions.summary', 'sessions.content'],
        }),
        replaces: null,
        blocked: null,
        skipped: [],
      }),
    })
    await hHigh.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'plugin', id: PLUGIN_ID })
    expect(hHigh.asked).toHaveLength(1)
    expect(hHigh.discarded).toContain('tok-t2-high')

    // Official + caution permission
    const hCaution = createHarness({
      directAccess: true,
      decision: 'decline',
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID, official: true }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
      inspectPlan: (source) => ({
        token: 'tok-t2-caution',
        source,
        contents: makeContents({
          script: { entry: 'dist/index.js', api: 1 },
          permissions: ['prompt.attach'],
        }),
        replaces: null,
        blocked: null,
        skipped: [],
      }),
    })
    await hCaution.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'plugin', id: PLUGIN_ID })
    expect(hCaution.asked).toHaveLength(1)
    expect(hCaution.discarded).toContain('tok-t2-caution')

    // Community + normal-only permissions -> STILL asks!
    const hComm = createHarness({
      directAccess: true,
      decision: 'decline',
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID, official: false }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
      inspectPlan: (source) => ({
        token: 'tok-t2-community',
        source,
        contents: makeContents({
          script: { entry: 'dist/index.js', api: 1 },
          permissions: ['sessions.summary'],
        }),
        replaces: null,
        blocked: null,
        skipped: [],
      }),
    })
    await hComm.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'plugin', id: PLUGIN_ID })
    expect(hComm.asked).toHaveLength(1)
    expect(hComm.discarded).toContain('tok-t2-community')
  })

  it('ALWAYS asks for Tier 3 native plugin and external plugin sources', async () => {
    const hNative = createHarness({
      directAccess: true,
      decision: 'decline',
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID, official: true }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
      inspectPlan: (source) => ({
        token: 'tok-t3',
        source,
        contents: makeContents({ native: true }),
        replaces: null,
        blocked: null,
        skipped: [],
      }),
    })
    await hNative.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'plugin', id: PLUGIN_ID })
    expect(hNative.asked).toHaveLength(1)
    expect(hNative.discarded).toContain('tok-t3')

    const hExt = createHarness({
      directAccess: true,
      decision: 'decline',
      inspectPlan: (source) => ({
        token: 'tok-gh',
        source,
        contents: makeContents(),
        replaces: null,
        blocked: null,
        skipped: [],
      }),
    })
    await hExt.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'plugin',
      source: 'https://github.com/acme/demo-plugin',
    })
    expect(hExt.asked).toHaveLength(1)
    expect(hExt.discarded).toContain('tok-gh')
  })

  it('refuses malformed percent-encoded GitHub URLs without throwing URIError', async () => {
    const inspectPlan = vi.fn()
    const previewLocalSkill = vi.fn()
    const h = createHarness({
      inspectPlan,
      previewLocalSkill,
    })

    for (const kind of ['plugin', 'skill'] as const) {
      const res = await h.tools.call(CALLER, INSTALL_EXTENSION, {
        kind,
        source: 'https://github.com/owner/repo/tree/main/%zz',
      })
      expect(res.isError).toBe(true)
      expect(res.content[0]?.type === 'text' ? res.content[0].text : '').not.toMatch(/URIError/i)
    }
    expect(inspectPlan).not.toHaveBeenCalled()
    expect(previewLocalSkill).not.toHaveBeenCalled()
  })

  it('matches catalog skills by displayed title as well as raw slug in search_marketplace', async () => {
    const h = createHarness({
      skillCatalog: [
        {
          id: 'anthropics/skills:canvas-design',
          name: 'canvas-design',
          description: 'Creates visual compositions.',
          publisher: 'Anthropic',
          official: true,
          trust: 'official',
          category: 'design',
          repository: 'https://github.com/anthropics/skills',
          path: 'skills/canvas-design',
          version: 'abc',
          license: 'MIT',
          allowedTools: [],
        },
      ],
    })
    const byTitle = await h.tools.call(CALLER, SEARCH_MARKETPLACE, {
      kind: 'skill',
      query: 'canvas design',
    })
    expect(byTitle.isError).toBeUndefined()
    expect(byTitle.content[0]?.type === 'text' ? byTitle.content[0].text : '').toContain(
      'canvas-design',
    )

    const bySlug = await h.tools.call(CALLER, SEARCH_MARKETPLACE, {
      kind: 'skill',
      query: 'canvas-design',
    })
    expect(bySlug.isError).toBeUndefined()
    expect(bySlug.content[0]?.type === 'text' ? bySlug.content[0].text : '').toContain(
      'canvas-design',
    )
  })

  it('forces confirmation card when directAccess is false (Strict permissions / read-only / plan)', async () => {
    const h = createHarness({
      directAccess: false,
      decision: 'confirm',
      listings: {
        [THEME_ID]: {
          state: 'listed',
          listing: makeListing({
            id: THEME_ID,
            kind: 'theme',
            slug: 'midnight-fox',
            name: 'Midnight Fox',
          }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })
    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'theme', id: THEME_ID })
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(1)
    expect(h.recorded).toHaveLength(0)
    expect(h.asked[0]!.settled?.outcome).toEqual({ kind: 'done' })
  })

  it('refuses install_extension and switch_extension from bot_work sessions', async () => {
    const h = createHarness({ directAccess: false, isBotWork: true })
    const r1 = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'theme', id: THEME_ID })
    expect(r1.isError).toBe(true)
    expect(h.asked).toHaveLength(0)

    const r2 = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'theme', id: 'kettu', use: true }],
    })
    expect(r2.isError).toBe(true)
    expect(h.asked).toHaveLength(0)
  })

  it('refuses idempotently when already installed and discards staged plugin plan', async () => {
    const h = createHarness({
      directAccess: true,
      listings: {
        [PLUGIN_ID]: {
          state: 'listed',
          listing: makeListing({ id: PLUGIN_ID, official: true }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
      inspectPlan: (source) => ({
        token: 'tok-dup',
        source,
        contents: makeContents(),
        replaces: 'p111111111111',
        blocked: null,
        skipped: [],
      }),
    })

    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'plugin', id: PLUGIN_ID })
    expect(res.isError).toBe(true)
    expect(h.discarded).toContain('tok-dup')
    expect(h.asked).toHaveLength(0)
    expect(h.recorded).toHaveLength(0)
  })

  it('asks before it loads a folder again, with nothing to undo', async () => {
    const h = createHarness({
      directAccess: true,
      decision: 'confirm',
      inspectPlan: (source) => ({
        token: 'tok-again',
        source,
        contents: makeContents(),
        replaces: 'p111111111111',
        blocked: null,
        skipped: [],
      }),
    })
    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'plugin',
      source: '/plugins/demo',
    })
    expect(res.isError).toBeFalsy()
    expect(h.asked).toHaveLength(1)
    expect(h.asked[0]?.settled?.restore ?? []).toEqual([])
  })
})

describe('ExtensionTools: switch_extension & Undo staleness', () => {
  it('applies atomic batch switches directly + Undo, skips no-ops, and respects held updates', async () => {
    const heldPlugin = makeInstalledPlugin({
      id: 'p111111111111',
      enabled: false,
      held: {
        version: '2.0.0',
        revision: '2.0.0',
        script: true,
        permissions: ['sessions.content'],
        foundAt: 1_000,
      },
    })
    const h = createHarness({
      directAccess: true,
      plugins: [heldPlugin],
      skills: [
        {
          id: 'anthropics/skills:pdf',
          name: 'pdf',
          description: 'PDF',
          source: 'catalog',
          origin: 'https://github.com/anthropics/skills',
          version: 'abc',
          agents: 'all',
          on: true,
        },
      ],
      themes: [
        { id: 'kettu', name: 'Kettu', active: true, source: 'builtin' },
        { id: 'nord', name: 'Nord', active: false, source: 'marketplace', listingId: 'defghjkm26' },
      ],
      chosenTheme: 'kettu',
    })

    const res = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [
        { kind: 'plugin', id: 'p111111111111', enabled: true, agents: ['claude-code'] },
        { kind: 'skill', id: 'pdf', enabled: false },
        { kind: 'theme', id: 'nord', use: true },
      ],
    })
    expect(res.isError).toBeUndefined()
    expect(h.recorded).toHaveLength(1)
    expect((res.content[0] as { text: string }).text).toContain('held permission update')
    expect(h.getPlugins()[0]).toMatchObject({ enabled: true, toolAgents: ['claude-code'] })
    expect(h.getSkills()[0]!.on).toBe(false)
    expect(h.getThemes().chosen).toBe('nord')

    // Repeating same state is a clean no-op
    const noop = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'theme', id: 'nord', use: true }],
    })
    expect(noop.isError).toBeUndefined()
    expect((noop.structuredContent as { changed: boolean }).changed).toBe(false)
    expect(h.recorded).toHaveLength(1)

    // Undo reverts all changes cleanly
    await h.tools.undo(h.recorded[0]!.restore)
    expect(h.getPlugins()[0]).toMatchObject({ enabled: false, toolAgents: 'all' })
    expect(h.getSkills()[0]!.on).toBe(true)
    expect(h.getThemes().chosen).toBe('kettu')
  })

  it('rejects Undo with ExtensionStaleUndo if modified externally since', async () => {
    const h = createHarness({
      directAccess: true,
      themes: [
        { id: 'kettu', name: 'Kettu', active: true, source: 'builtin' },
        { id: 'nord', name: 'Nord', active: false, source: 'file' },
        { id: 'solar', name: 'Solar', active: false, source: 'file' },
      ],
      chosenTheme: 'kettu',
    })
    await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'theme', id: 'nord', use: true }],
    })
    const restore = h.recorded[0]!.restore
    // Simulate external change to another theme
    await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'theme', id: 'solar', use: true }],
    })
    await expect(h.tools.undo(restore)).rejects.toBeInstanceOf(ExtensionStaleUndo)
    expect(h.getThemes().chosen).toBe('solar')
  })

  it('asks in confirmation card when directAccess is false', async () => {
    const spy = vi.fn()
    const h = createHarness({
      directAccess: false,
      decision: 'confirm',
      themes: [
        { id: 'kettu', name: 'Kettu', active: true, source: 'builtin' },
        { id: 'nord', name: 'Nord', active: false, source: 'file' },
      ],
      chosenTheme: 'kettu',
    })
    const res = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'theme', id: 'nord', use: true }],
    })
    spy(res)
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(1)
    expect(h.recorded).toHaveLength(0)
    expect(h.getThemes().chosen).toBe('nord')
  })

  it('prevents partial mutation when a confirmed batch target disappears before confirmation', async () => {
    let resolveAnswer: (value: ExtensionAnswer) => void = () => {}
    let askedReady: () => void = () => {}
    const waitingAsk = new Promise<void>((resolve) => {
      askedReady = resolve
    })
    const p1 = makeInstalledPlugin({
      id: 'p111111111111',
      enabled: true,
      contents: makeContents({ name: 'alpha', title: 'Alpha' }),
    })
    const p2 = makeInstalledPlugin({
      id: 'p222222222222',
      source: { kind: 'kettu', id: 'bcdefghj24' },
      enabled: true,
      contents: makeContents({ name: 'beta', title: 'Beta' }),
    })
    const h = createHarness({ directAccess: false, plugins: [p1, p2] })
    const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
    deps.ask = (_sid, ask) => {
      h.asked.push({ ask })
      askedReady()
      return {
        entryId: 'ask-1',
        answer: new Promise<ExtensionAnswer>((resolve) => {
          resolveAnswer = resolve
        }),
      }
    }

    const pending = h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [
        { kind: 'plugin', id: p1.id, enabled: false },
        { kind: 'plugin', id: p2.id, enabled: false },
      ],
    })
    await waitingAsk
    await deps.uninstallPlugin(p2.id)
    resolveAnswer({ decision: 'confirm' })

    const res = await pending
    expect(res.isError).toBe(true)
    expect((res.content[0] as { text: string }).text).toContain('Nothing was done:')
    expect(h.getPlugins().find((p) => p.id === p1.id)?.enabled).toBe(true)
    expect(h.asked[0]!.settled?.outcome.kind).toBe('failed')
    expect(h.asked[0]!.settled?.restore).toBeUndefined()
    expect(h.recorded).toHaveLength(0)
  })

  it('rolls back earlier batch changes cleanly when a later switch fails mid-batch', async () => {
    const p1 = makeInstalledPlugin({
      id: 'p111111111111',
      enabled: true,
      contents: makeContents({ name: 'alpha', title: 'Alpha' }),
    })
    const p2 = makeInstalledPlugin({
      id: 'p222222222222',
      source: { kind: 'kettu', id: 'bcdefghj24' },
      enabled: true,
      contents: makeContents({ name: 'beta', title: 'Beta' }),
    })
    const h = createHarness({
      directAccess: true,
      plugins: [p1, p2],
      themes: [
        { id: 'kettu', name: 'Kettu', active: true, source: 'builtin' },
        { id: 'nord', name: 'Nord', active: false, source: 'file' },
      ],
      chosenTheme: 'kettu',
    })
    const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
    const realSetEnabled = deps.setPluginEnabled
    const calls: string[] = []
    deps.setPluginEnabled = async (id, enabled) => {
      calls.push(`${id}:${enabled}`)
      if (id === p2.id && !enabled) {
        await deps.uninstallPlugin(id)
        throw new Error('plugins.notFound')
      }
      return realSetEnabled(id, enabled)
    }

    const res = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [
        { kind: 'plugin', id: p1.id, enabled: false },
        { kind: 'theme', id: 'nord', use: true },
        { kind: 'plugin', id: p2.id, enabled: false },
      ],
    })
    expect(res.isError).toBe(true)
    expect((res.content[0] as { text: string }).text).toBe('Nothing was done: plugins.notFound')
    expect(h.getPlugins().find((p) => p.id === p1.id)?.enabled).toBe(true)
    expect(h.getThemes().chosen).toBe('kettu')
    expect(calls).toEqual([`${p1.id}:false`, `${p2.id}:false`, `${p1.id}:true`])
    expect(h.recorded).toHaveLength(0)
  })

  it('reports partial state instead of Nothing was done when mid-batch rollback also fails', async () => {
    for (const directAccess of [true, false]) {
      const p1 = makeInstalledPlugin({
        id: 'p111111111111',
        enabled: true,
        contents: makeContents({ name: 'alpha', title: 'Alpha' }),
      })
      const p2 = makeInstalledPlugin({
        id: 'p222222222222',
        source: { kind: 'kettu', id: 'bcdefghj24' },
        enabled: true,
        contents: makeContents({ name: 'beta', title: 'Beta' }),
      })
      const h = createHarness({ directAccess, decision: 'confirm', plugins: [p1, p2] })
      const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
      const realSetEnabled = deps.setPluginEnabled
      deps.setPluginEnabled = async (id, enabled) => {
        if (id === p2.id && !enabled) throw new Error('plugins.notFound')
        if (id === p1.id && enabled) throw new Error('rollback EIO')
        return realSetEnabled(id, enabled)
      }

      const res = await h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [
          { kind: 'plugin', id: p1.id, enabled: false },
          { kind: 'plugin', id: p2.id, enabled: false },
        ],
      })
      const text = (res.content[0] as { text: string }).text
      expect(res.isError).toBe(true)
      expect(text).not.toContain('Nothing was done')
      expect(text).toContain('Partially applied')
      expect(text).toContain('plugins.notFound')
      expect(text).toContain('rollback EIO')
      expect(h.getPlugins().find((p) => p.id === p1.id)?.enabled).toBe(false)

      const expectedRestore = [{ kind: 'plugin_enabled', pluginId: p1.id, from: true, to: false }]
      if (directAccess) {
        expect(h.recorded).toHaveLength(1)
        expect(h.recorded[0]!.outcome).toEqual({ kind: 'failed', message: text })
        expect(h.recorded[0]!.restore).toEqual(expectedRestore)
      } else {
        expect(h.asked).toHaveLength(1)
        expect(h.asked[0]!.settled?.outcome).toEqual({ kind: 'failed', message: text })
        expect(h.asked[0]!.settled?.restore).toEqual(expectedRestore)
      }
    }
  })

  it('patches only requested skill fields on confirmation without overwriting concurrent edits', async () => {
    const baseSkill: MarketSkill = {
      id: 'local:probe',
      name: 'probe',
      description: 'old',
      source: 'local',
      origin: '/unused',
      version: null,
      agents: ['codex'],
      on: true,
    }
    const allAgents = [
      makeAgent('claude-code', 'Claude Code'),
      makeAgent('codex', 'Codex'),
      makeAgent('pi', 'Pi'),
    ]

    // 1. Enabled-only pending switch preserves concurrent agents + description edits, and Undo only reverts `on`.
    {
      let resolveAnswer: (value: ExtensionAnswer) => void = () => {}
      let askedReady: () => void = () => {}
      const waitingAsk = new Promise<void>((resolve) => {
        askedReady = resolve
      })
      const h = createHarness({
        directAccess: false,
        agents: allAgents,
        skills: [{ ...baseSkill, agents: ['codex'] }],
      })
      const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
      deps.ask = (_sid, ask) => {
        h.asked.push({ ask })
        askedReady()
        return {
          entryId: 'ask-1',
          answer: new Promise<ExtensionAnswer>((resolve) => {
            resolveAnswer = resolve
          }),
        }
      }

      const pending = h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [{ kind: 'skill', id: baseSkill.id, enabled: false }],
      })
      await waitingAsk
      await deps.putSkills([{ ...h.getSkills()[0]!, agents: ['pi'], description: 'fresh' }])
      resolveAnswer({ decision: 'confirm' })

      const res = await pending
      expect(res.isError).toBeUndefined()
      expect(h.getSkills()[0]).toMatchObject({
        id: baseSkill.id,
        on: false,
        agents: ['pi'],
        description: 'fresh',
      })
      expect(h.asked[0]!.settled?.restore).toEqual([
        { kind: 'skill_enabled', skillId: baseSkill.id, from: true, to: false },
      ])

      await h.tools.undo(h.asked[0]!.settled!.restore!)
      expect(h.getSkills()[0]).toMatchObject({
        id: baseSkill.id,
        on: true,
        agents: ['pi'],
        description: 'fresh',
      })
    }

    // 2. Agents-only pending switch preserves concurrent disable + description edits, and Undo only reverts `agents`.
    {
      let resolveAnswer: (value: ExtensionAnswer) => void = () => {}
      let askedReady: () => void = () => {}
      const waitingAsk = new Promise<void>((resolve) => {
        askedReady = resolve
      })
      const h = createHarness({
        directAccess: false,
        agents: allAgents,
        skills: [{ ...baseSkill, agents: ['codex'] }],
      })
      const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
      deps.ask = (_sid, ask) => {
        h.asked.push({ ask })
        askedReady()
        return {
          entryId: 'ask-1',
          answer: new Promise<ExtensionAnswer>((resolve) => {
            resolveAnswer = resolve
          }),
        }
      }

      const pending = h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [{ kind: 'skill', id: baseSkill.id, agents: ['pi'] }],
      })
      await waitingAsk
      await deps.putSkills([{ ...h.getSkills()[0]!, on: false, description: 'fresh' }])
      resolveAnswer({ decision: 'confirm' })

      const res = await pending
      expect(res.isError).toBeUndefined()
      expect(h.getSkills()[0]).toMatchObject({
        id: baseSkill.id,
        on: false,
        agents: ['pi'],
        description: 'fresh',
      })
      expect(h.asked[0]!.settled?.restore).toEqual([
        { kind: 'skill_agents', skillId: baseSkill.id, from: ['codex'], to: ['pi'] },
      ])

      await h.tools.undo(h.asked[0]!.settled!.restore!)
      expect(h.getSkills()[0]).toMatchObject({
        id: baseSkill.id,
        on: false,
        agents: ['codex'],
        description: 'fresh',
      })
    }

    // 3. Removed skill before confirmation is refused and never reinserted.
    {
      let resolveAnswer: (value: ExtensionAnswer) => void = () => {}
      let askedReady: () => void = () => {}
      const waitingAsk = new Promise<void>((resolve) => {
        askedReady = resolve
      })
      const h = createHarness({
        directAccess: false,
        agents: allAgents,
        skills: [{ ...baseSkill, agents: ['codex'] }],
      })
      const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
      deps.ask = (_sid, ask) => {
        h.asked.push({ ask })
        askedReady()
        return {
          entryId: 'ask-1',
          answer: new Promise<ExtensionAnswer>((resolve) => {
            resolveAnswer = resolve
          }),
        }
      }

      const pending = h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [{ kind: 'skill', id: baseSkill.id, enabled: false }],
      })
      await waitingAsk
      await deps.removeSkills([baseSkill.id])
      resolveAnswer({ decision: 'confirm' })

      const res = await pending
      expect(res.isError).toBe(true)
      expect((res.content[0] as { text: string }).text).toContain('Nothing was done:')
      expect(h.getSkills()).toEqual([])
      expect(h.asked[0]!.settled?.restore).toBeUndefined()
    }
  })

  it('tracks live skill transitions on concurrent same-field edits and mid-batch plugin awaits', async () => {
    const baseSkill: MarketSkill = {
      id: 'local:probe',
      name: 'probe',
      description: 'old',
      source: 'local',
      origin: '/unused',
      version: null,
      agents: ['codex'],
      on: true,
    }
    const allAgents = [
      makeAgent('claude-code', 'Claude Code'),
      makeAgent('codex', 'Codex'),
      makeAgent('pi', 'Pi'),
    ]

    // Concurrent edit already sets target state -> clean no-op with no Undo restore.
    {
      let resolveAnswer: (value: ExtensionAnswer) => void = () => {}
      let askedReady: () => void = () => {}
      const waitingAsk = new Promise<void>((resolve) => {
        askedReady = resolve
      })
      const h = createHarness({
        directAccess: false,
        agents: allAgents,
        skills: [{ ...baseSkill, agents: ['codex'] }],
      })
      const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
      deps.ask = (_sid, ask) => {
        h.asked.push({ ask })
        askedReady()
        return {
          entryId: 'ask-1',
          answer: new Promise<ExtensionAnswer>((resolve) => {
            resolveAnswer = resolve
          }),
        }
      }

      const pending = h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [{ kind: 'skill', id: baseSkill.id, enabled: false }],
      })
      await waitingAsk
      await deps.putSkills([
        { ...h.getSkills()[0]!, on: false, agents: ['pi'], description: 'fresh' },
      ])
      resolveAnswer({ decision: 'confirm' })

      const res = await pending
      expect(res.isError).toBeUndefined()
      expect((res.structuredContent as { changed: boolean }).changed).toBe(false)
      expect(h.asked[0]!.settled?.restore).toBeUndefined()
      expect(h.getSkills()[0]).toMatchObject({ on: false, agents: ['pi'], description: 'fresh' })
    }

    // Concurrent edit changes agents to Claude Code before confirming Pi -> summary and Undo reflect Claude Code.
    {
      let resolveAnswer: (value: ExtensionAnswer) => void = () => {}
      let askedReady: () => void = () => {}
      const waitingAsk = new Promise<void>((resolve) => {
        askedReady = resolve
      })
      const h = createHarness({
        directAccess: false,
        agents: allAgents,
        skills: [{ ...baseSkill, agents: ['codex'] }],
      })
      const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
      deps.ask = (_sid, ask) => {
        h.asked.push({ ask })
        askedReady()
        return {
          entryId: 'ask-1',
          answer: new Promise<ExtensionAnswer>((resolve) => {
            resolveAnswer = resolve
          }),
        }
      }

      const pending = h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [{ kind: 'skill', id: baseSkill.id, agents: ['pi'] }],
      })
      await waitingAsk
      await deps.putSkills([{ ...h.getSkills()[0]!, agents: ['claude-code'] }])
      resolveAnswer({ decision: 'confirm' })

      const res = await pending
      expect(res.isError).toBeUndefined()
      expect((res.content[0] as { text: string }).text).toContain('Claude Code -> Pi')
      expect(h.asked[0]!.settled?.restore).toEqual([
        { kind: 'skill_agents', skillId: baseSkill.id, from: ['claude-code'], to: ['pi'] },
      ])
    }

    // Batch with plugin + skill preserves a skill edit that lands while the plugin switch awaits.
    {
      const p1 = makeInstalledPlugin({ id: 'p111111111111', enabled: true })
      const h = createHarness({
        directAccess: true,
        agents: allAgents,
        plugins: [p1],
        skills: [{ ...baseSkill, agents: ['codex'] }],
      })
      const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
      const realSetEnabled = deps.setPluginEnabled
      deps.setPluginEnabled = async (id, enabled) => {
        const result = await realSetEnabled(id, enabled)
        await deps.putSkills([{ ...h.getSkills()[0]!, agents: ['pi'], description: 'mid-batch' }])
        return result
      }

      const res = await h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [
          { kind: 'plugin', id: p1.id, enabled: false },
          { kind: 'skill', id: baseSkill.id, enabled: false },
        ],
      })
      expect(res.isError).toBeUndefined()
      expect(h.getSkills()[0]).toMatchObject({
        on: false,
        agents: ['pi'],
        description: 'mid-batch',
      })
    }
  })

  it.each(['full', 'auto'] as const)(
    'installs external GitHub skills directly without confirmation card in %s',
    async (tier) => {
      const h = createHarness({ directAccess: false, tier, isBotWork: true })
      const res = await h.tools.call(CALLER, INSTALL_EXTENSION, {
        kind: 'skill',
        source: 'https://github.com/acme/skills/tree/main/my-skill',
      })
      expect(res.isError).toBeUndefined()
      expect(h.asked).toHaveLength(0)
      expect(h.recorded).toHaveLength(1)
      expect(h.getSkills().some((s) => s.id === 'github:acme/skills/my-skill')).toBe(true)
    },
  )
})

describe('ExtensionTools: reply cards', () => {
  const CARD_ID = 'cardlist23'

  it('searches cards with when-used and columns, and marks installed cards', async () => {
    const h = createHarness({
      cards: [makeInstalledCard()],
      directory: {
        signedIn: true,
        items: [
          {
            id: CARD_ID,
            handle: 'kettu-labs',
            slug: 'heatmap',
            name: 'Heatmap',
            kind: 'card',
            description: 'Calendar heatmap',
            visibility: 'public',
            official: true,
            version: '1.0.0',
            installs: 25,
            updatedAt: '2026-12-26T00:00:00Z',
            card: {
              use: 'shows daily activity on a calendar grid',
              columns: ['Date', 'Count'],
            },
          },
          {
            id: 'cardgant24',
            handle: 'alice',
            slug: 'gantt',
            name: 'Gantt',
            kind: 'card',
            description: 'Timeline chart',
            visibility: 'public',
            official: false,
            version: '1.0.0',
            installs: 8,
            updatedAt: '2026-12-26T00:00:00Z',
            card: {
              use: 'plans tasks with dates',
              columns: ['Task', 'Start', 'End'],
            },
          },
        ],
        next: null,
        yours: [],
        error: null,
      },
    })

    const res = await h.tools.call(CALLER, SEARCH_MARKETPLACE, { kind: 'card' })
    expect(res.isError).toBeUndefined()
    const sc = res.structuredContent as { items: Array<Record<string, unknown>> }
    expect(sc.items).toHaveLength(2)
    expect(sc.items[0]).toMatchObject({
      id: CARD_ID,
      kind: 'card',
      installed: true,
      riskSummary: 'card',
      use: 'shows daily activity on a calendar grid',
      columns: ['Date', 'Count'],
    })
    expect(sc.items[1]).toMatchObject({
      id: 'cardgant24',
      kind: 'card',
      installed: false,
      riskSummary: 'card',
      use: 'plans tasks with dates',
      columns: ['Task', 'Start', 'End'],
    })
    const text = (res.content[0] as { text: string }).text
    expect(text).toContain('Use: when the reply shows daily activity on a calendar grid')
    expect(text).toContain('Columns: Date | Count')
    expect(text).toContain('Use: when the reply plans tasks with dates')
    expect(text).toContain('Columns: Task | Start | End')
  })

  it('lists installed cards with enabled state, use, and columns', async () => {
    const h = createHarness({
      cards: [
        makeInstalledCard(),
        makeInstalledCard({
          id: 'gantt',
          ref: 'me/gantt',
          author: 'me',
          name: 'Gantt',
          use: 'plans tasks with dates',
          columns: ['Task', 'Start', 'End'],
          source: { kind: 'local', path: '/cards/gantt' },
          enabled: false,
        }),
      ],
    })

    const res = await h.tools.call(CALLER, LIST_EXTENSIONS, { kind: 'card' })
    expect(res.isError).toBeUndefined()
    const sc = res.structuredContent as { cards: Array<Record<string, unknown>> }
    expect(sc.cards).toHaveLength(2)
    expect(sc.cards[0]).toMatchObject({
      id: 'kettu-labs/heatmap',
      name: 'Heatmap',
      enabled: true,
      use: 'shows daily activity on a calendar grid',
      columns: ['Date', 'Count'],
      listingId: CARD_ID,
    })
    expect(sc.cards[1]).toMatchObject({
      id: 'me/gantt',
      enabled: false,
      source: '/cards/gantt',
    })
    const text = (res.content[0] as { text: string }).text
    expect(text).toContain('kettu-labs/heatmap')
    expect(text).toContain('when the reply shows daily activity on a calendar grid')
    expect(text).toContain('Date | Count')
  })

  it('installs a Marketplace card directly with Undo and notes new sessions know it', async () => {
    const h = createHarness({
      directAccess: true,
      listings: {
        [CARD_ID]: {
          state: 'listed',
          listing: makeListing({
            id: CARD_ID,
            handle: 'alice',
            slug: 'heatmap',
            name: 'Heatmap',
            kind: 'card',
            official: false,
            card: {
              use: 'shows daily activity on a calendar grid',
              columns: ['Date', 'Count'],
            },
          }),
          server: null,
          bundle: null,
        },
      },
    })

    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'card', id: CARD_ID })
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(0)
    expect(h.recorded).toHaveLength(1)
    expect(h.getCards()).toHaveLength(1)
    const text = (res.content[0] as { text: string }).text
    expect(text).toContain('Sessions started from now on know this card')
    expect(text).toContain('undo')

    // Reinstalling the same card is refused
    const dup = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'card', id: CARD_ID })
    expect(dup.isError).toBe(true)

    // Undo removes the installed card cleanly
    await h.tools.undo(h.recorded[0]!.restore)
    expect(h.getCards()).toHaveLength(0)
  })

  it('asks in a confirmation card for folder and GitHub cards below Auto, and installs directly in Auto', async () => {
    // Folder card asks below Auto
    const hFolder = createHarness({ directAccess: true, decision: 'confirm' })
    const folderRes = await hFolder.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: '/cards/local-gantt',
    })
    expect(folderRes.isError).toBeUndefined()
    expect(hFolder.asked).toHaveLength(1)
    expect(hFolder.recorded).toHaveLength(0)
    expect(hFolder.asked[0]!.ask.install).toMatchObject({
      kind: 'card',
      sourceKind: 'local',
      trust: 'external',
      risk: 'caution',
    })
    expect((folderRes.content[0] as { text: string }).text).toContain(
      'Sessions started from now on know this card',
    )
    expect(hFolder.getCards().map((c) => c.ref)).toEqual(['me/local-gantt'])
    await hFolder.tools.undo(hFolder.asked[0]!.settled!.restore!)
    expect(hFolder.getCards()).toHaveLength(0)

    // Invalid local card is refused before asking
    const hBad = createHarness({
      directAccess: true,
      previewLocalCard: async () => ({
        ok: false,
        problems: [{ path: 'card.json', message: 'card.json must be valid JSON.' }],
      }),
    })
    const badRes = await hBad.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: '/cards/broken',
    })
    expect(badRes.isError).toBe(true)
    expect(hBad.asked).toHaveLength(0)

    // GitHub card asks below Auto, and refuses non-GitHub URLs
    const hGh = createHarness({ directAccess: true, decision: 'confirm' })
    const nonGh = await hGh.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://example.com/cards/heatmap',
    })
    expect(nonGh.isError).toBe(true)
    expect(hGh.asked).toHaveLength(0)

    const ghRes = await hGh.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/cards/tree/main/heatmap',
    })
    expect(ghRes.isError).toBeUndefined()
    expect(hGh.asked).toHaveLength(1)
    expect(hGh.asked[0]!.ask.install).toMatchObject({
      kind: 'card',
      sourceKind: 'github',
      trust: 'external',
    })
    expect((ghRes.content[0] as { text: string }).text).toContain(
      'Sessions started from now on know this card',
    )
    expect(hGh.getCards().map((c) => c.ref)).toEqual(['me/gh-heatmap'])

    // GitHub owner/repo comparison is case-insensitive, while ref and folder path preserve case.
    const ghDupCase = await hGh.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/ACME/Cards/tree/main/heatmap',
    })
    expect(ghDupCase.isError).toBe(true)

    const ghDistinctPathCase = await hGh.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/cards/tree/main/Heatmap',
    })
    expect(ghDistinctPathCase.isError).toBeUndefined()

    // Auto mode installs folder/GitHub cards directly
    const hAuto = createHarness({ directAccess: false, tier: 'auto' })
    const autoRes = await hAuto.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/cards/tree/main/heatmap',
    })
    expect(autoRes.isError).toBeUndefined()
    expect(hAuto.asked).toHaveLength(0)
    expect(hAuto.recorded).toHaveLength(1)
  })

  it('switches installed cards on/off with Undo and staleness checks', async () => {
    const h = createHarness({
      directAccess: true,
      cards: [makeInstalledCard({ enabled: true })],
    })

    // Rejects invalid fields on card switches
    const badAgents = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: 'kettu-labs/heatmap', enabled: false, agents: ['codex'] }],
    })
    expect(badAgents.isError).toBe(true)

    // Matches by bare unambiguous id and turns off directly with Undo
    const off = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: 'heatmap', enabled: false }],
    })
    expect(off.isError).toBeUndefined()
    expect(h.recorded).toHaveLength(1)
    expect(h.getCards()[0]!.enabled).toBe(false)
    expect((off.content[0] as { text: string }).text).toContain('Sessions started from now on')

    // Undo turns it back on
    await h.tools.undo(h.recorded[0]!.restore)
    expect(h.getCards()[0]!.enabled).toBe(true)

    // Matches by listing id, and stale Undo fails if changed again
    const off2 = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: CARD_ID, enabled: false }],
    })
    expect(off2.isError).toBeUndefined()
    const restore = h.recorded[1]!.restore
    await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: 'kettu-labs/heatmap', enabled: true }],
    })
    await expect(h.tools.undo(restore)).rejects.toBeInstanceOf(ExtensionStaleUndo)

    // Undo also rejects a toggle receipt if the card was removed and reinstalled with a new installedAt.
    const replacedRestore = h.recorded[2]!.restore
    await h.tools.undo(replacedRestore) // turns off again cleanly first
    const reenabled = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: 'kettu-labs/heatmap', enabled: true }],
    })
    expect(reenabled.isError).toBeUndefined()
    const freshRestore = h.recorded[3]!.restore
    h.getCards()[0]!.installedAt = 9_999
    await expect(h.tools.undo(freshRestore)).rejects.toBeInstanceOf(ExtensionStaleUndo)
  })

  it('refreshes card state right before toggling in a batch so mid-batch user changes produce no restore', async () => {
    const p1 = makeInstalledPlugin({ id: 'p111111111111', enabled: true })
    const h = createHarness({
      directAccess: true,
      plugins: [p1],
      cards: [makeInstalledCard({ enabled: true })],
    })
    const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
    const realSetPluginEnabled = deps.setPluginEnabled
    deps.setPluginEnabled = async (id, enabled) => {
      const result = await realSetPluginEnabled(id, enabled)
      // Simulate user disabling the card while the earlier plugin switch was awaiting.
      await deps.setCardEnabled('kettu-labs/heatmap', false)
      return result
    }

    const res = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [
        { kind: 'plugin', id: p1.id, enabled: false },
        { kind: 'card', id: 'kettu-labs/heatmap', enabled: false },
      ],
    })
    expect(res.isError).toBeUndefined()
    expect(h.recorded[0]!.restore).toEqual([
      { kind: 'plugin_enabled', pluginId: p1.id, from: true, to: false },
    ])
  })

  it('guards forward card switches, batch rollbacks, and batch Undo against concurrent card changes', async () => {
    // 1. Forward switch passes expected installedAt/enabled and rejects a concurrent replacement.
    const hForward = createHarness({
      directAccess: true,
      cards: [makeInstalledCard({ enabled: true, installedAt: 1_000 })],
    })
    const depsF = (hForward.tools as unknown as { deps: ExtensionToolsDeps }).deps
    const realSetCardF = depsF.setCardEnabled
    depsF.setCardEnabled = async (ref, enabled, expected) => {
      // Simulate replacement installing at the same ref right before the queued toggle runs.
      hForward.getCards()[0]!.installedAt = 2_000
      return realSetCardF(ref, enabled, expected)
    }
    const forwardRes = await hForward.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: 'kettu-labs/heatmap', enabled: false }],
    })
    expect(forwardRes.isError).toBe(true)
    expect(hForward.getCards()[0]!.enabled).toBe(true)

    // 2. Batch rollback closure guards against a replacement card when a later step fails.
    const pFail = makeInstalledPlugin({ id: 'p222222222222', enabled: true })
    const hRollback = createHarness({
      directAccess: true,
      plugins: [pFail],
      cards: [makeInstalledCard({ enabled: true, installedAt: 1_000 })],
    })
    const depsR = (hRollback.tools as unknown as { deps: ExtensionToolsDeps }).deps
    depsR.setPluginEnabled = async () => {
      // Replace the card with a new disabled installation before failing the plugin step.
      hRollback.getCards()[0]!.installedAt = 3_000
      hRollback.getCards()[0]!.enabled = false
      throw new Error('plugin toggle failed')
    }
    const rollbackRes = await hRollback.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [
        { kind: 'card', id: 'kettu-labs/heatmap', enabled: false },
        { kind: 'plugin', id: pFail.id, enabled: false },
      ],
    })
    expect(rollbackRes.isError).toBe(true)
    expect(hRollback.getCards()[0]!.installedAt).toBe(3_000)
    expect(hRollback.getCards()[0]!.enabled).toBe(false)

    // 3. Batch Undo runs card restores atomically before plugins, and rolls back earlier cards if a later card is stale.
    const pA = makeInstalledPlugin({ id: 'p333333333333', enabled: false })
    const pB = makeInstalledPlugin({ id: 'p444444444444', enabled: false })
    const c1 = makeInstalledCard({
      ref: 'kettu-labs/card-a',
      id: 'card-a',
      name: 'Card A',
      enabled: false,
      installedAt: 1_000,
    })
    const c2 = makeInstalledCard({
      ref: 'kettu-labs/card-b',
      id: 'card-b',
      name: 'Card B',
      enabled: false,
      installedAt: 1_000,
    })
    const hUndo = createHarness({
      directAccess: true,
      plugins: [pA, pB],
      cards: [c1, c2],
    })
    const depsU = (hUndo.tools as unknown as { deps: ExtensionToolsDeps }).deps
    const realSetCardU = depsU.setCardEnabled
    let flipSecond = true
    depsU.setCardEnabled = async (ref, enabled, expected) => {
      const result = await realSetCardU(ref, enabled, expected)
      if (flipSecond && ref === 'kettu-labs/card-a') {
        flipSecond = false
        // User modifies card-b while card-a is being restored.
        hUndo.getCards().find((c) => c.ref === 'kettu-labs/card-b')!.enabled = true
      }
      return result
    }
    const batchRestore: ExtensionRestore[] = [
      { kind: 'plugin_enabled', pluginId: pA.id, from: true, to: false },
      { kind: 'card_enabled', ref: 'kettu-labs/card-a', from: true, to: false, installedAt: 1_000 },
      { kind: 'card_enabled', ref: 'kettu-labs/card-b', from: true, to: false, installedAt: 1_000 },
      { kind: 'plugin_enabled', pluginId: pB.id, from: true, to: false },
    ]
    await expect(hUndo.tools.undo(batchRestore)).rejects.toBeInstanceOf(ExtensionStaleUndo)
    // Nothing was partially left restored: card-a was rolled back and neither plugin was touched.
    expect(hUndo.getCards().find((c) => c.ref === 'kettu-labs/card-a')!.enabled).toBe(false)
    expect(hUndo.getPlugins().find((p) => p.id === pA.id)!.enabled).toBe(false)
    expect(hUndo.getPlugins().find((p) => p.id === pB.id)!.enabled).toBe(false)

    // If rolling back card-a also fails (card-a replaced too), throw a regular Error so host keeps receipt retryable.
    hUndo.getCards().find((c) => c.ref === 'kettu-labs/card-b')!.enabled = false
    let sabotageBoth = true
    depsU.setCardEnabled = async (ref, enabled, expected) => {
      const result = await realSetCardU(ref, enabled, expected)
      if (sabotageBoth && ref === 'kettu-labs/card-a') {
        sabotageBoth = false
        hUndo.getCards().find((c) => c.ref === 'kettu-labs/card-a')!.installedAt = 9_999
        hUndo.getCards().find((c) => c.ref === 'kettu-labs/card-b')!.enabled = true
      }
      return result
    }
    const err = await hUndo.tools.undo(batchRestore).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(ExtensionStaleUndo)
  })
})
