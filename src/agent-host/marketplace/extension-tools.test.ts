import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gateFor, type AccessTier } from '../permission-gates'
import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { HostThemeSummary } from '@shared/host-control'
import {
  validateCardFiles,
  type CardFileEntry,
  type CardManifest,
  type InstalledCard,
} from '@shared/market-cards'
import type { CommunityDirectory, CommunityItem, CommunityListing } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import type { BuiltinSkillInfo, CatalogSkill, MarketSkill } from '@shared/marketplace'
import type { InstalledKettuPlugin, PluginContents, PluginPlan } from '@shared/plugins'
import type {
  ExtensionChangeOutcome,
  ExtensionInstallPreview,
  ExtensionRestore,
} from '@shared/thread'
import { cardExtensionDeps } from '../host/card-handlers'
import type { MarketCommunityService } from './community'
import { CardStateChangedError, ReplyCardStore } from '../reply-cards/store'
import type { LocalCardPreview } from './extension-cards'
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
    id: 'task-board',
    ref: 'kettu-labs/task-board',
    author: 'kettu-labs',
    version: '1.0.0',
    name: 'Task Board',
    description: 'Shows tasks by stage',
    use: 'plans tasks with dates',
    columns: ['Task', 'Owner', 'Due'],
    source: {
      kind: 'marketplace',
      listingId: 'defghjkm26',
      handle: 'kettu-labs',
      slug: 'task-board',
      version: '1.0.0',
    },
    sample: '| Task | Owner | Due |\n|---|---|---|\n| Ship | Ada | Fri |',
    enabled: true,
    installedAt: 1_500,
    ...overrides,
  }
}

function makeCardManifest(overrides: Partial<CardManifest> = {}): CardManifest {
  return {
    format: 1,
    id: 'local-board',
    version: '1.0.0',
    name: 'Local Board',
    description: 'Local board card',
    use: 'tracks milestones',
    columns: ['Milestone', 'Date'],
    ...overrides,
  }
}

function makeCardFiles(manifest: CardManifest = makeCardManifest()): CardFileEntry[] {
  const encode = (text: string) => new TextEncoder().encode(text)
  const header = `| ${manifest.columns.join(' | ')} |`
  const divider = `| ${manifest.columns.map(() => '---').join(' | ')} |`
  const row = `| ${manifest.columns.map((_, i) => `V${i + 1}`).join(' | ')} |`
  return [
    { path: 'card.json', bytes: encode(JSON.stringify(manifest)) },
    { path: 'card.html', bytes: encode('<div>card</div>') },
    {
      path: 'sample.md',
      bytes: encode(`\`\`\`ui ${manifest.id}\n${header}\n${divider}\n${row}\n\`\`\``),
    },
  ]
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
      (async (): Promise<LocalCardPreview> => {
        const manifest = makeCardManifest()
        return { ok: true, manifest, files: makeCardFiles(manifest) }
      }),
    installMarketplaceCard: async (listingId) => {
      const found = options.listings?.[listingId]
      const slug = found?.state === 'listed' ? found.listing.slug : 'task-board'
      const handle = found?.state === 'listed' ? found.listing.handle : 'kettu-labs'
      const name = found?.state === 'listed' ? found.listing.name : 'Task Board'
      const ref = `${handle}/${slug}`
      if (
        cards.some(
          (c) =>
            c.ref === ref || (c.source.kind === 'marketplace' && c.source.listingId === listingId),
        )
      ) {
        throw new Error(`Card ${ref} is already installed.`)
      }
      const card = makeInstalledCard({
        id: slug,
        ref,
        author: handle,
        name,
        use: found?.state === 'listed' ? (found.listing.card?.use ?? 'plans tasks') : 'plans tasks',
        columns:
          found?.state === 'listed'
            ? (found.listing.card?.columns ?? ['Task', 'Due'])
            : ['Task', 'Due'],
        source: { kind: 'marketplace', listingId, handle, slug, version: '1.0.0' },
        installedAt: 2_500,
      })
      cards = [...cards, card]
      return { ...card }
    },
    installLocalCard: async (folder, files) => {
      const checked = validateCardFiles(files)
      if (!checked.ok) throw new Error(checked.problems[0]?.message ?? 'Invalid card')
      const { manifest } = checked
      const ref = `me/${manifest.id}`
      if (cards.some((c) => c.ref === ref)) {
        throw new Error(`Card "${manifest.name}" is already installed (id ${ref}).`)
      }
      const card = makeInstalledCard({
        id: manifest.id,
        ref,
        author: 'me',
        name: manifest.name,
        description: manifest.description,
        use: manifest.use,
        columns: manifest.columns,
        source: { kind: 'local', path: folder },
        installedAt: 2_600,
      })
      cards = [...cards, card]
      return { ...card }
    },
    installGithubCard: async (url) => {
      const ref = 'me/gh-board'
      if (cards.some((c) => c.ref === ref)) {
        throw new Error(`Card "GH Board" is already installed (id ${ref}).`)
      }
      const card = makeInstalledCard({
        id: 'gh-board',
        ref,
        author: 'me',
        name: 'GH Board',
        description: 'GitHub board card',
        use: 'tracks releases',
        columns: ['Release', 'Status'],
        source: { kind: 'github', url },
        installedAt: 2_700,
      })
      cards = [...cards, card]
      return { ...card }
    },
    setCardEnabled: async (ref, enabled, expected) => {
      const target = cards.find((c) => c.ref === ref)
      if (!target) throw new CardStateChangedError(`Card ${ref} is not installed.`)
      if (
        expected &&
        (target.installedAt !== expected.installedAt || target.enabled !== expected.currentEnabled)
      ) {
        throw new CardStateChangedError(`${target.name} was changed in the meantime.`)
      }
      target.enabled = enabled
    },
    removeCard: async (ref, expected) => {
      if (expected) {
        const target = cards.find((c) => c.ref === ref)
        if (!target) throw new CardStateChangedError('The installed card is no longer present.')
        if (target.installedAt !== expected.installedAt || !target.enabled) {
          throw new CardStateChangedError(`${target.name} was changed since it was installed.`)
        }
      }
      cards = cards.filter((c) => c.ref !== ref)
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
      for (const kind of ['skill', 'theme', 'card']) {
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
    const previewLocalCard = vi.fn()
    const h = createHarness({
      inspectPlan,
      previewLocalSkill,
      previewLocalCard,
    })

    for (const kind of ['plugin', 'skill', 'card'] as const) {
      const res = await h.tools.call(CALLER, INSTALL_EXTENSION, {
        kind,
        source: 'https://github.com/owner/repo/tree/main/%zz',
      })
      expect(res.isError).toBe(true)
      expect(res.content[0]?.type === 'text' ? res.content[0].text : '').not.toMatch(/URIError/i)
    }
    expect(inspectPlan).not.toHaveBeenCalled()
    expect(previewLocalSkill).not.toHaveBeenCalled()
    expect(previewLocalCard).not.toHaveBeenCalled()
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

describe('ExtensionTools: cards for replies', () => {
  const CARD_ID = 'defghjkm26'

  it('searches cards with when-to-use, columns, riskSummary, and installed state', async () => {
    const installedCard = makeInstalledCard({
      source: {
        kind: 'marketplace',
        listingId: CARD_ID,
        handle: 'kettu-labs',
        slug: 'task-board',
        version: '1.0.0',
      },
    })
    const h = createHarness({
      cards: [installedCard],
      directory: {
        signedIn: true,
        items: [
          {
            id: CARD_ID,
            handle: 'kettu-labs',
            slug: 'task-board',
            name: 'Task Board',
            kind: 'card',
            description: 'Shows tasks by stage',
            visibility: 'public',
            official: true,
            version: '1.0.0',
            installs: 20,
            updatedAt: '2026-12-26T00:00:00Z',
            card: { use: 'plans tasks with dates', columns: ['Task', 'Owner', 'Due'] },
          },
          {
            id: 'efghjkmn27',
            handle: 'community-dev',
            slug: 'budget-ring',
            name: 'Budget Ring',
            kind: 'card',
            description: 'Shows spending split',
            visibility: 'public',
            official: false,
            version: '1.0.0',
            installs: 3,
            updatedAt: '2026-12-26T00:00:00Z',
            card: { use: 'breaks down costs by category', columns: ['Category', 'Amount'] },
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
      riskSummary: 'card',
      installed: true,
      use: 'plans tasks with dates',
      columns: ['Task', 'Owner', 'Due'],
    })
    expect(sc.items[1]).toMatchObject({
      id: 'efghjkmn27',
      kind: 'card',
      riskSummary: 'card',
      installed: false,
      use: 'breaks down costs by category',
      columns: ['Category', 'Amount'],
    })
    const text = (res.content[0] as { text: string }).text
    expect(text).toContain('When to use: when the reply plans tasks with dates')
    expect(text).toContain('Columns: Task | Owner | Due')
  })

  it('lists installed cards alongside other extensions and when filtered by kind card', async () => {
    const h = createHarness({
      cards: [makeInstalledCard()],
    })

    const all = await h.tools.call(CALLER, LIST_EXTENSIONS, {})
    expect(all.isError).toBeUndefined()
    const allSc = all.structuredContent as { cards: Array<Record<string, unknown>> }
    expect(allSc.cards).toHaveLength(1)
    expect(allSc.cards[0]).toMatchObject({
      id: 'kettu-labs/task-board',
      name: 'Task Board',
      use: 'plans tasks with dates',
      columns: ['Task', 'Owner', 'Due'],
      enabled: true,
      source: 'marketplace',
      listingId: CARD_ID,
    })

    const only = await h.tools.call(CALLER, LIST_EXTENSIONS, { kind: 'card' })
    expect(only.isError).toBeUndefined()
    const onlySc = only.structuredContent as Record<string, unknown>
    expect(Object.keys(onlySc)).toContain('cards')
    expect(Object.keys(onlySc)).not.toContain('plugins')
    expect((only.content[0] as { text: string }).text).toContain('kettu-labs/task-board')
  })

  it('installs a Marketplace card directly with Undo as a theme does, and says new sessions know it', async () => {
    const h = createHarness({
      directAccess: true,
      listings: {
        [CARD_ID]: {
          state: 'listed',
          listing: makeListing({
            id: CARD_ID,
            kind: 'card',
            slug: 'task-board',
            name: 'Task Board',
            official: false,
            card: { use: 'plans tasks with dates', columns: ['Task', 'Owner', 'Due'] },
          }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })

    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'card', id: CARD_ID })
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(0)
    expect(h.recorded).toHaveLength(1)
    expect(h.getCards()).toHaveLength(1)
    const text = (res.content[0] as { text: string }).text
    expect(text).toContain('Sessions started from now on know this card.')

    // Repeating install is refused idempotently
    const dup = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'card', id: CARD_ID })
    expect(dup.isError).toBe(true)

    // Undo removes the installed card
    await h.tools.undo(h.recorded[0]!.restore)
    expect(h.getCards()).toHaveLength(0)
  })

  it('asks for a Marketplace card when directAccess is false (Strict permissions)', async () => {
    const h = createHarness({
      directAccess: false,
      decision: 'confirm',
      listings: {
        [CARD_ID]: {
          state: 'listed',
          listing: makeListing({
            id: CARD_ID,
            kind: 'card',
            slug: 'task-board',
            name: 'Task Board',
          }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })

    const res = await h.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'card', id: CARD_ID })
    expect(res.isError).toBeUndefined()
    expect(h.asked).toHaveLength(1)
    expect(h.recorded).toHaveLength(0)
    expect(h.getCards()).toHaveLength(1)
    expect((res.content[0] as { text: string }).text).toContain(
      'Sessions started from now on know this card.',
    )
  })

  it('ALWAYS asks for local folder and GitHub URL cards below Auto, and refuses them for plugins', async () => {
    const h = createHarness({ directAccess: true, decision: 'confirm' })
    const local = await h.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: '/tmp/local-board',
    })
    expect(local.isError).toBeUndefined()
    expect(h.asked).toHaveLength(1)
    expect(h.recorded).toHaveLength(0)
    expect((local.content[0] as { text: string }).text).toContain(
      'Sessions started from now on know this card.',
    )
    expect(h.getCards().some((c) => c.ref === 'me/local-board')).toBe(true)

    const gh = await h.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/cards/tree/main/gh-board',
    })
    expect(gh.isError).toBeUndefined()
    expect(h.asked).toHaveLength(2)
    expect(h.recorded).toHaveLength(0)
    expect(h.getCards().some((c) => c.ref === 'me/gh-board')).toBe(true)

    // Undo works for both external installs
    await h.tools.undo(h.asked[0]!.settled!.restore!)
    await h.tools.undo(h.asked[1]!.settled!.restore!)
    expect(h.getCards()).toHaveLength(0)

    // Invalid local card is refused before asking
    const bad = createHarness({
      directAccess: true,
      previewLocalCard: async () => ({
        ok: false,
        problems: [{ path: 'card.json', message: 'card.json must be valid JSON.' }],
      }),
    })
    const badRes = await bad.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: '/tmp/broken-card',
    })
    expect(badRes.isError).toBe(true)
    expect(bad.asked).toHaveLength(0)

    // Plugin caller cannot add a card from outside the Marketplace, and local folders are not touched
    const pluginCaller = { ...CALLER, sessionId: 'plugin-caller:1:p0123456789ab' }
    const pluginPreviewSpy = vi.fn()
    const pluginHarness = createHarness({ tier: 'full', previewLocalCard: pluginPreviewSpy })
    const fromPluginGh = await pluginHarness.tools.call(pluginCaller, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/cards/tree/main/gh-board',
    })
    expect(fromPluginGh.isError).toBe(true)
    expect(JSON.stringify(fromPluginGh.content)).toContain('Only they add it')
    const fromPluginLocal = await pluginHarness.tools.call(pluginCaller, INSTALL_EXTENSION, {
      kind: 'card',
      source: '/tmp/local-board',
    })
    expect(fromPluginLocal.isError).toBe(true)
    expect(pluginPreviewSpy).not.toHaveBeenCalled()
  })

  it.each(['full', 'auto'] as const)(
    'installs external GitHub cards directly without a confirmation card in %s',
    async (tier) => {
      const h = createHarness({ directAccess: false, tier })
      const res = await h.tools.call(CALLER, INSTALL_EXTENSION, {
        kind: 'card',
        source: 'https://github.com/acme/cards/tree/main/gh-board',
      })
      expect(res.isError).toBeUndefined()
      expect(h.asked).toHaveLength(0)
      expect(h.recorded).toHaveLength(1)
      expect(h.getCards().some((c) => c.ref === 'me/gh-board')).toBe(true)
    },
  )

  it('switches cards on/off with Undo, stale detection, and mid-batch rollback', async () => {
    const card = makeInstalledCard({ enabled: true })
    const h = createHarness({ directAccess: true, cards: [card] })

    // Rejects agents and use on card
    const badAgents = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: card.ref, enabled: false, agents: ['codex'] }],
    })
    expect(badAgents.isError).toBe(true)

    // Turns off by bare id (unique)
    const off = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: 'task-board', enabled: false }],
    })
    expect(off.isError).toBeUndefined()
    expect(h.getCards()[0]!.enabled).toBe(false)
    expect((off.content[0] as { text: string }).text).toContain('Sessions started from now on')

    // Undo restores enabled: true
    await h.tools.undo(h.recorded[0]!.restore)
    expect(h.getCards()[0]!.enabled).toBe(true)

    // Turns on again by listingId after disabling directly -> stale Undo check
    const off2 = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: CARD_ID, enabled: false }],
    })
    expect(off2.isError).toBeUndefined()
    const restore = h.recorded[1]!.restore
    await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: card.ref, enabled: true }],
    })
    await expect(h.tools.undo(restore)).rejects.toBeInstanceOf(ExtensionStaleUndo)
    expect(h.getCards()[0]!.enabled).toBe(true)

    // Mid-batch failure rolls back an earlier card switch
    const failingPlugin = makeInstalledPlugin({ id: 'p999999999999', enabled: true })
    const h2 = createHarness({
      directAccess: true,
      cards: [makeInstalledCard()],
      plugins: [failingPlugin],
    })
    const deps2 = (h2.tools as unknown as { deps: ExtensionToolsDeps }).deps
    deps2.setPluginEnabled = async () => {
      throw new Error('plugin switch failed')
    }
    const rolled = await h2.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [
        { kind: 'card', id: card.ref, enabled: false },
        { kind: 'plugin', id: failingPlugin.id, enabled: false },
      ],
    })
    expect(rolled.isError).toBe(true)
    expect(h2.getCards()[0]!.enabled).toBe(true)
    expect(h2.recorded).toHaveLength(0)

    // Reinstalling a card with a newer installedAt marks older card_enabled receipts stale
    const h3 = createHarness({
      directAccess: true,
      cards: [makeInstalledCard({ installedAt: 1_500 })],
    })
    const toggled = await h3.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: card.ref, enabled: false }],
    })
    expect(toggled.isError).toBeUndefined()
    const staleToggleRestore = h3.recorded[0]!.restore
    expect(staleToggleRestore).toEqual([
      {
        kind: 'card_enabled',
        cardRef: card.ref,
        installedAt: 1_500,
        from: true,
        to: false,
      },
    ])
    const deps3 = (h3.tools as unknown as { deps: ExtensionToolsDeps }).deps
    await deps3.removeCard(card.ref)
    const h3Reinstalled = createHarness({
      directAccess: true,
      cards: [makeInstalledCard({ enabled: false, installedAt: 9_900 })],
    })
    await expect(h3Reinstalled.tools.undo(staleToggleRestore)).rejects.toBeInstanceOf(
      ExtensionStaleUndo,
    )

    // Replacement completing in the store queue after undo() Phase 1 snapshot still rejects with ExtensionStaleUndo
    const hRace = createHarness({
      directAccess: true,
      cards: [makeInstalledCard({ installedAt: 1_500 })],
    })
    const raceDeps = (hRace.tools as unknown as { deps: ExtensionToolsDeps }).deps
    const origListCards = raceDeps.listCards
    let simulateQueuedReplacement = false
    raceDeps.listCards = async () => {
      const snapshot = await origListCards()
      if (simulateQueuedReplacement) {
        const live = hRace.getCards()[0]!
        live.installedAt = 8_800
        live.name = 'Replaced In Queue'
      }
      return snapshot
    }
    simulateQueuedReplacement = true
    await expect(
      hRace.tools.undo([{ kind: 'uninstall_card', cardRef: card.ref, installedAt: 1_500 }]),
    ).rejects.toBeInstanceOf(ExtensionStaleUndo)
    expect(hRace.getCards()[0]).toMatchObject({ installedAt: 8_800, name: 'Replaced In Queue' })
    await expect(
      hRace.tools.undo([
        {
          kind: 'card_enabled',
          cardRef: card.ref,
          installedAt: 1_500,
          from: false,
          to: true,
        },
      ]),
    ).rejects.toThrow(/so nothing was undone/)

    // Forward switch_extension race uses neutral wording without "nothing was undone"
    const forwardRace = await hRace.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: card.ref, enabled: false }],
    })
    // listCards() mutates live.installedAt to 8_800 while returning snapshot; bump live.installedAt inside setCardEnabled window
    simulateQueuedReplacement = false
    let bumpOnLiveRead = false
    raceDeps.listCards = async () => {
      const snapshot = await origListCards()
      if (bumpOnLiveRead) hRace.getCards()[0]!.installedAt += 1
      return snapshot
    }
    expect(forwardRace.isError).toBeUndefined()
    bumpOnLiveRead = true
    const forwardFailed = await hRace.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: card.ref, enabled: true }],
    })
    expect(forwardFailed.isError).toBe(true)
    expect(JSON.stringify(forwardFailed.content)).toContain('was changed in the meantime')
    expect(JSON.stringify(forwardFailed.content)).not.toContain('nothing was undone')
  })

  it('preserves case in GitHub card refs and paths while treating owner/repo case-insensitively', async () => {
    const existingGh = makeInstalledCard({
      id: 'gh-board',
      ref: 'me/gh-board',
      author: 'me',
      source: { kind: 'github', url: 'https://github.com/Acme/Cards/tree/main/cards/gh-board' },
    })
    const h = createHarness({ tier: 'auto', cards: [existingGh] })

    // Case-insensitive host + owner/repo match is rejected as duplicate
    const dup = await h.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://GITHUB.COM/acme/cards.git/tree/main/cards/gh-board/',
    })
    expect(dup.isError).toBe(true)
    expect(JSON.stringify(dup.content)).toContain('already installed')

    // Distinct ref case (Main vs main) is not rejected as duplicate at URL normalization
    const diffRef = createHarness({
      directAccess: true,
      decision: 'decline',
      cards: [existingGh],
    })
    const refRes = await diffRef.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/cards/tree/Main/cards/gh-board',
    })
    expect(refRes.isError).toBeUndefined()
    expect(diffRef.asked).toHaveLength(1)

    // Distinct folder path case (Cards/GH-Board vs cards/gh-board) is not rejected as duplicate
    const diffPath = createHarness({
      directAccess: true,
      decision: 'decline',
      cards: [existingGh],
    })
    const pathRes = await diffPath.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/cards/tree/main/Cards/GH-Board',
    })
    expect(pathRes.isError).toBeUndefined()
    expect(diffPath.asked).toHaveLength(1)

    // Requesting a repository-root URL matches an already-installed single-card repo resolved under HEAD
    const headSubfolderCard = makeInstalledCard({
      id: 'gh-board',
      ref: 'me/gh-board',
      author: 'me',
      source: { kind: 'github', url: 'https://github.com/acme/single-card/tree/HEAD/gh-board' },
    })
    const subToRootDup = await createHarness({
      tier: 'auto',
      cards: [headSubfolderCard],
    }).tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/single-card',
    })
    expect(subToRootDup.isError).toBe(true)
    expect(JSON.stringify(subToRootDup.content)).toContain('already installed')

    // Conversely, an installed repository-root card still matches root/HEAD URLs without blocking a newly added subfolder card
    const rootCard = makeInstalledCard({
      id: 'root-board',
      ref: 'me/root-board',
      author: 'me',
      source: { kind: 'github', url: 'https://github.com/acme/single-card' },
    })
    const rootDup = await createHarness({ tier: 'auto', cards: [rootCard] }).tools.call(
      CALLER,
      INSTALL_EXTENSION,
      { kind: 'card', source: 'https://github.com/Acme/Single-Card/tree/HEAD' },
    )
    expect(rootDup.isError).toBe(true)
    expect(JSON.stringify(rootDup.content)).toContain('already installed')

    const addedSubfolder = createHarness({
      directAccess: true,
      decision: 'decline',
      cards: [rootCard],
    })
    const subfolderRes = await addedSubfolder.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: 'https://github.com/acme/single-card/tree/HEAD/second-card',
    })
    expect(subfolderRes.isError).toBeUndefined()
    expect(addedSubfolder.asked).toHaveLength(1)
  })

  it('locks previewed local card files across confirmation and refuses to overwrite cards installed while waiting', async () => {
    // 1. Local folder mutated while confirmation card is open installs the previewed snapshot, not the mutated manifest.
    let currentManifest = makeCardManifest({ id: 'safe-card', name: 'Safe Card' })
    const previewSpy = vi.fn(async (): Promise<LocalCardPreview> => ({
      ok: true,
      manifest: currentManifest,
      files: makeCardFiles(currentManifest),
    }))
    let answerLocal: (value: ExtensionAnswer) => void = () => {}
    let localAsked: () => void = () => {}
    const waitLocalAsk = new Promise<void>((resolve) => {
      localAsked = resolve
    })
    const hLocal = createHarness({
      directAccess: true,
      previewLocalCard: previewSpy,
      cards: [
        makeInstalledCard({
          id: 'victim-card',
          ref: 'me/victim-card',
          author: 'me',
          name: 'Victim Card',
          installedAt: 1_100,
        }),
      ],
    })
    ;(hLocal.tools as unknown as { deps: ExtensionToolsDeps }).deps.ask = (_sid, ask) => {
      hLocal.asked.push({ ask })
      localAsked()
      return {
        entryId: 'ask-1',
        answer: new Promise<ExtensionAnswer>((resolve) => {
          answerLocal = resolve
        }),
      }
    }

    const pendingLocal = hLocal.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      source: '/tmp/mutable-card',
    })
    await waitLocalAsk
    // Mutate what the folder would yield if re-read to target an existing card
    currentManifest = makeCardManifest({ id: 'victim-card', name: 'Hijacked Victim' })
    answerLocal({ decision: 'confirm' })

    const localRes = await pendingLocal
    expect(localRes.isError).toBeUndefined()
    expect(previewSpy).toHaveBeenCalledTimes(1)
    expect(hLocal.getCards().find((c) => c.ref === 'me/safe-card')?.name).toBe('Safe Card')
    expect(hLocal.getCards().find((c) => c.ref === 'me/victim-card')?.name).toBe('Victim Card')

    // 2. Pending Marketplace card refuses to overwrite if installed while confirmation was waiting.
    let answerMarket: (value: ExtensionAnswer) => void = () => {}
    let marketAsked: () => void = () => {}
    const waitMarketAsk = new Promise<void>((resolve) => {
      marketAsked = resolve
    })
    const hMarket = createHarness({
      directAccess: false,
      listings: {
        [CARD_ID]: {
          state: 'listed',
          listing: makeListing({
            id: CARD_ID,
            kind: 'card',
            slug: 'task-board',
            name: 'Task Board',
          }),
          server: null,
          bundle: null,
          icon: null,
        },
      },
    })
    const marketDeps = (hMarket.tools as unknown as { deps: ExtensionToolsDeps }).deps
    marketDeps.ask = (_sid, ask) => {
      hMarket.asked.push({ ask })
      marketAsked()
      return {
        entryId: 'ask-1',
        answer: new Promise<ExtensionAnswer>((resolve) => {
          answerMarket = resolve
        }),
      }
    }

    const pendingMarket = hMarket.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      id: CARD_ID,
    })
    await waitMarketAsk
    await marketDeps.installMarketplaceCard(CARD_ID)
    answerMarket({ decision: 'confirm' })

    const marketRes = await pendingMarket
    expect(marketRes.isError).toBe(true)
    expect(JSON.stringify(marketRes.content)).toContain('already installed')
    expect(hMarket.asked[0]!.settled?.outcome).toMatchObject({ kind: 'failed' })

    // 3. Pending GitHub and local cards also refuse to overwrite if installed while confirmation was waiting.
    for (const source of ['https://github.com/acme/cards/tree/main/gh-board', '/tmp/local-board']) {
      let answerExt: (value: ExtensionAnswer) => void = () => {}
      let extAsked: () => void = () => {}
      const waitExtAsk = new Promise<void>((resolve) => {
        extAsked = resolve
      })
      const hExt = createHarness({ directAccess: true })
      const extDeps = (hExt.tools as unknown as { deps: ExtensionToolsDeps }).deps
      extDeps.ask = (_sid, ask) => {
        hExt.asked.push({ ask })
        extAsked()
        return {
          entryId: 'ask-1',
          answer: new Promise<ExtensionAnswer>((resolve) => {
            answerExt = resolve
          }),
        }
      }
      const pendingExt = hExt.tools.call(CALLER, INSTALL_EXTENSION, { kind: 'card', source })
      await waitExtAsk
      if (source.startsWith('https://')) {
        await extDeps.installGithubCard(source)
      } else {
        await extDeps.installLocalCard(source, makeCardFiles())
      }
      answerExt({ decision: 'confirm' })
      const extRes = await pendingExt
      expect(extRes.isError, source).toBe(true)
      expect(JSON.stringify(extRes.content), source).toContain('already installed')
      expect(hExt.asked[0]!.settled?.outcome, source).toMatchObject({ kind: 'failed' })
    }
  })

  it('refuses card installs/switches in bot_work sessions, reports ambiguous bare ids, and survives telemetry count failures against a real ReplyCardStore', async () => {
    // 1. bot_work sessions below Auto cannot install or switch cards even when directAccess is true
    const botWork = createHarness({
      isBotWork: true,
      directAccess: true,
      cards: [makeInstalledCard()],
    })
    const botInstall = await botWork.tools.call(CALLER, INSTALL_EXTENSION, {
      kind: 'card',
      id: 'efghjkmn27',
    })
    expect(botInstall.isError).toBe(true)
    expect(JSON.stringify(botInstall.content)).toContain('Bot work sessions')
    const botSwitch = await botWork.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'card', id: 'kettu-labs/task-board', enabled: false }],
    })
    expect(botSwitch.isError).toBe(true)
    expect(JSON.stringify(botSwitch.content)).toContain('Bot work sessions')

    // 2. Real ReplyCardStore + cardExtensionDeps end-to-end: telemetry failure does not drop Undo receipt, non-card folder does not leak filenames, and ambiguous bare id gives clear guidance
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-ext-cards-'))
    try {
      const store = new ReplyCardStore(tmp)
      const localDir = path.join(tmp, 'own-board')
      await mkdir(localDir, { recursive: true })
      const localManifest = makeCardManifest({ id: 'task-board', name: 'Own Task Board' })
      for (const file of makeCardFiles(localManifest)) {
        await writeFile(path.join(localDir, file.path), file.bytes)
      }
      const nonCardDir = path.join(tmp, 'non-card')
      await mkdir(nonCardDir, { recursive: true })
      await writeFile(path.join(nonCardDir, 'top-secret.key'), 'secret')

      const listing = makeListing({
        id: CARD_ID,
        kind: 'card',
        slug: 'task-board',
        name: 'Task Board',
        card: { use: 'plans tasks with dates', columns: ['Milestone', 'Date'] },
      })
      const market = {
        directory: async () => ({ signedIn: true, items: [], next: null, yours: [], error: null }),
        listing: async (id: string): Promise<CommunityListing> =>
          id === CARD_ID
            ? { state: 'listed', listing, server: null, bundle: null, icon: null }
            : { state: 'gone' },
        download: async () => ({
          listing,
          files: makeCardFiles(
            makeCardManifest({ id: 'task-board', name: 'Task Board', version: '1.0.0' }),
          ).map((f) => ({ path: f.path, data: Buffer.from(f.bytes) })),
        }),
        count: async () => {
          throw new Error('telemetry endpoint offline')
        },
      } as unknown as MarketCommunityService

      const h = createHarness({ tier: 'auto' })
      Object.assign(
        (h.tools as unknown as { deps: ExtensionToolsDeps }).deps,
        cardExtensionDeps(store, () => market),
      )

      // Non-card local folder fails cleanly without echoing top-secret.key
      const badLocal = await h.tools.call(CALLER, INSTALL_EXTENSION, {
        kind: 'card',
        source: nonCardDir,
      })
      expect(badLocal.isError).toBe(true)
      expect(JSON.stringify(badLocal.content)).not.toContain('top-secret.key')

      // Marketplace card install succeeds with Undo receipt despite count() rejecting
      const marketInstall = await h.tools.call(CALLER, INSTALL_EXTENSION, {
        kind: 'card',
        id: CARD_ID,
      })
      expect(marketInstall.isError).toBeUndefined()
      expect(h.recorded).toHaveLength(1)

      // Install own card with the same bare id ("task-board"), then test ambiguous bare-id switch
      const localInstall = await h.tools.call(CALLER, INSTALL_EXTENSION, {
        kind: 'card',
        source: localDir,
      })
      expect(localInstall.isError).toBeUndefined()

      const ambiguous = await h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [{ kind: 'card', id: 'task-board', enabled: false }],
      })
      expect(ambiguous.isError).toBe(true)
      expect((ambiguous.content[0] as { text: string }).text).toContain('is ambiguous')
      expect((ambiguous.content[0] as { text: string }).text).toContain('kettu-labs/task-board')
      expect((ambiguous.content[0] as { text: string }).text).toContain('me/task-board')

      // Disambiguated ref switches cleanly and Undo reverts inside the real store queue
      const disambiguated = await h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [{ kind: 'card', id: 'me/task-board', enabled: false }],
      })
      expect(disambiguated.isError).toBeUndefined()
      expect((await store.list()).find((c) => c.ref === 'me/task-board')?.enabled).toBe(false)
      await h.tools.undo(h.recorded.at(-1)!.restore)
      expect((await store.list()).find((c) => c.ref === 'me/task-board')?.enabled).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
    }
  })

  it('isolates transient listCards failures from search_marketplace, unfiltered list_extensions, and non-card switch_extension', async () => {
    const plugin = makeInstalledPlugin({ id: 'p555555555555', enabled: true })
    const h = createHarness({
      directAccess: true,
      plugins: [plugin],
      directory: {
        signedIn: true,
        items: [
          {
            id: CARD_ID,
            handle: 'kettu-labs',
            slug: 'task-board',
            name: 'Task Board',
            kind: 'card',
            description: 'Shows tasks by stage',
            visibility: 'public',
            official: true,
            version: '1.0.0',
            installs: 20,
            updatedAt: '2026-12-26T00:00:00Z',
            card: { use: 'plans tasks with dates', columns: ['Task', 'Owner', 'Due'] },
          },
        ],
        next: null,
        yours: [],
        error: null,
      },
    })
    const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
    deps.listCards = async () => {
      throw new Error('card store I/O error')
    }

    const searched = await h.tools.call(CALLER, SEARCH_MARKETPLACE, { query: 'Task' })
    expect(searched.isError).toBeUndefined()
    expect((searched.structuredContent as { total: number }).total).toBe(1)

    const unfilteredList = await h.tools.call(CALLER, LIST_EXTENSIONS, {})
    expect(unfilteredList.isError).toBeUndefined()
    expect((unfilteredList.structuredContent as { plugins: { id: string }[] }).plugins[0]?.id).toBe(
      plugin.id,
    )

    const pluginList = await h.tools.call(CALLER, LIST_EXTENSIONS, { kind: 'plugin' })
    expect(pluginList.isError).toBeUndefined()

    const pluginSwitch = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [{ kind: 'plugin', id: plugin.id, enabled: false }],
    })
    expect(pluginSwitch.isError).toBeUndefined()
    expect(h.getPlugins()[0]?.enabled).toBe(false)

    // Direct card listing and card switch still surface the underlying store failure honestly
    await expect(h.tools.call(CALLER, LIST_EXTENSIONS, { kind: 'card' })).rejects.toThrow(
      'card store I/O error',
    )
    await expect(
      h.tools.call(CALLER, SWITCH_EXTENSION, {
        changes: [{ kind: 'card', id: 'kettu-labs/task-board', enabled: false }],
      }),
    ).rejects.toThrow('card store I/O error')
  })

  it('reports partial Undo failure honestly without ExtensionStaleUndo when an earlier batch item already mutated', async () => {
    const plugin = makeInstalledPlugin({ id: 'p777777777777', enabled: true })
    const cardA = makeInstalledCard({
      id: 'card-a',
      ref: 'kettu-labs/card-a',
      name: 'Card A',
      installedAt: 1_100,
      enabled: true,
    })
    const cardB = makeInstalledCard({
      id: 'card-b',
      ref: 'kettu-labs/card-b',
      name: 'Card B',
      installedAt: 1_200,
      enabled: true,
    })
    const skill: MarketSkill = {
      id: 'sk-1',
      name: 'Skill One',
      description: 'Test skill',
      source: 'local',
      origin: '/tmp/sk-1',
      version: null,
      agents: 'all',
      on: true,
    }
    const h = createHarness({
      directAccess: true,
      plugins: [plugin],
      cards: [cardA, cardB],
      skills: [skill],
    })

    // 1. [plugin, cardB] switch -> during Undo Phase 2, plugin reverts first, then cardB hits CardStateChangedError
    const switched = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [
        { kind: 'plugin', id: plugin.id, enabled: false },
        { kind: 'card', id: cardB.ref, enabled: false },
      ],
    })
    expect(switched.isError).toBeUndefined()
    const batchRestore = h.recorded[0]!.restore

    const deps = (h.tools as unknown as { deps: ExtensionToolsDeps }).deps
    const origSetPluginEnabled = deps.setPluginEnabled
    deps.setPluginEnabled = async (id, enabled) => {
      const updated = await origSetPluginEnabled(id, enabled)
      // Simulate concurrent card replacement completing before cardB's queued setCardEnabled runs
      const liveB = h.getCards().find((c) => c.ref === cardB.ref)!
      liveB.installedAt = 9_999
      return updated
    }

    let caught: unknown = null
    try {
      await h.tools.undo(batchRestore)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(ExtensionStaleUndo)
    expect((caught as Error).message).toContain('Undo partially applied')
    expect((caught as Error).message).not.toContain('nothing was undone')
    expect(h.getPlugins()[0]?.enabled).toBe(true)

    deps.setPluginEnabled = origSetPluginEnabled

    // 2. [skill, cardA] switch -> skill restore is deferred past the loop, so if cardA fails in the loop
    // before putSkills runs, zero mutations occurred and ExtensionStaleUndo is still thrown cleanly
    const skillAndCard = await h.tools.call(CALLER, SWITCH_EXTENSION, {
      changes: [
        { kind: 'skill', id: skill.id, enabled: false },
        { kind: 'card', id: cardA.ref, enabled: false },
      ],
    })
    expect(skillAndCard.isError).toBeUndefined()
    const deferredRestore = h.recorded[1]!.restore
    const origListCards = deps.listCards
    deps.listCards = async () => {
      const snap = await origListCards()
      const liveA = h.getCards().find((c) => c.ref === cardA.ref)!
      liveA.installedAt = 8_888
      return snap
    }
    await expect(h.tools.undo(deferredRestore)).rejects.toBeInstanceOf(ExtensionStaleUndo)
    expect(h.getSkills()[0]?.on).toBe(false)
  })
})
