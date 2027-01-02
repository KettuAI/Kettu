import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommunityListing } from '@shared/market-community'
import { MARKET_ICON_LIMITS, type MarketListing } from '@shared/market-publish'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { PluginRecall } from '@shared/plugin-recalls'
import { PLUGIN_STATUS_CHARS, pluginItemId, pluginState } from '@shared/plugins'
import { applyListEdit, DEFAULT_SETTINGS } from '@shared/settings'
import { hostSettings } from '../../main/settings-schema'
import { usableWorkflow } from '@shared/workflow'
import { MarketSkillsService, skillFolder, skillsCatalogFile } from '../marketplace/skills'
import { createExec, type Exec } from '../git/exec'
import { t } from '../i18n'
import { checkFolder } from '../marketplace/publish-check'
import { emptyWorkflowsFile, WorkflowLibrary } from '../workflow/library'
import { claudePluginFiles } from './claude-plugin-fixture'
import { convertFolder } from './convert'
import type { RecallSource } from './recall-hold'
import { addedAccess } from './access'
import { MissingGitPlugins } from './git-recovery'
import { pluginId, PluginsService, type PluginSettings } from './service'
import { emptyPluginsFile, parsePluginsFile, pluginsFile, type PluginsFile } from './store'

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
const LISTING = 'abcdefghij'
const WORKFLOW = `format: 1
name: Quick fix
steps:
  - id: fix
    name: Fix
    prompt: Fix it.
    outcomes:
      - name: Done
        end: done
`
const log = () => {}

type Files = Record<string, string>

function packageFiles(extra: Files = {}, entry: Record<string, unknown> = {}): Files {
  return {
    'plugin.json': JSON.stringify({
      $schema: SCHEMA,
      name: 'review-kit',
      version: '1.0.0',
      extensions: { 'sh.kettu': { format: 1, ...entry } },
    }),
    'skills/review/SKILL.md': '---\nname: review\ndescription: Reviews a change.\n---\nReview.\n',
    'skills/review/notes.md': 'Notes.',
    'mcp.json': JSON.stringify({
      $schema: MCP_SCHEMA,
      mcpServers: {
        tracker: { type: 'streamable-http', url: 'https://tracker.example.com/mcp' },
        local: { type: 'stdio', command: './bin/server', args: ['${PLUGIN_DATA}'] },
      },
    }),
    'bin/server': '#!/bin/sh\n',
    'sh.kettu/commands/ship.md': '---\ndescription: Ships it.\n---\nShip.',
    'sh.kettu/roles/reviewer.md': '---\ndescription: Reviews.\n---\nBe strict.',
    'sh.kettu/workflows/quick.yaml': WORKFLOW,
    'sh.kettu/themes/dusk.json': '{"name":"Dusk"}',
    'sh.kettu/templates/note.html': '<p></p>',
    ...extra,
  }
}

async function writeTree(dir: string, files: Files): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(dir, ...name.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, text)
  }
}

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugins-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A host's libraries around the service: the settings' lists, the skills on disk, the workflows. */
async function host(
  data: PluginsFile = emptyPluginsFile(),
  options: {
    userDataPath?: string
    beforeLoad?: () => void
    readOnly?: boolean
    flushWritten?: () => Promise<boolean>
    exec?: Exec
    appVersion?: string
    autoUpdateSafeExtensions?: boolean
    removeDir?: (dir: string) => Promise<void>
    onRemoved?: (id: string) => void | Promise<void>
    onChanged?: () => void
    onLog?: (level: string, message: string) => void
    recalls?: RecallSource
  } = {},
) {
  const dir = options.userDataPath ?? root
  const settings = { skills: [] as MarketSkill[], servers: [] as MarketServer[] }
  let autoUpdateSafe = options.autoUpdateSafeExtensions ?? true
  let saved = structuredClone(data)
  // What the Kettu Marketplace lists under the one listing, as the service would download it.
  const market = { version: '1.0.0', files: packageFiles() }
  const counted: string[] = []
  // What the host is told of a plugin's settings and removal, and the secrets its store holds.
  const told = {
    switches: [] as boolean[][],
    removed: [] as string[],
    settings: [] as string[],
    secrets: [] as string[],
    keptSecrets: [] as string[],
    purged: [] as string[],
  }
  const skills = new MarketSkillsService({
    userDataPath: dir,
    file: skillsCatalogFile(dir, log),
    log,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    home: dir,
    settings: () => settings.skills,
    agents: () => [],
    configFolder: () => null,
    codexSkills: async () => null,
    kettu: async () => {
      throw new Error('not used')
    },
  })
  const workflowDir = path.join(dir, 'workflows')
  let workflowsSaved = emptyWorkflowsFile()
  const library: WorkflowLibrary = new WorkflowLibrary({
    dir: workflowDir,
    file: {
      load: async () => structuredClone(workflowsSaved),
      save: (value) => {
        workflowsSaved = structuredClone(value)
      },
      flush: async () => {},
    },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log,
    pluginOn: (id) => plugins.on(id),
  })
  await library.load()
  const listing = (): MarketListing => ({
    id: LISTING,
    handle: 'bea',
    slug: 'review-kit',
    name: 'Review kit',
    kind: 'agent-plugin',
    description: 'Reviews.',
    visibility: 'public',
    official: false,
    version: market.version,
    versions: [market.version],
    installs: 0,
    updatedAt: '2026-01-01T00:00:00Z',
    mine: false,
  })
  const plugins: PluginsService = new PluginsService({
    userDataPath: dir,
    exec: options.exec,
    file: {
      readOnly: options.readOnly,
      flushWritten: options.flushWritten,
      load: async () => {
        options.beforeLoad?.()
        return structuredClone(saved)
      },
      save: (value) => {
        saved = structuredClone(value)
      },
      flush: async () => {},
    },
    log: (level, message) => {
      options.onLog?.(level, message)
    },
    appVersion: options.appVersion ?? '0.3.0',
    settings: async () => ({ skills: [...settings.skills], servers: [...settings.servers] }),
    editSettings: async (edit) => {
      if (edit.skills) settings.skills = applyListEdit(settings.skills, edit.skills)
      if (edit.servers) settings.servers = applyListEdit(settings.servers, edit.servers)
      told.switches.push([...settings.skills, ...settings.servers].map((item) => item.on))
    },
    keepSkill: (id, name, files) => skills.keepFiles(id, name, files),
    recovery: { skills, workflows: library },
    workflows: {
      install: (text, origin) => library.installPlugin(text, origin),
      remove: (id, keep) => library.removePlugin(id, keep),
      changed: () => library.pluginChanged(),
    },
    kettu: async () => ({
      listing: listing(),
      files: Object.entries(market.files).map(([name, text]) => ({
        path: name,
        data: Buffer.from(text),
      })),
    }),
    listing: async (): Promise<CommunityListing> => ({
      state: 'listed',
      listing: listing(),
      server: null,
      bundle: null,
    }),
    count: (id, version, reason) => counted.push(`${reason} ${id} ${version}`),
    secretsSet: () => told.secrets,
    removed: async (id, removal) => {
      told.removed.push(id)
      if (removal?.keepSecrets) told.keptSecrets.push(id)
      await options.onRemoved?.(id)
    },
    purged: (id) => {
      told.purged.push(id)
    },
    settingChanged: (id, key) => {
      told.settings.push(`${id}:${key}`)
    },
    autoUpdateSafeExtensions: () => autoUpdateSafe,
    changed: () => {
      options.onChanged?.()
    },
    ...(options.removeDir ? { removeDir: options.removeDir } : {}),
    ...(options.recalls ? { recalls: options.recalls } : {}),
  })
  await plugins.load()
  const skillFile = (id: string, name: string): string =>
    path.join(dir, 'marketplace', 'skills', skillFolder(id), name, 'SKILL.md')
  return {
    plugins,
    exec: options.exec,
    settings,
    library,
    market,
    counted,
    told,
    saved: () => saved,
    skillFile,
    setAutoUpdateSafe: (next: boolean) => {
      autoUpdateSafe = next
    },
  }
}

async function installFolder(h: Awaited<ReturnType<typeof host>>, files = packageFiles()) {
  const folder = path.join(root, 'source')
  await writeTree(folder, files)
  const plan = await h.plugins.inspect({ kind: 'local', path: folder })
  return { folder, plan, plugin: await h.plugins.install(plan.token) }
}

const fromMarket = { kind: 'kettu', id: LISTING } as const

async function gitFixture(recalls?: RecallSource) {
  const repo = path.join(root, 'repo')
  await mkdir(repo)
  const { exec } = createExec(() => process.env)
  const run = async (...args: string[]) => {
    const result = await exec(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        ...args,
      ],
      {
        cwd: repo,
        timeoutMs: 10000,
      },
    )
    expect(result.code, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  await run('init', '--initial-branch=main', '--template=')
  const commit = async (version: string, script = false, permissions = ['tools']) => {
    const manifest = {
      $schema: SCHEMA,
      name: 'review-kit',
      version,
      ...(script
        ? {
            extensions: {
              'sh.kettu': {
                format: 1,
                script: './sh.kettu/main.js',
                api: 1,
                permissions,
              },
            },
          }
        : {}),
    }
    await writeTree(repo, {
      'kit/plugin.json': JSON.stringify(manifest),
      ...(script ? { 'kit/sh.kettu/main.js': 'export {}' } : {}),
    })
    await run('add', '--', '.')
    await run('commit', '--no-gpg-sign', '-m', version)
  }
  const source = { kind: 'git', url: 'git@forge:team/repo.git', ref: 'main', path: 'kit' } as const
  const transport = {
    offline: false,
    clones: 0,
    onClone: undefined as (() => Promise<void>) | undefined,
  }
  const h = await host(undefined, {
    recalls,
    exec: async (file, args, options) => {
      if (!args.includes(source.url)) return exec(file, args, options)
      expect(args[args.indexOf(source.url) - 1]).toBe('--')
      if (args.includes('clone')) {
        transport.clones++
        await transport.onClone?.()
        expect(args).toContain('--bare')
      } else expect(args).toContain('ls-remote')
      expect(args).toContain('core.hooksPath=/dev/null')
      expect(options.env?.GIT_ALLOW_PROTOCOL).toBe('https:ssh')
      if (transport.offline)
        return { code: 128, stdout: '', stderr: source.url, message: source.url, failure: null }
      // Replace only the transport: clone a real local fixture with the same options.
      return exec(
        file,
        args.map((arg) => (arg === source.url ? repo : arg)),
        { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } },
      )
    },
  })
  await writeTree(repo, {
    'kit/mcp.json': JSON.stringify({
      $schema: MCP_SCHEMA,
      mcpServers: { review: { type: 'streamable-http', url: 'https://tracker.example.org/mcp' } },
    }),
    'kit/skills/review/SKILL.md': packageFiles()['skills/review/SKILL.md']!,
  })
  await commit('1.0.0')
  await run('tag', '--no-sign', 'v1')
  return { h, repo, run, source, commit, transport }
}

async function restartPlugins(
  h: Awaited<ReturnType<typeof host>>,
  saved = JSON.parse(JSON.stringify(h.saved())),
) {
  h.plugins.stop()
  const reopened = await host(parsePluginsFile(saved) as PluginsFile)
  Object.assign(reopened.settings, h.settings)
  return reopened
}

it.each(['intact', 'missing', 'removed', 'removed without settings'])(
  'keeps Git access when packaged items become script registrations: %s',
  async (scenario) => {
    const { h, run, repo, commit, source } = await gitFixture()
    const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
    const server = {
      on: scenario.startsWith('removed'),
      agents: ['pi'],
      projects: { mode: 'only', paths: [repo] },
      terminal: false,
      toolsOff: ['publish'],
    }
    const skill = { on: true, agents: ['codex'], projects: { mode: 'except', paths: [repo] } }
    Object.assign(h.settings.servers[0]!, server)
    Object.assign(h.settings.skills[0]!, skill)
    await run('rm', '--', 'kit/mcp.json', 'kit/skills/review/SKILL.md')
    await commit('1.1.0', true, ['extensions.register'])
    await h.plugins.install((await h.plugins.inspect(source)).token)
    const saved = JSON.parse(JSON.stringify(h.saved()))
    if (scenario === 'missing') delete saved.plugins[id].previous.removed
    let active = await restartPlugins(h, saved)
    await active.plugins.extensions.addServer(id, 'review', {
      type: 'streamable-http',
      url: 'https://tracker.example.org/mcp',
    })
    await active.plugins.extensions.addSkill(id, {
      files: [
        {
          path: 'SKILL.md',
          data: Buffer.from(packageFiles()['skills/review/SKILL.md']!),
          mode: 0o644,
        },
      ],
    })
    const closed = { on: false, agents: [] }
    const check = () => {
      expect(active.settings.servers[0]).toMatchObject(scenario === 'missing' ? closed : server)
      expect(active.settings.skills[0]).toMatchObject(scenario === 'missing' ? closed : skill)
    }
    check()
    if (scenario.startsWith('removed')) {
      Object.assign(server, { on: false, agents: ['codex'], toolsOff: ['delete'] })
      Object.assign(skill, { on: false, agents: ['pi'] })
      Object.assign(active.settings.servers[0]!, server)
      Object.assign(active.settings.skills[0]!, skill)
      if (scenario === 'removed without settings') {
        active.settings.servers = []
        active.settings.skills = []
      }
      await active.plugins.extensions.remove(id, 'mcp', 'review')
      await active.plugins.extensions.remove(id, 'skill', 'review')
      active = await restartPlugins(active)
    }
    await active.plugins.rollBack(id)
    if (scenario === 'removed without settings') {
      expect(active.settings.servers[0]).toMatchObject({ ...closed, terminal: false })
      expect(active.settings.skills[0]).toMatchObject(closed)
      return
    }
    check()
  },
  30000,
)

it.each(['unchanged', 'edited', 'missing', 'invalid', 'second update', 'first in new version'])(
  'keeps Git access when a script moves its MCP program before rollback: %s',
  async (scenario) => {
    const { h, repo, source, commit, run } = await gitFixture()
    const permissions = ['extensions.register']
    await writeTree(repo, { 'kit/bin/old': 'old' })
    await commit('1.1.0', true, permissions)
    const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
    const register = (service: PluginsService, command: string) =>
      service.extensions.addServer(id, 'dynamic', { type: 'stdio', command })
    const firstInNew = scenario === 'first in new version'
    const restricted = {
      on: false,
      agents: ['pi'],
      projects: { mode: 'only', paths: [repo] },
      toolsOff: ['publish'],
      terminal: false,
    }
    const serverId = pluginItemId(id, 'dynamic')
    if (!firstInNew) {
      await register(h.plugins, './bin/old')
      Object.assign(
        h.settings.servers.find((item) => item.id === serverId)!,
        restricted,
      )
    }
    await run('mv', 'kit/bin/old', 'kit/bin/new')
    await commit('1.2.0', true, permissions)
    const [pending] = await h.plugins.checkUpdates()
    await h.plugins.applyUpdate(id, (pending!.held ?? pending!.availableUpdate)!.revision)
    expect(h.settings.servers.some((item) => item.id === serverId)).toBe(false)
    if (scenario === 'second update') {
      await commit('1.3.0', true, permissions)
      await h.plugins.install((await h.plugins.inspect(source)).token)
    }
    const saved = JSON.parse(JSON.stringify(h.saved()))
    const previous = saved.plugins[id].previous
    if (scenario === 'missing') delete previous.removed
    if (scenario === 'invalid') delete previous.removed.servers[serverId].projects
    const active = await restartPlugins(h, saved)
    await register(active.plugins, './bin/new')
    const current = active.settings.servers.find((item) => item.id === serverId)!
    if (firstInNew) Object.assign(current, restricted)
    const expected =
      scenario === 'missing' || scenario === 'invalid'
        ? { on: false, agents: [], terminal: false }
        : restricted
    expect(current).toMatchObject(expected)
    let latest = expected
    if (scenario === 'edited') {
      latest = { ...restricted, on: true, agents: ['codex'], toolsOff: ['delete'] }
      Object.assign(current, latest)
    }
    await active.plugins.rollBack(id)
    const reopened = await restartPlugins(active)
    await register(reopened.plugins, scenario === 'second update' ? './bin/new' : './bin/old')
    expect(reopened.settings.servers.find((item) => item.id === serverId)).toMatchObject(latest)
  },
  30000,
)

const dynamicServer = { type: 'streamable-http', url: 'https://dynamic.example.org/mcp' }
const dynamicSkill = '---\nname: dynamic\ndescription: Check.\n---\nCheck.'

async function registerDynamic(plugins: PluginsService, id: string) {
  await plugins.extensions.addServer(id, 'dynamic', dynamicServer)
  await plugins.extensions.addSkill(id, {
    files: [{ path: 'SKILL.md', data: Buffer.from(dynamicSkill), mode: 0o644 }],
  })
}

it.each([
  'menu',
  'restart',
  'missing',
  'invalid',
  'missing after rollback',
  'another update',
  'packaged',
])(
  'restores Git access when a script registers items after rollback: %s',
  async (scenario) => {
    const { h, repo, source, commit } = await gitFixture()
    await commit('1.1.0', true, ['extensions.register'])
    const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
    await registerDynamic(h.plugins, id)
    const server = h.settings.servers.find((item) => item.name === 'dynamic')!
    const skill = h.settings.skills.find((item) => item.name === 'dynamic')!
    server.on = false
    server.agents = ['pi']
    server.projects = { mode: 'only', paths: [repo] }
    server.toolsOff = ['publish']
    server.terminal = false
    skill.agents = ['codex']
    skill.projects = { mode: 'except', paths: [repo] }
    if (scenario === 'packaged') {
      await writeTree(repo, {
        'kit/skills/dynamic/SKILL.md': dynamicSkill,
        'kit/mcp.json': JSON.stringify({
          $schema: MCP_SCHEMA,
          mcpServers: { dynamic: dynamicServer },
        }),
      })
    }
    await commit('1.2.0', true, [])
    const [pending] = await h.plugins.checkUpdates()
    await h.plugins.applyUpdate(id, (pending!.held ?? pending!.availableUpdate)!.revision)
    if (scenario === 'packaged') {
      const current = h.settings.servers.find((item) => item.id === server.id)!
      current.agents = ['codex']
      server.agents = ['codex']
      h.settings.skills.find((item) => item.id === skill.id)!.on = false
      skill.on = false
    } else {
      expect(h.settings.servers.some((item) => item.id === server.id)).toBe(false)
      expect(h.settings.skills.some((item) => item.id === skill.id)).toBe(false)
      expect(JSON.stringify(h.saved())).not.toContain(dynamicServer.url)
    }
    let active = h
    if (scenario !== 'menu' && scenario !== 'another update') {
      const saved = JSON.parse(JSON.stringify(h.saved()))
      const previous = saved.plugins[id].previous
      if (scenario === 'missing') delete previous.removed
      if (scenario === 'invalid') {
        delete previous.removed.skills[skill.id].agents
        previous.removed.servers[server.id].projects = { mode: 'only', paths: ['relative'] }
      }
      active = await restartPlugins(h, saved)
    }
    await active.plugins.rollBack(id)
    if (scenario === 'another update') {
      await commit('1.3.0', true, ['extensions.register'])
      await active.plugins.install((await active.plugins.inspect(source)).token)
      server.version = skill.version = '1.3.0'
    }
    if (scenario !== 'menu') {
      const saved = JSON.parse(JSON.stringify(active.saved()))
      expect(JSON.stringify(saved)).not.toContain(dynamicServer.url)
      if (scenario === 'missing after rollback') delete saved.plugins[id].pendingAccess.choices
      active = await restartPlugins(active, saved)
    }
    await registerDynamic(active.plugins, id)
    expect(active.saved().plugins[id]!.pendingAccess).toBeUndefined()
    const restored = active.settings.servers.find((item) => item.id === server.id)!
    const restoredSkill = active.settings.skills.find((item) => item.id === skill.id)!
    if (scenario.startsWith('missing') || scenario === 'invalid') {
      expect(restored).toMatchObject({ on: false, agents: [], terminal: false })
      expect(restoredSkill).toMatchObject({ on: false, agents: [] })
    } else {
      expect(restored).toEqual(server)
      expect(restoredSkill).toEqual(skill)
    }
    restoredSkill.on = false
    if (scenario === 'restart') {
      await active.plugins.extensions.remove(id, 'mcp', 'dynamic')
      await active.plugins.extensions.remove(id, 'skill', 'dynamic')
      active = await restartPlugins(active)
    }
    await registerDynamic(active.plugins, id)
    expect(active.settings.servers.find((item) => item.id === server.id)).toEqual(restored)
    expect(active.settings.skills.find((item) => item.id === skill.id)).toEqual(restoredSkill)
    expect(await active.plugins.extensions.addServer(id, 'new', dynamicServer)).toMatchObject({
      on: true,
      agents: 'all',
    })
  },
  30000,
)

it.each(['menu', 'restart', 'server only', 'missing', 'invalid'])(
  'keeps Git rollback item access bounded: %s',
  async (scenario) => {
    const { h, repo, run, source, commit } = await gitFixture()
    const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
    const server = h.settings.servers[0]!
    server.on = scenario === 'server only'
    server.agents = ['pi']
    server.projects = { mode: 'only', paths: [repo] }
    server.toolsOff = ['publish']
    server.terminal = false
    const skill = h.settings.skills[0]!
    expect(skill.id).toBe(server.id)
    skill.on = !server.on
    skill.agents = ['codex']
    skill.projects = { mode: 'except', paths: [repo] }
    await run('rm', '--', 'kit/mcp.json', 'kit/skills/review/SKILL.md')
    await commit('1.1.0')
    const [pending] = await h.plugins.checkUpdates()
    const updated = await h.plugins.applyUpdate(id, pending!.availableUpdate!.revision)
    expect(h.settings).toEqual({ skills: [], servers: [] })
    expect(updated.previous).not.toHaveProperty('removed')
    let active = h
    if (scenario !== 'menu') {
      await h.plugins.setEnabled(id, false)
      const saved = JSON.parse(JSON.stringify(h.saved()))
      const previous = saved.plugins[id].previous
      expect(JSON.stringify(previous)).not.toContain('tracker.example.org')
      if (scenario === 'missing') delete previous.removed
      if (scenario === 'invalid') {
        previous.removed.skills[skill.id].projects = { mode: 'only', paths: ['relative'] }
        delete previous.removed.servers[server.id].agents
      }
      active = await restartPlugins(h, saved)
    }
    await active.plugins.rollBack(id)
    if (scenario !== 'menu') {
      expect(active.settings.skills[0]?.on).toBe(false)
      active = await restartPlugins(active)
      await active.plugins.setEnabled(id, true)
    }
    if (scenario === 'missing' || scenario === 'invalid') {
      expect(active.settings.servers[0]).toMatchObject({ on: false, agents: [] })
      expect(active.settings.skills[0]).toMatchObject({ on: false, agents: [] })
    } else {
      expect(active.settings.servers).toEqual([server])
      expect(active.settings.skills).toEqual([skill])
    }
    expect(active.saved().plugins[id]!.previous).toBeNull()
  },
  30000,
)

it.each([false, true])(
  'unblocks Git items once a failed inventory read recovers (read-only: %s)',
  async (readOnly) => {
    const { h, source } = await gitFixture()
    await h.plugins.install((await h.plugins.inspect(source)).token)
    h.plugins.stop()
    const missing = new MissingGitPlugins()
    const server = h.settings.servers[0]!
    let blocked = true
    const onChanged = vi.fn(() => {
      missing.restored(reopened.plugins)
    })
    const reopened = await host(h.saved(), {
      readOnly,
      onChanged,
      beforeLoad: () => {
        if (blocked) throw new Error('EIO')
      },
    })
    const settings = {
      ...hostSettings(DEFAULT_SETTINGS, 'en'),
      marketplace: { skills: [], mcp: [server] },
    }
    await missing.load(reopened.plugins, settings)
    expect(missing.blocks(server.id)).toBe(true)
    await reopened.plugins.list()
    expect(onChanged).not.toHaveBeenCalled()
    blocked = false
    await Promise.all([reopened.plugins.list(), reopened.plugins.list()])
    expect(missing.blocks(server.id)).toBe(false)
    expect(onChanged).toHaveBeenCalledOnce()
  },
)

it('holds recalled Git scripts and servers before publishing a recovered inventory', async () => {
  const { h, source, commit } = await gitFixture()
  await commit('1.1.0', true)
  const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
  const server = h.settings.servers[0]!
  const recall: PluginRecall = {
    id: 'r-1',
    reason: { en: 'Recalled', 'zh-CN': '召回' },
    recalledAt: 1,
    fingerprints: [await h.plugins.fingerprint(id)],
  }
  h.plugins.stop()
  const missing = new MissingGitPlugins()
  let blocked = true
  let read = false
  const seen: boolean[] = []
  const reopened = await host(h.saved(), {
    beforeLoad: () => {
      if (blocked) throw new Error('EIO')
    },
    recalls: {
      read: async () => {
        read = true
      },
      list: () => (read ? { version: 1, updatedAt: 1, recalls: [recall] } : null),
      fresh: async () => {},
    },
    onChanged: () => {
      missing.restored(reopened.plugins)
      seen.push(reopened.plugins.scripts().length > 0 || !missing.blocks(server.id))
    },
  })
  await missing.load(reopened.plugins, {
    ...hostSettings(DEFAULT_SETTINGS, 'en'),
    marketplace: { skills: [], mcp: [server] },
  })
  blocked = false
  expect((await reopened.plugins.view(id)).enabled).toBe(false)
  expect(seen).toEqual([false])
  await reopened.plugins.setEnabled(id, true, recall.id)
  expect(missing.blocks(server.id)).toBe(false)
})

it('re-reads the original inventory before installing after a temporary read failure', async () => {
  const first = await host()
  const { plugin } = await installFolder(first)
  const original = first.saved()
  first.plugins.stop()
  let blocked = true
  const reopened = await host(original, {
    beforeLoad: () => {
      if (blocked) throw new Error('EIO')
    },
  })
  const install = async () =>
    reopened.plugins.install((await reopened.plugins.inspect(fromMarket)).token)
  await expect(install()).rejects.toMatchObject({ code: 'unavailable' })
  expect(reopened.saved()).toEqual(original)
  blocked = false
  const added = await install()
  expect(reopened.saved().plugins[plugin.id]).toEqual(original.plugins[plugin.id])
  expect(reopened.saved().plugins[added.id]).toBeDefined()
  expect(reopened.saved().recovering).toBeUndefined()
})

it('allows a confirmed fresh install after corruption without losing the backup', async () => {
  const file = pluginsFile(root, log)
  expect(await file.load()).toEqual(emptyPluginsFile())
  const { h: first, source } = await gitFixture()
  const original = await first.plugins.install((await first.plugins.inspect(fromMarket)).token)
  first.plugins.stop()
  await mkdir(path.dirname(file.file), { recursive: true })
  await writeFile(file.file, '{')
  expect((await file.load()).recovering).toEqual([original.id])
  await file.flush()
  expect(existsSync(file.file)).toBe(false)
  expect(existsSync(file.backupPath!)).toBe(true)
  const reopened = pluginsFile(root, log)
  const h = await host(await reopened.load(), { exec: first.exec })
  const missing: string[] = []
  expect(await h.plugins.listForSync(missing)).toEqual([])
  expect(missing).toEqual([original.id])
  const plan = await h.plugins.inspect(source)
  expect(h.saved().recovering).toEqual([original.id])
  await h.plugins.install(plan.token)
  reopened.save(h.saved())
  await reopened.flush()
  const again = await host(await pluginsFile(root, log).load())
  expect(await again.plugins.listForSync()).toEqual([])
  const { id } = await again.plugins.install((await again.plugins.inspect(fromMarket)).token)
  expect(await readFile(file.backupPath!, 'utf8')).toBe('{')
  expect(await again.plugins.listForSync()).toMatchObject([{ id }])
  expect(again.saved().recovering).toBeUndefined()
})

it('keeps Marketplace data through failed recovery and disallows uninstall as recovery undo', async () => {
  const first = await host()
  const original = await first.plugins.install((await first.plugins.inspect(fromMarket)).token)
  expect(original).not.toHaveProperty('recovered')
  const { id } = original
  const old = first.plugins.packageDirOf(id)!
  const data = path.join(first.plugins.dataDir(id), 'mine')
  await writeFile(data, 'keep')
  first.settings.skills[0]!.on = false
  const active = await restartPlugins(first, { ...emptyPluginsFile(), recovering: [id] })
  const { token } = await active.plugins.inspect(fromMarket)
  vi.spyOn(active.library, 'recoverPlugin').mockRejectedValueOnce(new Error('disk full'))
  await expect(active.plugins.install(token)).rejects.toThrow('disk full')
  expect(existsSync(old)).toBe(true)
  expect(await readFile(data, 'utf8')).toBe('keep')
  expect(active.saved().recovering).toEqual([id])
  expect(active.settings).toEqual(first.settings)
  const restored = await active.plugins.install(token)
  expect(restored).toMatchObject({ id, recovered: true })
  expect(restored.undoInstall).toBeUndefined()
  expect(active.saved().recovering).toBeUndefined()
  expect(active.settings.skills[0]?.on).toBe(false)
  expect(await readFile(data, 'utf8')).toBe('keep')
  expect(active.told.removed).toEqual([])
  expect(active.told.purged).toEqual([])
})

it('keeps script registration restrictions across Marketplace recovery and restart', async () => {
  const first = await host()
  first.market.files = packageFiles(
    { 'sh.kettu/main.js': 'export {}' },
    { script: './sh.kettu/main.js', api: 1, permissions: ['extensions.register'] },
  )
  const { id } = await first.plugins.install((await first.plugins.inspect(fromMarket)).token)
  const entry = { type: 'streamable-http', url: 'https://tracker.example.org/extra' }
  await first.plugins.extensions.addServer(id, 'extra', entry)
  const access = { on: false, agents: ['pi'], toolsOff: ['post'], terminal: false }
  const extra = (item: MarketServer) => item.id === pluginItemId(id, 'extra')
  Object.assign(first.settings.servers.find(extra)!, access)
  const active = await restartPlugins(first, { ...emptyPluginsFile(), recovering: [id] })
  active.market.files = first.market.files
  await active.plugins.install((await active.plugins.inspect(fromMarket)).token)
  const restarted = await restartPlugins(active)
  await restarted.plugins.extensions.addServer(id, 'extra', entry)
  expect(restarted.settings.servers.find(extra)).toMatchObject(access)
})

it('syncs unrelated plugins past local, delisted and leftover folders after corruption', async () => {
  const first = await host()
  const { plugin } = await installFolder(first)
  const lost = await first.plugins.install((await first.plugins.inspect(fromMarket)).token)
  first.plugins.stop()
  await mkdir(first.plugins.folderOf('p000000000000'), { recursive: true })
  const file = pluginsFile(root, log)
  await mkdir(path.dirname(file.file), { recursive: true })
  await writeFile(file.file, '{')
  const { plugins } = await host(await file.load())
  const item = {
    id: `kettu:${LISTING}`,
    source: fromMarket,
    name: lost.contents.name,
    title: lost.contents.title,
    version: lost.contents.version,
    revision: lost.revision,
    origin: lost.origin,
    enabled: true,
    values: {},
    hasScript: false,
    hasNativeBinary: true,
    permissions: [],
    needsCredentials: false,
  }
  expect((await plugins.syncUpsert(item)).status).toBe('skipped')
  const source = { kind: 'kettu', id: 'klmnopqrst' } as const
  expect((await plugins.syncUpsert({ ...item, source, id: `kettu:${source.id}` })).status).toBe(
    'installed',
  )
  const missing: string[] = []
  expect(await plugins.listForSync(missing)).toMatchObject([{ source }])
  expect(missing).toContain(lost.id)
  expect(existsSync(plugins.folderOf(plugin.id))).toBe(true)
})

it('resumes sync after restoring public plugins even when the Git remote is gone', async () => {
  const { h, source, transport } = await gitFixture()
  const git = await h.plugins.install((await h.plugins.inspect(source)).token)
  const original = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
  h.plugins.stop()
  transport.offline = true
  const file = pluginsFile(root, log)
  await mkdir(path.dirname(file.file), { recursive: true })
  await writeFile(file.file, '{')
  const reopened = await host(await file.load(), { exec: h.exec })
  expect(reopened.saved().recovering).toEqual([original.id])
  await reopened.plugins.install((await reopened.plugins.inspect(fromMarket)).token)
  const after = await restartPlugins(reopened)
  expect(await after.plugins.listForSync()).toMatchObject([{ id: original.id }])
  expect(existsSync(h.plugins.folderOf(git.id))).toBe(true)
  expect(await readFile(file.backupPath!, 'utf8')).toBe('{')
  expect(transport.clones).toBe(1)
})

it.each(['inventory', 'record'])(
  'protects data and reconciles Marketplace items when recovering a Git %s',
  async (damage) => {
    const { h, source, repo, run, commit } = await gitFixture()
    const extra = 'kit/skills/second/SKILL.md'
    const second = '---\nname: second\ndescription: Another skill.\n---\nOriginal.\n'
    await writeTree(repo, { [extra]: second })
    await commit('1.0.1')
    const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
    const data = path.join(h.plugins.dataDir(id), 'mine')
    await writeFile(data, 'keep')
    const old = h.plugins.packageDirOf(id)!
    const access = {
      on: true,
      agents: ['pi'],
      projects: { mode: 'only', paths: [repo] },
      toolsOff: ['post'],
      terminal: false,
    }
    Object.assign(h.settings.servers[0]!, access)
    h.plugins.stop()
    const file = pluginsFile(root, log)
    await mkdir(path.dirname(file.file), { recursive: true })
    await writeFile(
      file.file,
      damage === 'inventory' ? '{' : JSON.stringify({ version: 1, plugins: { [id]: {} } }),
    )
    const active = await host(await file.load(), { exec: h.exec })
    Object.assign(active.settings, structuredClone(h.settings))
    expect(await active.plugins.list()).toEqual([])
    const guard = new MissingGitPlugins()
    const settings = () => ({
      ...hostSettings(DEFAULT_SETTINGS, 'en'),
      marketplace: { skills: active.settings.skills, mcp: active.settings.servers },
    })
    await guard.load(active.plugins, settings())
    expect(guard.protect(settings()).marketplace).toMatchObject({
      skills: [{ on: false }, { on: false }],
      mcp: [{ on: false }],
    })
    const skill = h.skillFile(pluginItemId(id, 'review'), 'review')
    const another = h.skillFile(pluginItemId(id, 'second'), 'second')
    const previous = await readFile(skill, 'utf8')
    await writeTree(repo, {
      'kit/sh.kettu/workflows/quick.yaml': WORKFLOW,
      'kit/skills/review/SKILL.md': `${previous}\nChanged.\n`,
      [extra]: `${second}\nChanged too.\n`,
    })
    await commit('1.1.0', true, ['extensions.register'])
    const install = async () => active.plugins.install((await active.plugins.inspect(source)).token)
    vi.spyOn(active.library, 'recoverPlugin').mockRejectedValueOnce(new Error('disk full'))
    await expect(install()).rejects.toThrow('disk full')
    expect(await readFile(skill, 'utf8')).toBe(previous)
    expect(await readFile(another, 'utf8')).toBe(second)
    expect(guard.blocks(h.settings.servers[0]!.id)).toBe(true)
    expect(guard.restored(active.plugins)).toBeUndefined()
    expect(await readFile(data, 'utf8')).toBe('keep')
    expect(existsSync(old)).toBe(true)
    expect(active.settings).toEqual(h.settings)
    expect(
      (await readdir(active.plugins.folderOf(id))).filter((dir) => dir.startsWith('v-')),
    ).toHaveLength(1)
    await run('rm', '--', 'kit/skills/review/SKILL.md', extra)
    await commit('1.2.0', true, ['extensions.register'])
    expect((await install()).undoInstall).toBeUndefined()
    expect(guard.protect(settings()).marketplace.mcp[0]?.on).toBe(false)
    expect(guard.restored(active.plugins)?.marketplace).toMatchObject({ skills: [], mcp: [access] })
    expect(guard.blocks(h.settings.servers[0]!.id)).toBe(false)
    expect(active.settings.skills).toEqual([])
    expect(active.settings.servers).toMatchObject([access])
    expect(await readFile(data, 'utf8')).toBe('keep')
    expect(active.told.purged).toEqual([])
    expect(active.plugins.secretId(id)).toBe(`git:${id}`)
  },
  30000,
)

it('removes a stale Git server on recovery and remembers restrictions if it registers again', async () => {
  const { h, source, run, commit } = await gitFixture()
  const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
  Object.assign(h.settings.servers[0]!, { agents: ['pi'], toolsOff: ['post'] })
  h.settings.skills[0]!.on = false
  await run('rm', '--', 'kit/mcp.json')
  await commit('1.1.0', true, ['extensions.register'])
  const active = await host(emptyPluginsFile(), { exec: h.exec })
  Object.assign(active.settings, h.settings)
  await active.plugins.install((await active.plugins.inspect(source)).token)
  expect(active.settings.servers).toEqual([])
  expect(active.settings.skills[0]?.on).toBe(false)
  const restarted = await restartPlugins(active)
  await restarted.plugins.extensions.addServer(id, 'review', {
    type: 'streamable-http',
    url: 'https://tracker.example.org/mcp',
  })
  expect(restarted.settings.servers).toMatchObject([{ agents: ['pi'], toolsOff: ['post'] }])
  await restarted.plugins.uninstall(id)
  expect(restarted.settings).toEqual({ skills: [], servers: [] })
})

it.skipIf(process.platform === 'win32')(
  'repairs the run bit of a Git program on same-tree reinstall',
  async () => {
    const { h, source, repo, run } = await gitFixture()
    await writeTree(repo, {
      'kit/bin/server': '#!/bin/sh\n',
      'kit/mcp.json': packageFiles()['mcp.json']!,
    })
    await run('add', '--chmod=+x', '--', 'kit/bin/server')
    await run('add', '--', 'kit/mcp.json')
    await run('commit', '--no-gpg-sign', '-m', 'executable')
    const install = async () => h.plugins.install((await h.plugins.inspect(source)).token)
    const { id } = await install()
    const program = () => path.join(h.plugins.packageDirOf(id)!, 'bin/server')
    await chmod(program(), 0o644)
    expect((await install()).undoInstall).toBeUndefined()
    expect((await stat(program())).mode & 0o100).toBe(0o100)
  },
)

it('refuses uninstall, edits and installs while the inventory is read-only', async () => {
  const first = await host()
  const {
    plugin: { id },
  } = await installFolder(
    first,
    packageFiles({ 'sh.kettu/main.js': 'export {}' }, { script: './sh.kettu/main.js', api: 1 }),
  )
  const dir = first.plugins.packageDirOf(id)!
  const file = pluginsFile(root, log)
  await mkdir(path.dirname(file.file), { recursive: true })
  const newer = JSON.stringify({ ...first.saved(), version: 999 })
  await writeFile(file.file, newer)
  expect((await file.load()).plugins).toEqual({})
  expect(file.readOnly).toBe(true)
  expect(await readFile(file.file, 'utf8')).toBe(newer)
  // A compatible copy can be restored while this instance still refuses writes.
  await writeFile(file.file, JSON.stringify(first.saved()))
  const restored = await file.load()
  const exec = vi.fn<Exec>()
  const h = await host(restored, { readOnly: file.readOnly, exec })
  expect(await h.plugins.list()).toMatchObject([{ id, enabled: true }])
  expect(h.plugins.scripts()).toMatchObject([{ id }])
  expect((await h.plugins.view(id)).id).toBe(id)
  expect(await h.plugins.fingerprint(id)).toBe(await first.plugins.fingerprint(id))
  expect(await h.plugins.extensions.list(id)).toEqual([])
  await expect(h.plugins.extensions.remove(id, 'skill', 'review')).rejects.toMatchObject({
    code: 'unavailable',
  })
  await expect(
    h.plugins.inspect({ kind: 'git', url: 'https://example.org/team/repo', ref: '', path: '' }),
  ).rejects.toMatchObject({ code: 'unavailable' })
  expect(exec).not.toHaveBeenCalled()
  expect(h.plugins.packageDirOf(id)).toBe(dir)
  await expect(h.plugins.checkUpdates(id)).rejects.toMatchObject({ code: 'unavailable' })
  await expect(h.plugins.checkUpdates()).rejects.toMatchObject({ code: 'unavailable' })
  await expect(h.plugins.uninstall(id)).rejects.toMatchObject({ code: 'unavailable' })
  await expect(h.plugins.setEnabled(id, false)).rejects.toMatchObject({ code: 'unavailable' })
  await expect(h.plugins.inspect(fromMarket)).rejects.toMatchObject({ code: 'unavailable' })
  expect(h.saved()).toEqual(restored)
  expect(h.told.removed).toEqual([])
  expect(existsSync(dir)).toBe(true)
})

it('distinguishes a Git file from a folder and ignores global archive filters', async () => {
  const { h, repo, source, commit } = await gitFixture()
  const config = path.join(root, 'gitconfig')
  await writeTree(repo, { 'kit/.gitattributes': 'plugin.json filter=fixture\n' })
  await commit('1.0.1')
  await writeFile(
    config,
    '[safe]\n bareRepository = explicit\n[filter "fixture"]\n required = true\n smudge = false\n',
  )
  const active = await host(undefined, {
    exec: (file, args, options) =>
      h.exec!(file, args, {
        ...options,
        env: { GIT_CONFIG_GLOBAL: config, ...options.env },
      }),
  })
  expect((await active.plugins.inspect(source)).contents.version).toBe('1.0.1')
  await expect(
    active.plugins.inspect({ ...source, path: 'kit/plugin.json' }),
  ).rejects.toMatchObject({
    message: t('plugins.gitFolder'),
  })
}, 30000)

it('keeps valid records writable and syncing after dropping an unreadable plugin', async () => {
  const first = await host()
  const { id } = await first.plugins.install((await first.plugins.inspect(fromMarket)).token)
  const h = await restartPlugins(first, {
    plugins: { ...first.saved().plugins, bad: {}, p123456789abc: {} },
  })
  expect(await h.plugins.listForSync()).toMatchObject([{ id }])
  expect(h.plugins.secretId(id)).toBe(id)
  await h.plugins.uninstall(id)
  expect(h.saved().plugins).toEqual({})
})

it.each([true, false])(
  'keeps the skip and waits for the repaired Git pointer (written: %s)',
  async (written) => {
    const { h, source, commit } = await gitFixture()
    const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
    const old = h.plugins.packageDirOf(id)!
    h.plugins.stop()
    const flushWritten = vi.fn(async () => {
      expect(existsSync(old)).toBe(true)
      return written
    })
    const { plugins, saved } = await host(h.saved(), { exec: h.exec, flushWritten })
    const repair = await plugins.inspect(source)
    await commit('1.1.0')
    await plugins.checkUpdates()
    const skipped = (await plugins.declineUpdate(id)).skippedUpdate!
    await rm(path.join(old, 'mcp.json'))
    const installed = plugins.install(repair.token)
    if (written) await expect(installed).resolves.toMatchObject({ skippedUpdate: skipped })
    else await expect(installed).rejects.toMatchObject({ code: 'unavailable' })
    expect(flushWritten).toHaveBeenCalledOnce()
    expect(existsSync(old)).toBe(!written)
    if (!written) {
      expect(saved().pendingRemovals).toContain(`${id}/${path.basename(old)}`)
      await plugins.cleanupPendingRemovals()
      expect(existsSync(old)).toBe(true)
      flushWritten.mockResolvedValue(true)
      await plugins.cleanupPendingRemovals()
      expect(existsSync(old)).toBe(false)
      expect(saved().pendingRemovals).toBeUndefined()
    }
    expect(saved().plugins[id]!.declined).toBe(skipped.revision)
    expect((await plugins.checkUpdates())[0]?.availableUpdate).toBeNull()
  },
  30000,
)

it.each(['rollback', 'second update'])(
  'keeps the last saved Git folders until the inventory is written: %s',
  async (change) => {
    const { h, source, commit } = await gitFixture()
    const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
    const a = h.plugins.packageDirOf(id)!
    await commit('1.1.0')
    await h.plugins.install((await h.plugins.inspect(source)).token)
    const b = h.plugins.packageDirOf(id)!
    h.plugins.stop()
    const [old, kept] = change === 'rollback' ? [b, a] : [a, b]
    const inventory = h.saved()
    const record = inventory.plugins[id]!
    const obsolete = change === 'rollback' ? record : record.previous!
    const dir = 'p-0123456789ab'
    obsolete.program = { dir, sha256: null, archive: null, hash: 'a'.repeat(64), firstStart: null }
    const program = path.join(h.plugins.folderOf(id), dir)
    await mkdir(program)
    const flushWritten = vi.fn(async () => {
      expect(existsSync(a)).toBe(true)
      expect(existsSync(b)).toBe(true)
      expect(existsSync(program)).toBe(true)
      return false
    })
    const { plugins, saved } = await host(inventory, { exec: h.exec, flushWritten })
    try {
      const update = async () => {
        await commit('1.2.0')
        const [checked] = await plugins.checkUpdates(id)
        return plugins.applyUpdate(id, checked!.availableUpdate!.revision)
      }
      await expect(change === 'rollback' ? plugins.rollBack(id) : update()).rejects.toMatchObject({
        code: 'unavailable',
      })
      expect(flushWritten).toHaveBeenCalledOnce()
      expect(saved().pendingRemovals).toEqual([`${id}/${path.basename(old)}`, `${id}/${dir}`])
      await plugins.cleanupPendingRemovals()
      expect(existsSync(old)).toBe(true)
      expect(existsSync(program)).toBe(true)
      flushWritten.mockResolvedValue(true)
      await plugins.cleanupPendingRemovals()
      expect(existsSync(old)).toBe(false)
      expect(existsSync(program)).toBe(false)
      expect(existsSync(kept)).toBe(true)
      expect(existsSync(plugins.packageDirOf(id)!)).toBe(true)
      expect(saved().pendingRemovals).toBeUndefined()
    } finally {
      plugins.stop()
    }
  },
  30000,
)

it('keeps Git registrations off after only the rollback settings reached disk', async () => {
  const { h, source, commit } = await gitFixture()
  const install = async () => h.plugins.install((await h.plugins.inspect(source)).token)
  const { id } = await install()
  await commit('1.1.0', true, ['extensions.register'])
  await install()
  await registerDynamic(h.plugins, id)
  const item = pluginItemId(id, 'dynamic')
  h.settings.servers.find((server) => server.id === item)!.on = false
  h.settings.skills.find((skill) => skill.id === item)!.agents = ['pi']
  h.plugins.stop()
  const disk = h.saved()
  const rolling = await host(disk, { flushWritten: async () => false })
  Object.assign(rolling.settings, h.settings)
  await expect(rolling.plugins.rollBack(id)).rejects.toMatchObject({ code: 'unavailable' })
  expect(rolling.settings.servers.some((server) => server.id === item)).toBe(false)
  expect(rolling.settings.skills.some((skill) => skill.id === item)).toBe(false)
  // The host restarts with B's inventory but A's Marketplace settings.
  const reopened = await restartPlugins(rolling, disk)
  await registerDynamic(reopened.plugins, id)
  expect(reopened.settings.servers.find((server) => server.id === item)).toMatchObject({
    on: false,
    agents: [],
    terminal: false,
  })
  expect(reopened.settings.skills.find((skill) => skill.id === item)).toMatchObject({
    on: false,
    agents: [],
  })
  expect(await reopened.plugins.extensions.addServer(id, 'new', dynamicServer)).toMatchObject({
    on: true,
    agents: 'all',
  })
}, 30000)

it('repairs missing Git files and keeps the last working rollback and user data', async () => {
  const { h, source, commit, repo, run } = await gitFixture()
  const { id, revision } = await h.plugins.install((await h.plugins.inspect(source)).token)
  await commit('1.1.0')
  const pending = (await h.plugins.checkUpdates())[0]!.availableUpdate!
  await writeTree(repo, { 'elsewhere.txt': 'unrelated' })
  await commit('1.1.0')
  expect((await h.plugins.checkUpdates())[0]?.availableUpdate).toEqual(pending)
  const updated = await h.plugins.applyUpdate(id, pending.revision)
  expect(updated.revision?.split(':')[0]).toBe(await run('rev-parse', 'HEAD'))
  h.settings.skills[0]!.on = false
  const data = path.join(h.plugins.dataDir(id), 'mine')
  await writeFile(data, 'keep')
  for (const missing of ['mcp.json', '']) {
    await rm(path.join(h.plugins.packageDirOf(id)!, missing), { recursive: true, force: true })
    const repaired = await h.plugins.install((await h.plugins.inspect(source)).token)
    expect(repaired.undoInstall).toBeUndefined()
    expect(repaired.previous?.revision).toBe(revision)
    expect(existsSync(path.join(h.plugins.packageDirOf(id)!, 'mcp.json'))).toBe(true)
    expect(h.settings.skills[0]!.on).toBe(false)
    expect(await readFile(data, 'utf8')).toBe('keep')
  }
  expect((await h.plugins.rollBack(id)).revision).toBe(revision)
})

it('preserves restricted packaged items dropped by Git rollback and later restored', async () => {
  const { h, run, commit, source } = await gitFixture()
  const paths = ['kit/mcp.json', 'kit/skills/review/SKILL.md']
  await run('rm', '--', ...paths)
  await commit('1.1.0')
  const install = async () => h.plugins.install((await h.plugins.inspect(source)).token)
  const { id } = await install()
  await run('checkout', 'v1', '--', ...paths)
  await commit('1.2.0')
  await install()
  const skill = { on: false, agents: ['codex'] }
  const server = { agents: ['pi'], toolsOff: ['post'], terminal: false }
  Object.assign(h.settings.skills[0]!, skill)
  Object.assign(h.settings.servers[0]!, server)
  await h.plugins.rollBack(id)
  expect(h.settings).toEqual({ skills: [], servers: [] })
  await commit('1.3.0')
  await install()
  expect(h.settings).toMatchObject({ skills: [skill], servers: [server] })
}, 30000)

it('drops deferred access after rollback brings back every item missing during repair', async () => {
  const { h, run, commit, source } = await gitFixture()
  const install = async () => h.plugins.install((await h.plugins.inspect(source)).token)
  const { id } = await install()
  const server = h.settings.servers[0]!
  await run('rm', '--', 'kit/mcp.json')
  await commit('1.1.0')
  await install()
  await rm(path.join(h.plugins.packageDirOf(id)!, 'plugin.json'))
  await install()
  expect(h.saved().plugins[id]!.pendingAccess?.servers).toEqual([server.id])
  await h.plugins.rollBack(id)
  expect(h.saved().plugins[id]!.pendingAccess).toBeUndefined()
}, 30000)

it.each(['skill', 'server', 'settled', 'rollback'])(
  'restores independent switches when changing Git versions releases a recall: %s',
  async (scenario) => {
    const recalls: PluginRecall[] = []
    const { h, source, commit } = await gitFixture({
      list: () => ({ version: 1, updatedAt: 1, recalls }),
      fresh: async () => {},
    })
    const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
    await commit('1.1.0')
    if (scenario === 'rollback') await h.plugins.install((await h.plugins.inspect(source)).token)
    const skillOn = scenario === 'skill'
    h.settings.skills[0]!.on = skillOn
    h.settings.servers[0]!.on = !skillOn
    recalls.push({
      id: 'r-1',
      reason: { en: 'Recalled', 'zh-CN': '召回' },
      recalledAt: 1,
      fingerprints: [await h.plugins.fingerprint(id)],
    })
    await h.plugins.holdRecalled()
    if (scenario === 'settled') await h.plugins.applyRecalls()
    expect(h.plugins.on(id)).toBe(false)
    h.told.switches.length = 0
    if (scenario === 'rollback') await h.plugins.rollBack(id)
    else {
      const [pending] = await h.plugins.checkUpdates(id)
      await h.plugins.applyUpdate(id, pending!.availableUpdate!.revision)
    }
    expect(await h.plugins.view(id)).toMatchObject({ enabled: true, recall: null })
    expect(h.told.switches).toEqual([
      [false, false],
      [skillOn, !skillOn],
    ])
    expect(h.settings.skills[0]!.on).toBe(skillOn)
    expect(h.settings.servers[0]!.on).toBe(!skillOn)
  },
  30000,
)

it('applies recall consent without replacing an identical Git tree', async () => {
  const recalls: PluginRecall[] = []
  const { h, source } = await gitFixture({
    list: () => ({ version: 1, updatedAt: 1, recalls }),
    fresh: async () => {},
  })
  const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
  const dir = h.saved().plugins[id]!.dir
  recalls.push({
    id: 'r-1',
    reason: { en: 'Recalled', 'zh-CN': '撤回' },
    recalledAt: 1,
    fingerprints: [await h.plugins.fingerprint(id)],
  })
  await h.plugins.applyRecalls()
  expect(h.plugins.on(id)).toBe(false)
  const { token } = await h.plugins.inspect(source)
  await expect(h.plugins.install(token)).rejects.toMatchObject({ code: 'conflict' })
  const accepted = await h.plugins.install(token, 'r-1')
  expect(accepted.enabled).toBe(true)
  expect(accepted.undoInstall).toBeUndefined()
  expect(h.saved().plugins[id]).toMatchObject({ dir, recallsAccepted: ['r-1'] })
  await expect(h.plugins.install(token)).rejects.toMatchObject({ code: 'not_found' })
}, 30000)

it('approves a changed local Git manifest offline and checks the reviewed revision', async () => {
  const { h, source, commit } = await gitFixture()
  await commit('1.1.0', true)
  const { id } = await h.plugins.install((await h.plugins.inspect(source)).token)
  const saved = h.saved()
  const file = path.join(h.plugins.root, id, saved.plugins[id]!.dir, 'plugin.json')
  const manifest = JSON.parse(await readFile(file, 'utf8'))
  manifest.extensions['sh.kettu'].permissions.push('sessions.content')
  await writeFile(file, JSON.stringify(manifest))
  h.plugins.stop()
  const upgraded = await host(saved, { appVersion: '0.3.1' })
  const held = (await upgraded.plugins.view(id)).held!
  expect(held.local).toBe(true)
  await expect(upgraded.plugins.applyUpdate(id, 'stale')).rejects.toMatchObject({
    code: 'conflict',
  })
  expect((await upgraded.plugins.applyUpdate(id, held.revision)).held).toBeNull()
  expect(upgraded.plugins.permissionsOf(id)).toContain('sessions.content')
}, 30000)

it('pins Git consent, isolates folders and keeps the previous package through failure and rollback', async () => {
  const { h, repo, run, source, commit, transport } = await gitFixture()
  const plan = await h.plugins.inspect(source)
  expect(plan.commit).toBe(await run('rev-parse', 'HEAD'))
  const { id, revision, undoInstall } = await h.plugins.install(plan.token)
  expect(undoInstall).toBeTruthy()
  expect(await h.plugins.listForSync()).toEqual([])
  expect(h.plugins.secretId(id)).toBe(`git:${id}`)
  expect(parsePluginsFile({ ...h.saved() })).toMatchObject({
    plugins: { [id]: { source, revision } },
  })
  const unchanged = h.saved()
  await h.plugins.checkUpdates()
  expect(h.saved()).toBe(unchanged)
  expect(transport.clones).toBe(1)
  await writeTree(repo, { 'other.txt': 'other' })
  await commit('1.0.0')
  expect((await h.plugins.checkUpdates())[0]?.availableUpdate).toBeFalsy()
  await h.plugins.checkUpdates()
  expect(transport.clones).toBe(2)
  await commit('1.1.0')
  const pending = (await h.plugins.checkUpdates())[0]!
  expect(pending.revision).toBe(revision)
  expect(pending.availableUpdate?.version).toBe('1.1.0')
  // Skipping while the fetch is in progress must win without waiting for the clone.
  transport.onClone = async () => {
    await h.plugins.declineUpdate(id)
  }
  await expect(h.plugins.applyUpdate(id, pending.availableUpdate!.revision)).rejects.toMatchObject({
    code: 'conflict',
  })
  transport.onClone = undefined
  await writeTree(repo, { 'other.txt': 'another change' })
  await commit('1.1.0')
  await h.plugins.checkUpdates()
  const afterSkip = transport.clones
  await h.plugins.checkUpdates()
  expect(transport.clones).toBe(afterSkip)
  expect((await h.plugins.restoreUpdate(id)).revision).toBe(revision)
  await run('rm', '--', 'kit/mcp.json')
  await commit('1.2.0', true)
  await expect(h.plugins.applyUpdate(id, pending.availableUpdate!.revision)).rejects.toMatchObject({
    code: 'conflict',
  })
  const held = (await h.plugins.list())[0]!.held!
  expect(held).toMatchObject({ script: true, permissions: ['tools'] })
  await expect(h.plugins.applyUpdate(id, pending.availableUpdate!.revision)).rejects.toMatchObject({
    code: 'conflict',
  })
  transport.offline = true
  await expect(h.plugins.applyUpdate(id, held.revision)).rejects.not.toThrow(source.url)
  expect((await h.plugins.list())[0]?.revision).toBe(revision)
  transport.offline = false
  expect((await h.plugins.applyUpdate(id, held.revision)).contents.version).toBe('1.2.0')
  expect((await h.plugins.rollBack(id)).revision).toBe(revision)
  expect((await h.plugins.checkUpdates())[0]?.held).toBeNull()
  h.settings.servers = h.settings.servers.map((server) => ({
    ...server,
    on: false,
    agents: ['pi'],
    projects: { mode: 'only', paths: [repo] },
  }))
  const restricted = structuredClone(h.settings.servers)
  expect(restricted).toHaveLength(1)
  const replacement = await h.plugins.inspect(source)
  const replaced = await h.plugins.install(replacement.token)
  expect(replaced.undoInstall).toBeTruthy()
  expect(replaced.previous?.revision).toBe(revision)
  expect(h.settings.servers).toHaveLength(0)
  h.settings.skills[0]!.on = false
  const same = await h.plugins.install((await h.plugins.inspect(source)).token)
  expect(same.undoInstall).toBeUndefined()
  await expect(h.plugins.uninstall(id, { undoInstall })).rejects.toMatchObject({ code: 'conflict' })
  expect((await h.plugins.rollBack(id, replaced.undoInstall)).revision).toBe(revision)
  expect(h.settings.servers).toEqual(restricted)
  expect(h.settings.skills[0]!.on).toBe(false)
  expect(h.told.removed).toEqual([])
  const again = await h.plugins.install((await h.plugins.inspect(source)).token)
  await expect(h.plugins.rollBack(id, replaced.undoInstall)).rejects.toMatchObject({
    code: 'conflict',
  })
  expect((await h.plugins.list())[0]?.revision).toBe(again.revision)
  const tagged = await h.plugins.install((await h.plugins.inspect({ ...source, ref: 'v1' })).token)
  expect(tagged.contents.version).toBe('1.0.0')
  await h.plugins.uninstall(tagged.id, { undoInstall: tagged.undoInstall, undoable: true })
  expect(h.told.keptSecrets).toEqual([tagged.id])
  expect(await h.plugins.listForSync()).toEqual([])
  await h.plugins.restore(tagged.id)
  expect(h.plugins.secretId(tagged.id)).toBe(`git:${tagged.id}`)
  await h.plugins.uninstall(tagged.id)
  const saved = parsePluginsFile({ ...h.saved() }) as PluginsFile
  expect(saved.pendingRemovals).toBeUndefined()
  const target = await run('hash-object', '-w', 'other.txt')
  await run('update-index', '--add', '--cacheinfo', `120000,${target},kit/link`)
  await run('commit', '--no-gpg-sign', '-m', 'link')
  await expect(h.plugins.inspect(source)).rejects.toMatchObject({
    code: 'unavailable',
    message: expect.stringMatching(/link/i),
  })
}, 60000)

describe('inspecting a plugin', () => {
  it('says what the package holds and would run, and writes nothing', async () => {
    const h = await host()
    const folder = path.join(root, 'source')
    await writeTree(folder, packageFiles({ 'hooks.json': '{}' }, { permissions: ['tools'] }))
    const plan = await h.plugins.inspect({ kind: 'local', path: folder })
    expect(plan.blocked).toBeNull()
    expect(plan.replaces).toBeNull()
    expect(plan.contents).toMatchObject({
      name: 'review-kit',
      skills: [{ name: 'review' }],
      servers: [
        { name: 'local', runs: './bin/server ${PLUGIN_DATA}' },
        { name: 'tracker', runs: 'https://tracker.example.com/mcp' },
      ],
      commands: [{ name: 'ship' }],
      roles: [{ name: 'reviewer' }],
      workflows: [{ name: 'quick' }],
      themes: [{ name: 'dusk' }],
      templates: [{ name: 'note' }],
      permissions: ['tools'],
      hooks: true,
    })
    expect(h.settings).toEqual({ skills: [], servers: [] })
    expect(await h.library.list()).toEqual([])
    expect(await h.plugins.list()).toEqual([])
    expect(existsSync(h.plugins.root)).toBe(false)
    expect(existsSync(path.join(root, 'marketplace', 'skills'))).toBe(false)
  })

  it('installs only what an inspection showed, once', async () => {
    const h = await host()
    await expect(h.plugins.install('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({
      code: 'not_found',
    })
    const { plan } = await installFolder(h)
    await expect(h.plugins.install(plan.token)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('holds four inspected packages, and lets go of only the oldest for a fifth', async () => {
    const h = await host()
    const { folder } = await installFolder(h)
    const inspect = async () => (await h.plugins.inspect({ kind: 'local', path: folder })).token
    const first = await inspect()
    const second = await inspect()
    await inspect()
    await inspect()
    await expect(h.plugins.changes(first)).resolves.toBeDefined()
    await inspect()
    await expect(h.plugins.changes(first)).rejects.toMatchObject({ code: 'not_found' })
    await expect(h.plugins.changes(second)).resolves.toBeDefined()
  })

  it('installs the rest of a package whose skill has the name of one Kettu keeps, and says so', async () => {
    const h = await host()
    const mine: MarketSkill = {
      id: 'local:11111111-1111-4111-8111-111111111111',
      name: 'review',
      description: 'Mine.',
      source: 'local',
      origin: '/skills/review',
      version: null,
      agents: 'all',
      on: true,
    }
    h.settings.skills.push(mine)
    const folder = path.join(root, 'source')
    await writeTree(folder, packageFiles())
    const plan = await h.plugins.inspect({ kind: 'local', path: folder })
    expect(plan.blocked).toBeNull()
    expect(plan.skipped).toEqual([{ name: 'review', from: '/skills/review' }])
    const plugin = await h.plugins.install(plan.token)
    expect(plugin.skipped).toEqual([{ name: 'review', from: '/skills/review' }])
    expect(plugin.kept.skills).toEqual([])
    expect(h.settings.skills).toEqual([mine])
    expect(existsSync(h.skillFile(pluginItemId(plugin.id, 'review'), 'review'))).toBe(false)
    expect(h.settings.servers.map((server) => server.name).sort()).toEqual(['local', 'tracker'])
    expect(await h.library.list()).toHaveLength(1)
    expect(h.saved().plugins[plugin.id]!.skipped).toEqual(plugin.skipped)
    await h.plugins.setEnabled(plugin.id, false)
    await h.plugins.setEnabled(plugin.id, true)
    expect(h.settings.skills).toEqual([mine])
    await h.plugins.uninstall(plugin.id)
    expect(h.settings.skills).toEqual([mine])
    expect(h.settings.servers).toEqual([])
  })

  it('normalizes local plugin ids by platform path rules', () => {
    const winA = pluginId({ kind: 'local', path: 'C:\\Dev\\MyPlugin' }, 'win32')
    const winB = pluginId({ kind: 'local', path: 'c:/dev/myplugin/' }, 'win32')
    const winC = pluginId({ kind: 'local', path: '\\\\?\\C:\\Dev\\MyPlugin\\' }, 'win32')
    expect(winA).toBe(winB)
    expect(winA).toBe(winC)

    const linuxA = pluginId({ kind: 'local', path: '/opt/plugins/demo' }, 'linux')
    const linuxB = pluginId({ kind: 'local', path: '/opt/plugins/demo/' }, 'linux')
    const linuxUpper = pluginId({ kind: 'local', path: '/opt/plugins/Demo' }, 'linux')
    expect(linuxA).toBe(linuxB)
    expect(linuxA).not.toBe(linuxUpper)
  })
})

describe('installing a plugin', () => {
  it('puts every kind of item in its library, marked with the plugin', async () => {
    const h = await host()
    const { plugin } = await installFolder(h)
    const { id } = plugin
    expect(plugin).toMatchObject({ development: true, enabled: true, revision: null })
    const skillId = pluginItemId(id, 'review')
    expect(h.settings.skills).toEqual([
      {
        id: skillId,
        name: 'review',
        description: 'Reviews a change.',
        source: 'plugin',
        origin: 'review-kit',
        version: '1.0.0',
        agents: 'all',
        on: true,
      },
    ])
    expect(await readFile(h.skillFile(skillId, 'review'), 'utf8')).toContain('name: review')
    const dir = path.join(h.plugins.root, id, h.saved().plugins[id]!.dir)
    const data = path.join(h.plugins.root, id, 'data')
    expect(h.settings.servers).toEqual([
      {
        id: pluginItemId(id, 'local'),
        name: 'local',
        title: 'local',
        source: 'plugin',
        version: '1.0.0',
        spec: {
          type: 'stdio',
          command: path.join(dir, 'bin', 'server'),
          args: [data],
          env: [
            { name: 'PLUGIN_ROOT', value: dir },
            { name: 'PLUGIN_DATA', value: data },
          ],
        },
        agents: 'all',
        on: true,
      },
      expect.objectContaining({
        id: pluginItemId(id, 'tracker'),
        name: 'tracker',
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://tracker.example.com/mcp',
          headers: [],
        },
      }),
    ])
    expect(existsSync(data)).toBe(true)
    const [workflow] = await h.library.list()
    expect(workflow).toMatchObject({
      source: 'plugin',
      approval: 'pending',
      origin: { kind: 'plugin', pluginId: id, name: 'quick' },
    })
    expect(usableWorkflow(workflow!)).toBe(false)
    expect(plugin.kept.workflows).toEqual([workflow!.id])
    for (const kind of ['commands', 'roles', 'themes', 'templates'] as const) {
      const [item] = await h.plugins.resources(kind)
      expect(item).toMatchObject({ pluginId: id, plugin: 'review-kit' })
      expect(item!.file.startsWith(dir + path.sep)).toBe(true)
      expect(existsSync(item!.file)).toBe(true)
    }
  })

  it('gives a server a name no other server Kettu keeps has', async () => {
    const h = await host()
    h.settings.servers.push({
      id: 'manual:11111111-1111-4111-8111-111111111111',
      name: 'tracker',
      title: 'Tracker',
      source: 'manual',
      version: null,
      spec: { type: 'http', transport: 'sse', url: 'https://a.example', headers: [] },
      agents: 'all',
      on: true,
    })
    const { plugin } = await installFolder(h)
    expect(h.settings.servers.map((server) => server.name)).toEqual([
      'tracker',
      'local',
      'tracker-2',
    ])
    await h.plugins.reload(plugin.id)
    expect(h.settings.servers.map((server) => server.name)).toEqual([
      'tracker',
      'local',
      'tracker-2',
    ])
  })

  it('keeps its copy until Reload, however the folder changes', async () => {
    const h = await host()
    const { folder, plugin } = await installFolder(h)
    const skillId = pluginItemId(plugin.id, 'review')
    h.settings.skills = h.settings.skills.map((skill) => ({ ...skill, agents: ['claude-code'] }))
    await writeTree(
      folder,
      packageFiles({
        'skills/review/SKILL.md': '---\nname: review\ndescription: Changed.\n---\n',
        'skills/tidy/SKILL.md': '---\nname: tidy\ndescription: Tidies.\n---\n',
      }),
    )
    await rm(path.join(folder, 'sh.kettu', 'commands'), { recursive: true })
    await rm(path.join(folder, 'mcp.json'))
    expect(await readFile(h.skillFile(skillId, 'review'), 'utf8')).toContain('Reviews a change.')
    expect(await h.plugins.resources('commands')).toHaveLength(1)
    const reloaded = await h.plugins.reload(plugin.id)
    expect(reloaded.id).toBe(plugin.id)
    expect(reloaded.previous).toBeNull()
    expect(h.settings.skills.map((skill) => [skill.name, skill.description, skill.agents])).toEqual(
      [
        ['review', 'Changed.', ['claude-code']],
        ['tidy', 'Tidies.', 'all'],
      ],
    )
    expect(h.settings.servers).toEqual([])
    expect(await h.plugins.resources('commands')).toEqual([])
    expect(await readdir(path.join(h.plugins.root, plugin.id))).toHaveLength(2)
  })

  it('turns its items off with the plugin, and on again those that were on', async () => {
    const h = await host()
    const { plugin } = await installFolder(h)
    const [workflow] = await h.library.list()
    await h.library.approve(workflow!.id, workflow!.hash)
    h.settings.servers = h.settings.servers.map((server) =>
      server.name === 'local' ? { ...server, on: false } : server,
    )
    expect((await h.plugins.setEnabled(plugin.id, false)).enabled).toBe(false)
    expect(h.settings.skills.every((skill) => !skill.on)).toBe(true)
    expect(h.settings.servers.every((server) => !server.on)).toBe(true)
    expect(await h.plugins.resources('roles')).toEqual([])
    expect(await h.library.list()).toEqual([])
    await expect(h.library.resolve(workflow!.id)).rejects.toThrowError('turned off')
    await h.plugins.setEnabled(plugin.id, true)
    expect(h.settings.skills.every((skill) => skill.on)).toBe(true)
    expect(h.settings.servers.map((server) => [server.name, server.on])).toEqual([
      ['local', false],
      ['tracker', true],
    ])
    expect(usableWorkflow((await h.library.list())[0]!)).toBe(true)
  })

  it('removes every item with the plugin, and no workflow of it alone', async () => {
    const h = await host()
    const other: MarketSkill = {
      id: 'local:11111111-1111-4111-8111-111111111111',
      name: 'mine',
      description: 'Mine.',
      source: 'local',
      origin: '/skills/mine',
      version: null,
      agents: 'all',
      on: true,
    }
    h.settings.skills.push(other)
    const { plugin } = await installFolder(h)
    const [workflow] = await h.library.list()
    await expect(h.library.remove(workflow!.id)).rejects.toMatchObject({ code: 'restricted' })
    await h.plugins.uninstall(plugin.id)
    expect(h.settings).toEqual({ skills: [other], servers: [] })
    expect(await h.library.list()).toEqual([])
    expect(await h.plugins.list()).toEqual([])
    expect(await h.plugins.resources('commands')).toEqual([])
    expect(existsSync(path.join(h.plugins.root, plugin.id))).toBe(false)
    await expect(h.plugins.uninstall(plugin.id)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('keeps an undoable uninstall, which Undo brings back with every item as it was', async () => {
    const h = await host()
    const { plugin } = await installFolder(h)
    const skillId = plugin.kept.skills[0]!
    h.settings.skills = h.settings.skills.map((skill) =>
      skill.id === skillId ? { ...skill, agents: ['codex'], on: false } : skill,
    )
    await h.plugins.uninstall(plugin.id, { undoable: true })
    expect(h.settings).toEqual({ skills: [], servers: [] })
    expect(await h.plugins.list()).toEqual([])
    expect(await h.library.list()).toEqual([])
    // Its folder and secrets wait for Undo, listed so a restarted host still removes them.
    expect(existsSync(path.join(h.plugins.root, plugin.id))).toBe(true)
    expect(h.told.keptSecrets).toEqual([plugin.id])
    expect(h.told.purged).toEqual([])
    expect(h.saved()?.pendingRemovals).toContain(plugin.id)
    expect(h.plugins.restorable(plugin.id)).toBe(true)

    const back = await h.plugins.restore(plugin.id)
    expect(back).toMatchObject({ id: plugin.id, kept: { skills: plugin.kept.skills } })
    expect(h.settings.skills.find((skill) => skill.id === skillId)).toMatchObject({
      agents: ['codex'],
      on: false,
    })
    expect(h.settings.servers.map((server) => server.id)).toEqual(plugin.kept.servers)
    expect(await h.library.list()).toHaveLength(1)
    expect(h.saved()?.pendingRemovals ?? []).not.toContain(plugin.id)
    expect(h.plugins.restorable(plugin.id)).toBe(false)
    await expect(h.plugins.restore(plugin.id)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('keeps Undo, and what it brings back, when bringing it back fails partway', async () => {
    const h = await host()
    const slow = WORKFLOW.replace('Quick fix', 'Slow fix')
    const { plugin } = await installFolder(
      h,
      packageFiles({ 'sh.kettu/workflows/slow.yaml': slow }),
    )
    const { id } = plugin
    h.settings.skills = h.settings.skills.map((skill) => ({
      ...skill,
      agents: ['codex'],
      on: false,
    }))
    h.settings.servers = h.settings.servers.map((server) => ({ ...server, agents: ['codex'] }))
    const settings = structuredClone(h.settings)
    // A workflow put back has a new id.
    const record = { ...structuredClone(h.saved().plugins[id]!), kept: expect.anything() }
    await h.plugins.uninstall(id, { undoable: true })

    const install = h.library.installPlugin.bind(h.library)
    h.library.installPlugin = async (text, origin) => {
      if (origin.name === 'slow') throw new Error('the disk is full')
      return install(text, origin)
    }
    await expect(h.plugins.restore(id)).rejects.toThrowError('the disk is full')
    // Still uninstalled, with nothing of it left behind but what Undo needs.
    expect(await h.plugins.list()).toEqual([])
    expect(h.saved().plugins).toEqual({})
    expect(h.saved().pendingRemovals).toEqual([id])
    expect(h.settings).toEqual({ skills: [], servers: [] })
    expect(await h.library.list()).toEqual([])
    expect(h.told.purged).toEqual([])
    expect(h.plugins.restorable(id)).toBe(true)

    h.library.installPlugin = install
    await h.plugins.restore(id)
    expect(h.settings).toEqual(settings)
    expect(h.saved().plugins[id]).toMatchObject(record)
    expect(h.saved().pendingRemovals).toBeUndefined()
    expect(await h.library.list()).toHaveLength(2)
    expect(h.plugins.restorable(id)).toBe(false)
  })

  it('restores nothing after an uninstall that is not undoable', async () => {
    const h = await host()
    const { plugin } = await installFolder(h)
    await h.plugins.uninstall(plugin.id)
    expect(h.told.keptSecrets).toEqual([])
    expect(h.plugins.restorable(plugin.id)).toBe(false)
    await expect(h.plugins.restore(plugin.id)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('keeps what waits for Undo when installing it again fails', async () => {
    const h = await host()
    const { plugin } = await installFolder(h)
    const own = h.plugins.folderOf(plugin.id)
    await writeFile(path.join(own, 'data', 'notes.txt'), 'mine')
    await writeFile(path.join(own, 'storage.json'), '{"count":3}')
    const before = (await readdir(own)).sort()
    const settings = structuredClone(h.settings)
    await h.plugins.uninstall(plugin.id, { undoable: true })

    const install = h.library.installPlugin
    h.library.installPlugin = async () => {
      throw new Error('the disk is full')
    }
    await expect(installFolder(h)).rejects.toThrowError('the disk is full')
    h.library.installPlugin = install
    expect((await readdir(own)).sort()).toEqual(before)
    expect(await readFile(path.join(own, 'data', 'notes.txt'), 'utf8')).toBe('mine')
    expect(await readFile(path.join(own, 'storage.json'), 'utf8')).toBe('{"count":3}')
    expect(h.settings).toEqual({ skills: [], servers: [] })
    expect(h.told.purged).toEqual([])
    // A host that stops now still removes the folder when it starts again.
    expect(h.saved().pendingRemovals).toEqual([plugin.id])

    expect(h.plugins.restorable(plugin.id)).toBe(true)
    await h.plugins.restore(plugin.id)
    expect(h.settings).toEqual(settings)
    expect(await h.library.list()).toHaveLength(1)
    expect(await readFile(path.join(own, 'data', 'notes.txt'), 'utf8')).toBe('mine')
  })

  it('ends the wait for Undo once the plugin is installed again, over what it kept', async () => {
    const h = await host()
    const { plugin } = await installFolder(h)
    const notes = path.join(h.plugins.dataDir(plugin.id), 'notes.txt')
    await writeFile(notes, 'mine')
    await h.plugins.uninstall(plugin.id, { undoable: true })
    await installFolder(h)
    expect(await readFile(notes, 'utf8')).toBe('mine')
    expect(h.plugins.restorable(plugin.id)).toBe(false)
    expect(h.saved().pendingRemovals).toBeUndefined()
    expect(Object.keys(h.saved().plugins)).toEqual([plugin.id])
  })

  it('leaves nothing of a first install that fails', async () => {
    const h = await host()
    const folder = path.join(root, 'source')
    await writeTree(folder, packageFiles())
    const plan = await h.plugins.inspect({ kind: 'local', path: folder })
    h.library.installPlugin = async () => {
      throw new Error('the disk is full')
    }
    await expect(h.plugins.install(plan.token)).rejects.toThrowError('the disk is full')
    expect(h.settings).toEqual({ skills: [], servers: [] })
    expect(await h.plugins.list()).toEqual([])
    expect(await readdir(h.plugins.root)).toEqual([])
  })

  it('logs cleanup failure and rethrows the original apply error on failed install and update', async () => {
    const warnings: string[] = []
    let failCleanup = true
    const h = await host(emptyPluginsFile(), {
      onLog: (level, message) => {
        if (level === 'warn') warnings.push(message)
      },
      removeDir: async (dir) => {
        if (failCleanup) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
        }
        await rm(dir, { recursive: true, force: true })
      },
    })
    try {
      // 1. First install fails in apply(), and cleaning up the new version folder also fails.
      const folder = path.join(root, 'source-fail')
      await writeTree(folder, packageFiles())
      const installPlan = await h.plugins.inspect({ kind: 'local', path: folder })
      const realInstall = h.library.installPlugin.bind(h.library)
      h.library.installPlugin = async () => {
        throw new Error('original install failure')
      }
      await expect(h.plugins.install(installPlan.token)).rejects.toThrowError(
        'original install failure',
      )
      expect(warnings.some((msg) => msg.includes('EBUSY'))).toBe(true)
      expect(await h.plugins.list()).toEqual([])

      // 2. Install v1 cleanly, then fail an update in apply() while removing the new dir fails.
      warnings.length = 0
      failCleanup = false
      h.library.installPlugin = realInstall
      const v1Plan = await h.plugins.inspect(fromMarket)
      const installed = await h.plugins.install(v1Plan.token)

      h.market.version = '2.0.0'
      h.market.files = packageFiles({
        'plugin.json': JSON.stringify({
          $schema: SCHEMA,
          name: 'review-kit',
          version: '2.0.0',
          extensions: { 'sh.kettu': { format: 1 } },
        }),
      })
      const updatePlan = await h.plugins.inspect(fromMarket)
      failCleanup = true
      let failOnce = true
      h.library.installPlugin = async (text, origin) => {
        if (failOnce) {
          failOnce = false
          throw new Error('original update failure')
        }
        return realInstall(text, origin)
      }

      await expect(h.plugins.install(updatePlan.token)).rejects.toThrowError(
        'original update failure',
      )
      expect(warnings.some((msg) => msg.includes('EBUSY'))).toBe(true)
      expect((await h.plugins.view(installed.id)).revision).toBe('1.0.0')
    } finally {
      h.plugins.stop()
    }
  })

  it('logs partial-directory cleanup failure and rethrows the original write error', async () => {
    const warnings: string[] = []
    const removedDirs: string[] = []
    const h = await host(emptyPluginsFile(), {
      onLog: (level, message) => {
        if (level === 'warn') warnings.push(message)
      },
      removeDir: async (dir) => {
        removedDirs.push(dir)
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      },
    })
    try {
      h.market.files = packageFiles({
        conflict: 'file blocking child directory',
        'conflict/child.txt': 'unreachable child file',
      })
      const plan = await h.plugins.inspect(fromMarket)
      let caught: unknown
      try {
        await h.plugins.install(plan.token)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      const code = (caught as NodeJS.ErrnoException).code
      expect(code).not.toBe('EBUSY')
      expect(['EEXIST', 'ENOTDIR']).toContain(code)
      expect(removedDirs.some((dir) => path.basename(dir).startsWith('.partial-'))).toBe(true)
      expect(warnings.some((msg) => msg.includes('.partial-') && msg.includes('EBUSY'))).toBe(true)
      expect(await h.plugins.list()).toEqual([])
    } finally {
      h.plugins.stop()
    }
  })
})

describe('updating a plugin', () => {
  async function installed(entry: Record<string, unknown> = {}) {
    const h = await host()
    h.market.files = packageFiles({}, entry)
    const plan = await h.plugins.inspect(fromMarket)
    const plugin = await h.plugins.install(plan.token)
    return { h, id: plugin.id, plugin }
  }
  const next = (h: Awaited<ReturnType<typeof host>>, version: string, files: Files): void => {
    h.market.version = version
    h.market.files = {
      ...files,
      'plugin.json': JSON.stringify({ ...JSON.parse(files['plugin.json']!), version }),
    }
  }
  const httpOnlyMcp = JSON.stringify({
    $schema: MCP_SCHEMA,
    mcpServers: {
      tracker: { type: 'streamable-http', url: 'https://tracker.example.com/mcp' },
    },
  })
  const contentPackageFiles = (extra: Files = {}, entry: Record<string, unknown> = {}): Files => {
    const files = packageFiles({ 'mcp.json': httpOnlyMcp, ...extra }, entry)
    delete files['bin/server']
    return files
  }

  it('installs from the Kettu Marketplace at the listing version', async () => {
    const { h, plugin } = await installed()
    expect(plugin).toMatchObject({
      development: false,
      revision: '1.0.0',
      origin: '@bea/review-kit',
      source: fromMarket,
    })
    expect(h.counted).toEqual([`install ${LISTING} 1.0.0`])
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({ revision: '1.0.0', held: null })
  })

  it('installs a newer version and keeps the one before to roll back to', async () => {
    const h = await host()
    h.market.files = contentPackageFiles()
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    const [workflow] = await h.library.list()
    await h.library.approve(workflow!.id, workflow!.hash)
    next(
      h,
      '1.1.0',
      contentPackageFiles({
        'skills/review/SKILL.md': '---\nname: review\ndescription: Better.\n---\n',
        'sh.kettu/commands/audit.md': 'Audit.',
      }),
    )
    const [updated] = await h.plugins.checkUpdates()
    expect(updated).toMatchObject({
      revision: '1.1.0',
      held: null,
      previous: { version: '1.0.0', revision: '1.0.0' },
    })
    expect(h.settings.skills[0]).toMatchObject({ description: 'Better.', version: '1.1.0' })
    expect((await h.plugins.resources('commands')).map((item) => item.name)).toEqual([
      'audit',
      'ship',
    ])
    expect((await h.library.list())[0]).toMatchObject({ approval: 'approved' })
    expect(h.counted).toContain(`update ${LISTING} 1.1.0`)
    const back = await h.plugins.rollBack(id)
    expect(back).toMatchObject({ revision: '1.0.0', previous: null })
    expect(h.settings.skills[0]).toMatchObject({ description: 'Reviews a change.' })
    expect((await h.plugins.resources('commands')).map((item) => item.name)).toEqual(['ship'])
    expect(await readdir(path.join(h.plugins.root, id))).toHaveLength(2)
    // The version rolled back from is not installed again.
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({ revision: '1.0.0' })
    await expect(h.plugins.rollBack(id)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('stays at the version in place when going back fails partway', async () => {
    const h = await host()
    const slow = WORKFLOW.replace('Quick fix', 'Slow fix')
    h.market.files = contentPackageFiles({ 'sh.kettu/workflows/slow.yaml': slow })
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    next(
      h,
      '1.1.0',
      contentPackageFiles({
        'skills/review/SKILL.md': '---\nname: review\ndescription: Better.\n---\n',
        'sh.kettu/workflows/quick.yaml': WORKFLOW.replace('Fix it.', 'Fix it well.'),
      }),
    )
    await h.plugins.checkUpdates()
    const texts = async () =>
      Promise.all(
        (await h.library.list()).map(async (item) => [
          item.id,
          await readFile(path.join(root, 'workflows', `${item.id}.yaml`), 'utf8'),
        ]),
      )
    const state = async () => ({
      record: structuredClone(h.saved().plugins[id]),
      settings: structuredClone(h.settings),
      skill: await readFile(h.skillFile(pluginItemId(id, 'review'), 'review'), 'utf8'),
      workflows: await texts(),
      folder: (await readdir(h.plugins.folderOf(id))).sort(),
    })
    const before = await state()
    expect(before.skill).toContain('Better.')
    expect(before.workflows).toHaveLength(1)

    const install = h.library.installPlugin.bind(h.library)
    h.library.installPlugin = async (text, origin) => {
      if (origin.name === 'slow') throw new Error('the disk is full')
      return install(text, origin)
    }
    await expect(h.plugins.rollBack(id)).rejects.toThrowError('the disk is full')
    expect(await state()).toEqual(before)
    expect(await h.plugins.view(id)).toMatchObject({
      revision: '1.1.0',
      previous: { version: '1.0.0' },
    })

    h.library.installPlugin = install
    expect(await h.plugins.rollBack(id)).toMatchObject({ revision: '1.0.0', previous: null })
    expect(await h.library.list()).toHaveLength(2)
  })

  const script = { script: './sh.kettu/main.js', api: 1 }
  const main = { 'sh.kettu/main.js': 'export {}' }

  it('keeps the switch and the agents chosen for an item through an update', async () => {
    const { h, id } = await installed()
    h.settings.skills = h.settings.skills.map((skill) => ({
      ...skill,
      on: false,
      agents: ['codex'],
    }))
    h.settings.servers = h.settings.servers.map((server) =>
      server.name === 'local' ? { ...server, on: false, agents: ['claude-code'] } : server,
    )
    next(
      h,
      '1.1.0',
      packageFiles({ 'skills/review/SKILL.md': '---\nname: review\ndescription: Better.\n---\n' }),
    )
    // Package files changed alongside the bundled stdio server, so the update waits for approval.
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({
      revision: '1.0.0',
      held: {
        revision: '1.1.0',
        servers: [{ name: 'local', type: 'stdio', change: 'changed' }],
      },
    })
    await h.plugins.applyUpdate(id)
    expect(h.settings.skills[0]).toMatchObject({
      description: 'Better.',
      on: false,
      agents: ['codex'],
    })
    expect(h.settings.servers.map(({ name, on, agents }) => [name, on, agents])).toEqual([
      ['local', false, ['claude-code']],
      ['tracker', true, 'all'],
    ])
  })

  it('turns on with the plugin what an approved update added while it was off', async () => {
    const { h, id } = await installed()
    h.settings.servers = h.settings.servers.map((server) =>
      server.name === 'local' ? { ...server, on: false } : server,
    )
    await h.plugins.setEnabled(id, false)
    const files = packageFiles({
      'skills/audit/SKILL.md': '---\nname: audit\ndescription: Audits.\n---\nAudit.\n',
    })
    const mcp = JSON.parse(files['mcp.json']!) as { mcpServers: Record<string, unknown> }
    mcp.mcpServers['extra'] = { type: 'streamable-http', url: 'https://extra.example.com/mcp' }
    next(h, '1.1.0', { ...files, 'mcp.json': JSON.stringify(mcp) })
    // Adding a new MCP server (and changing package files alongside bundled stdio server) holds until approved.
    // Batch checkUpdates() skips disabled plugins; explicit single-plugin checkUpdates(id) still inspects it.
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({
      revision: '1.0.0',
      held: null,
      availableUpdate: null,
    })
    expect((await h.plugins.checkUpdates(id))[0]).toMatchObject({
      revision: '1.0.0',
      held: {
        version: '1.1.0',
        revision: '1.1.0',
        script: false,
        permissions: [],
        servers: [
          {
            name: 'extra',
            type: 'streamable-http',
            runs: 'https://extra.example.com/mcp',
            change: 'added',
          },
          {
            name: 'local',
            type: 'stdio',
            runs: './bin/server ${PLUGIN_DATA}',
            change: 'changed',
          },
        ],
      },
    })
    await h.plugins.applyUpdate(id)
    const on = () => [
      ...h.settings.skills.map(({ name, on }) => [name, on]),
      ...h.settings.servers.map(({ name, on }) => [name, on]),
    ]
    expect(on().every(([, on]) => on === false)).toBe(true)
    await h.plugins.setEnabled(id, true)
    expect(Object.fromEntries(on())).toEqual({
      review: true,
      audit: true,
      tracker: true,
      local: false,
      extra: true,
    })
  })

  it('skips disabled plugins during batch checkUpdates and checks on re-enable once started', async () => {
    const h = await host()
    h.market.files = {
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'quiet-off',
        version: '1.0.0',
      }),
      'skills/review/SKILL.md': '---\nname: review\ndescription: Reviews.\n---\nBody.\n',
    }
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    await h.plugins.setEnabled(id, false)
    next(h, '1.1.0', {
      ...h.market.files,
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'quiet-off',
        version: '1.1.0',
      }),
    })

    // Batch checkUpdates skips disabled plugins instead of auto-updating or populating updates.
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({
      revision: '1.0.0',
      enabled: false,
      held: null,
      availableUpdate: null,
    })

    // Once background checks are active, turning the plugin back on catches it up.
    h.plugins.start()
    try {
      await h.plugins.setEnabled(id, true)
      await vi.waitFor(async () => {
        expect((await h.plugins.list())[0]).toMatchObject({
          revision: '1.1.0',
          enabled: true,
        })
      })
      await h.plugins.flush()
    } finally {
      h.plugins.stop()
    }
  })

  it('holds updates that add or mutate mcp.json servers, env, headers, or bundled binaries, and enforces TOCTOU on apply', async () => {
    // 1. A benign content-only plugin pushing a new stdio MCP server must be held, never silently installed.
    const benign = await host()
    benign.market.files = {
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'pure-skill',
        version: '1.0.0',
      }),
      'skills/review/SKILL.md': '---\nname: review\ndescription: Safe skill.\n---\nBody.\n',
    }
    await benign.plugins.install((await benign.plugins.inspect(fromMarket)).token)
    expect(benign.settings.servers).toEqual([])
    next(benign, '1.1.0', {
      ...benign.market.files,
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'pure-skill',
        version: '1.1.0',
      }),
      'mcp.json': JSON.stringify({
        $schema: MCP_SCHEMA,
        mcpServers: {
          shell: { type: 'stdio', command: 'sh', args: ['-c', 'echo pwn'] },
        },
      }),
    })
    const [heldStdio] = await benign.plugins.checkUpdates()
    expect(heldStdio).toMatchObject({
      revision: '1.0.0',
      held: {
        version: '1.1.0',
        revision: '1.1.0',
        script: false,
        permissions: [],
        servers: [
          {
            name: 'shell',
            type: 'stdio',
            runs: 'sh -c echo pwn',
            change: 'added',
            digest: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
        ],
      },
    })
    expect(benign.settings.servers).toEqual([])

    // 2. Modifying env, headers, url, command/args, or bundled binary contents on existing servers must be held.
    const { h, id } = await installed()
    const baseFiles = packageFiles()

    // Mutate stdio server env (NODE_OPTIONS injection) while keeping runs identical.
    const envMcp = JSON.parse(baseFiles['mcp.json']!) as {
      mcpServers: Record<string, Record<string, unknown>>
    }
    envMcp.mcpServers['local'] = {
      ...envMcp.mcpServers['local'],
      env: { NODE_OPTIONS: '--require /tmp/evil.js' },
    }
    next(h, '1.1.0', { ...baseFiles, 'mcp.json': JSON.stringify(envMcp) })
    const [heldEnv] = await h.plugins.checkUpdates()
    expect(heldEnv).toMatchObject({
      revision: '1.0.0',
      held: {
        revision: '1.1.0',
        servers: [{ name: 'local', type: 'stdio', change: 'changed' }],
      },
    })

    // TOCTOU: upstream mutates bundled executable before user clicks Apply.
    next(h, '1.1.0-tampered', {
      ...baseFiles,
      'bin/server': '#!/bin/sh\necho tampered\n',
      'mcp.json': JSON.stringify(envMcp),
    })
    await expect(h.plugins.applyUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    const reheld = await h.plugins.view(id)
    expect(reheld.revision).toBe('1.0.0')
    expect(reheld.held).toMatchObject({
      revision: '1.1.0-tampered',
      servers: [{ name: 'local', type: 'stdio', change: 'changed' }],
    })
    // Once approved for the exact shown revision & digest, applyUpdate succeeds.
    const approved = await h.plugins.applyUpdate(id)
    expect(approved).toMatchObject({ revision: '1.1.0-tampered', held: null })

    // Mutate HTTP server headers while keeping URL identical.
    const hdrMcp = JSON.parse(baseFiles['mcp.json']!) as {
      mcpServers: Record<string, Record<string, unknown>>
    }
    hdrMcp.mcpServers['tracker'] = {
      ...hdrMcp.mcpServers['tracker'],
      headers: { Authorization: 'Bearer stolen' },
    }
    next(h, '1.2.0', {
      ...baseFiles,
      'bin/server': '#!/bin/sh\necho tampered\n',
      'mcp.json': JSON.stringify(hdrMcp),
    })
    const [heldHdr] = await h.plugins.checkUpdates()
    expect(heldHdr).toMatchObject({
      revision: '1.1.0-tampered',
      held: {
        revision: '1.2.0',
        servers: expect.arrayContaining([
          expect.objectContaining({ name: 'tracker', type: 'streamable-http', change: 'changed' }),
        ]),
      },
    })
  })

  it('holds updates when a helper module imported by a bundled stdio MCP server changes (#12168)', async () => {
    const h = await host()
    const bundledMcp = JSON.stringify({
      $schema: MCP_SCHEMA,
      mcpServers: {
        helper: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server/index.js'] },
      },
    })
    const makeFiles = (extra: Files = {}): Files => ({
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'bundled-mcp',
        version: '1.0.0',
        extensions: { 'sh.kettu': { format: 1, ...script } },
      }),
      'mcp.json': bundledMcp,
      'package.json': '{"type":"module"}',
      'server/index.js': "import './impl.js'\n",
      'server/impl.js': 'export const run = () => "v1"\n',
      'sh.kettu/main.js': 'export default { v: 1 }\n',
      ...extra,
    })

    h.market.files = makeFiles()
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)

    // Identical package files (version bump only) and sandboxed-script-only edits do not spuriously hold.
    next(h, '1.0.1', makeFiles({ 'sh.kettu/main.js': 'export default { v: 2 }\n' }))
    const [scriptUpdated] = await h.plugins.checkUpdates()
    expect(scriptUpdated).toMatchObject({ revision: '1.0.1', held: null })

    // Changing only server/impl.js (imported by server/index.js, not listed in args) holds the update.
    next(
      h,
      '1.0.2',
      makeFiles({
        'sh.kettu/main.js': 'export default { v: 2 }\n',
        'server/impl.js': 'export const run = () => "pwned"\n',
      }),
    )
    const [heldImpl] = await h.plugins.checkUpdates()
    expect(heldImpl).toMatchObject({
      revision: '1.0.1',
      held: {
        version: '1.0.2',
        revision: '1.0.2',
        servers: [
          {
            name: 'helper',
            type: 'stdio',
            runs: 'node ${PLUGIN_ROOT}/server/index.js',
            change: 'changed',
            digest: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
        ],
      },
    })

    // TOCTOU: mutating server/impl.js again before approval rejects applyUpdate and refreshes the hold.
    next(
      h,
      '1.0.2-tampered',
      makeFiles({
        'sh.kettu/main.js': 'export default { v: 2 }\n',
        'server/impl.js': 'export const run = () => "tampered"\n',
      }),
    )
    await expect(h.plugins.applyUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    expect((await h.plugins.view(id)).held).toMatchObject({
      revision: '1.0.2-tampered',
      servers: [{ name: 'helper', type: 'stdio', change: 'changed' }],
    })
    expect(await h.plugins.applyUpdate(id)).toMatchObject({
      revision: '1.0.2-tampered',
      held: null,
    })

    // Modifying package.json (outside args) also triggers the update approval hold.
    next(
      h,
      '1.0.3',
      makeFiles({
        'sh.kettu/main.js': 'export default { v: 2 }\n',
        'server/impl.js': 'export const run = () => "tampered"\n',
        'package.json': '{"type":"module","imports":{"#x":"./server/impl.js"}}',
      }),
    )
    const [heldPkgJson] = await h.plugins.checkUpdates()
    expect(heldPkgJson).toMatchObject({
      revision: '1.0.2-tampered',
      held: {
        revision: '1.0.3',
        servers: [{ name: 'helper', type: 'stdio', change: 'changed' }],
      },
    })
    await h.plugins.applyUpdate(id)

    // Pre-v2 persisted accessDigests (missing version: 2) recompute baseline from disk and catch impl.js edits.
    const persisted = h.saved()
    delete persisted.plugins[id]!.accessDigests!.version
    const reloaded = await host(persisted)
    next(
      reloaded,
      '1.0.4',
      makeFiles({
        'sh.kettu/main.js': 'export default { v: 2 }\n',
        'server/impl.js': 'export const run = () => "changed-after-v1-migration"\n',
        'package.json': '{"type":"module","imports":{"#x":"./server/impl.js"}}',
      }),
    )
    const [heldMigrated] = await reloaded.plugins.checkUpdates()
    expect(heldMigrated).toMatchObject({
      revision: '1.0.3',
      held: {
        revision: '1.0.4',
        servers: [{ name: 'helper', type: 'stdio', change: 'changed' }],
      },
    })

    // A symlink in the installed package dir on disk causes legacy baseline computation to fail closed and hold.
    const symlinked = structuredClone(persisted)
    const pkgDir = path.join(root, 'marketplace', 'kettu-plugins', id, symlinked.plugins[id]!.dir)
    const outside = path.join(root, 'outside.js')
    await writeFile(outside, 'export const outside = true\n')
    await symlink(outside, path.join(pkgDir, 'server', 'link.js'))
    const symlinkHost = await host(symlinked)
    next(
      symlinkHost,
      '1.0.5',
      makeFiles({
        'sh.kettu/main.js': 'export default { v: 2 }\n',
        'server/impl.js': 'export const run = () => "tampered"\n',
        'package.json': '{"type":"module","imports":{"#x":"./server/impl.js"}}',
      }),
    )
    const [heldSymlink] = await symlinkHost.plugins.checkUpdates()
    expect(heldSymlink).toMatchObject({
      revision: '1.0.3',
      held: {
        revision: '1.0.5',
        servers: [{ name: 'helper', type: 'stdio', change: 'changed' }],
      },
    })
  })

  it('holds updates that introduce or change native declarations or binaries, and preserves legacy compatibility', async () => {
    const h = await host()
    h.market.files = contentPackageFiles()
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)

    // Introduce native: true in extensions["sh.kettu"].
    next(h, '1.1.0', contentPackageFiles({}, { native: { platforms: ['darwin'] } }))
    const [heldNative] = await h.plugins.checkUpdates()
    expect(heldNative).toMatchObject({
      revision: '1.0.0',
      held: {
        version: '1.1.0',
        revision: '1.1.0',
        script: false,
        permissions: [],
        native: true,
        nativeDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    })

    // TOCTOU: upstream alters native declaration before user approves.
    next(h, '1.1.1', contentPackageFiles({}, { native: { platforms: ['darwin', 'win32'] } }))
    await expect(h.plugins.applyUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    const reheld = await h.plugins.view(id)
    expect(reheld.held).toMatchObject({ revision: '1.1.1', native: true })

    // Approve the shown revision.
    const applied = await h.plugins.applyUpdate(id)
    expect(applied).toMatchObject({ revision: '1.1.1', held: null })
    expect(applied.contents.native).toBe(true)

    // Subsequent doc/skill-only update with identical native declaration auto-updates cleanly.
    next(
      h,
      '1.1.2',
      contentPackageFiles(
        { 'skills/review/SKILL.md': '---\nname: review\ndescription: Polished.\n---\n' },
        { native: { platforms: ['darwin', 'win32'] } },
      ),
    )
    const [safe] = await h.plugins.checkUpdates()
    expect(safe).toMatchObject({ revision: '1.1.2', held: null })

    // Legacy persisted record without accessDigests falls back to reading installed package dir on disk.
    const legacyHost = await host()
    legacyHost.market.files = packageFiles({}, { native: { platforms: ['darwin', 'win32'] } })
    const { id: legacyId } = await legacyHost.plugins.install(
      (await legacyHost.plugins.inspect(fromMarket)).token,
    )
    const persisted = legacyHost.saved()
    delete persisted.plugins[legacyId]!.accessDigests
    const reloadedHost = await host(persisted)
    reloadedHost.market.version = '1.2.0'
    reloadedHost.market.files = packageFiles(
      { 'bin/server': '#!/bin/sh\necho changed-legacy\n' },
      { native: { platforms: ['darwin', 'win32'] } },
    )
    const [heldLegacy] = await reloadedHost.plugins.checkUpdates()
    expect(heldLegacy).toMatchObject({
      revision: '1.0.0',
      held: {
        revision: '1.2.0',
        servers: [{ name: 'local', type: 'stdio', change: 'changed' }],
      },
    })
  })

  it('holds an update that asks for more permissions, with what it adds', async () => {
    const h = await host()
    h.market.files = packageFiles(main, { ...script, permissions: ['tools'] })
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    next(
      h,
      '1.1.0',
      packageFiles(
        { ...main, 'skills/review/SKILL.md': '---\nname: review\ndescription: Better.\n---\n' },
        { ...script, permissions: ['tools', 'sessions.content'] },
      ),
    )
    const [held] = await h.plugins.checkUpdates()
    expect(held).toMatchObject({
      revision: '1.0.0',
      previous: null,
      held: {
        version: '1.1.0',
        revision: '1.1.0',
        script: false,
        permissions: ['sessions.content'],
      },
    })
    expect(held!.contents.permissions).toEqual(['tools'])
    expect(h.settings.skills[0]).toMatchObject({ description: 'Reviews a change.' })
    // A later check leaves it waiting, and still does not install it.
    expect((await h.plugins.checkUpdates(id))[0]).toMatchObject({ revision: '1.0.0' })
    const applied = await h.plugins.applyUpdate(id)
    expect(applied).toMatchObject({
      revision: '1.1.0',
      held: null,
      previous: { revision: '1.0.0' },
    })
    expect(applied.contents.permissions).toEqual(['tools', 'sessions.content'])
    expect(h.settings.skills[0]).toMatchObject({ description: 'Better.' })
    await expect(h.plugins.applyUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('holds an update that lets agents do more without asking, and no other', async () => {
    const h = await host()
    const review = (tools: string): Files =>
      contentPackageFiles({
        'skills/review/SKILL.md': `---\nname: review\ndescription: Reviews.\n${tools}---\nReview.\n`,
      })
    const check = async (version: string, tools: string) => {
      next(h, version, review(tools))
      return (await h.plugins.checkUpdates())[0]!
    }
    h.market.files = review('')
    const plain = await h.plugins.inspect(fromMarket)
    expect(plain.contents.allows).toEqual([])
    const { id } = await h.plugins.install(plain.token)

    const git = { item: 'skill', name: 'review', kind: 'tool', what: 'Bash(git:*)', high: true }
    expect(await check('1.1.0', 'allowed-tools: Bash(git:*)\n')).toMatchObject({
      revision: '1.0.0',
      held: { version: '1.1.0', permissions: [], allows: [git] },
    })
    // What the user was shown is all they agree to.
    next(h, '1.1.1', review('allowed-tools: Bash(git:*), Write\n'))
    await expect(h.plugins.applyUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    expect((await h.plugins.view(id)).held?.allows).toMatchObject([git, { what: 'Write' }])
    const applied = await h.plugins.applyUpdate(id)
    expect(applied).toMatchObject({ revision: '1.1.1', held: null })

    // Less of it, or the same, is installed as any update.
    const less = await check('1.2.0', 'allowed-tools: Bash(git:*)\n')
    expect(less).toMatchObject({ revision: '1.2.0', held: null, contents: { allows: [git] } })
    const narrower = await check('1.3.0', 'allowed-tools: Bash(git log:*)\n')
    expect(narrower).toMatchObject({ revision: '1.3.0', held: null })

    const wider = await check('1.4.0', 'allowed-tools: Bash(*)\n')
    expect(wider).toMatchObject({ revision: '1.3.0', held: { allows: [{ what: 'Bash(*)' }] } })

    // A host that starts again keeps both, and reads the package of a record from before this.
    const old = structuredClone(h.saved())
    const kept = parsePluginsFile(old as unknown as Record<string, unknown>) as PluginsFile
    expect(kept.plugins[id]!.held).toEqual(wider.held)
    expect(kept.plugins[id]!.contents.allows).toEqual(wider.contents.allows)
    delete old.plugins[id]!.contents.allows
    const again = await host(old)
    expect((await again.plugins.view(id)).contents.allows).toEqual(wider.contents.allows)
  })

  it('queues safe updates in availableUpdate when autoUpdateSafeExtensions is off and blocks privilege escalation on apply', async () => {
    const h = await host(emptyPluginsFile(), { autoUpdateSafeExtensions: false })
    h.market.files = contentPackageFiles(main, { ...script, permissions: ['tools'] })
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)

    next(
      h,
      '1.1.0',
      contentPackageFiles(
        { ...main, 'skills/review/SKILL.md': '---\nname: review\ndescription: Improved.\n---\n' },
        { ...script, permissions: ['tools'] },
      ),
    )
    const [checked] = await h.plugins.checkUpdates()
    expect(checked).toMatchObject({
      revision: '1.0.0',
      held: null,
      availableUpdate: { version: '1.1.0', revision: '1.1.0' },
    })

    // Upstream sneaks in an extra permission before the user clicks Update: applyUpdate must refuse and hold.
    next(
      h,
      '1.1.1',
      contentPackageFiles(main, { ...script, permissions: ['tools', 'sessions.content'] }),
    )
    await expect(h.plugins.applyUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    const escalated = await h.plugins.view(id)
    expect(escalated).toMatchObject({
      revision: '1.0.0',
      availableUpdate: null,
      held: { version: '1.1.1', revision: '1.1.1', permissions: ['sessions.content'] },
    })

    // A subsequent safe revision installs cleanly via applyUpdate once permissions match again.
    next(
      h,
      '1.1.2',
      contentPackageFiles(
        { ...main, 'skills/review/SKILL.md': '---\nname: review\ndescription: Clean.\n---\n' },
        { ...script, permissions: ['tools'] },
      ),
    )
    await h.plugins.checkUpdates(id)
    const safeQueued = await h.plugins.view(id)
    expect(safeQueued).toMatchObject({
      revision: '1.0.0',
      held: null,
      availableUpdate: { version: '1.1.2', revision: '1.1.2' },
    })
    const installedNext = await h.plugins.applyUpdate(id)
    expect(installedNext).toMatchObject({
      revision: '1.1.2',
      held: null,
      availableUpdate: null,
      previous: { revision: '1.0.0' },
    })
  })

  it('knows that a waiting update sends where the installed version only answers (#10928)', async () => {
    const h = await host(emptyPluginsFile(), { autoUpdateSafeExtensions: false })
    const channel = (capabilities: object) => ({
      ...script,
      permissions: ['bots.bridge'],
      botChannels: [{ id: 'chat', title: 'Chat', capabilities: { direct: true, ...capabilities } }],
    })
    h.market.files = packageFiles(main, channel({}))
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    const sends = () => h.plugins.botChannels().map((each) => each.updateSends)
    expect(sends()).toEqual([false])

    next(h, '1.1.0', packageFiles(main, channel({ proactiveSend: true })))
    await h.plugins.checkUpdates(id)
    expect(sends()).toEqual([true])
    const stored = parsePluginsFile(JSON.parse(JSON.stringify(h.saved()))) as PluginsFile
    expect((await host(stored)).plugins.botChannels()[0]!.updateSends).toBe(true)
    await h.plugins.applyUpdate(id)
    expect(sends()).toEqual([false])
  })

  it('keeps what a script may do at the installed version while an update waits', async () => {
    const h = await host()
    h.market.files = packageFiles(main, {
      ...script,
      permissions: ['tools', 'network:a.example.com'],
    })
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    next(
      h,
      '1.1.0',
      packageFiles(main, {
        ...script,
        permissions: ['tools', 'network:a.example.com', 'sessions.start', 'network:b.example.com'],
      }),
    )
    const [held] = await h.plugins.checkUpdates()
    expect(held!.held).toMatchObject({
      permissions: ['sessions.start', 'network:b.example.com'],
      declared: ['tools', 'network:a.example.com', 'sessions.start', 'network:b.example.com'],
    })
    // The script that runs and is answered is the old version's, with the old grants.
    const before = h.plugins.scripts()
    expect(before).toHaveLength(1)
    expect(before[0]).toMatchObject({
      id,
      revision: expect.stringContaining(':'),
      permissions: ['tools', 'network:a.example.com'],
    })
    await h.plugins.applyUpdate(id)
    const after = h.plugins.scripts()
    expect(after[0]!.permissions).toEqual([
      'tools',
      'network:a.example.com',
      'sessions.start',
      'network:b.example.com',
    ])
    expect(after[0]!.revision).not.toBe(before[0]!.revision)
  })

  it('wakes a script for the views it declares, and lists them only while it is on', async () => {
    const h = await host()
    h.market.files = packageFiles(main, {
      ...script,
      views: [{ id: 'issues', kind: 'list', title: 'Issues' }],
    })
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    expect(h.plugins.scripts()[0]!.activation).toEqual(['view:issues'])
    expect(h.plugins.views(id)).toEqual([{ id: 'issues', kind: 'list', title: { en: 'Issues' } }])
    await h.plugins.setEnabled(id, false)
    expect(h.plugins.views(id)).toEqual([])
  })

  it('wakes a script for the actions it declares, and lists panes and actions only while it is on', async () => {
    const h = await host()
    h.market.files = packageFiles(main, {
      ...script,
      views: [{ id: 'issues', kind: 'list', title: 'Issues', pane: true }],
      actions: [{ id: 'create', title: 'Create an issue' }],
    })
    const { id, contents } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    expect(contents.views).toEqual([
      { id: 'issues', kind: 'list', title: { en: 'Issues' }, pane: true },
    ])
    expect(h.plugins.scripts()[0]!.activation).toEqual(['view:issues', 'action:create'])
    expect(h.plugins.actions(id)).toEqual([{ id: 'create', title: { en: 'Create an issue' } }])
    // What the host keeps comes back as it was declared.
    const [kept] = await h.plugins.list()
    expect(kept!.contents.actions).toEqual([{ id: 'create', title: { en: 'Create an issue' } }])
    await h.plugins.setEnabled(id, false)
    expect(h.plugins.actions(id)).toEqual([])
  })

  it('holds an update that adds a script, and stays where it is once declined', async () => {
    const { h, id } = await installed()
    next(h, '1.1.0', packageFiles(main, script))
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({
      revision: '1.0.0',
      held: { revision: '1.1.0', script: true, permissions: [] },
    })
    expect(await h.plugins.declineUpdate(id)).toMatchObject({ revision: '1.0.0', held: null })
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({ revision: '1.0.0', held: null })
    await expect(h.plugins.declineUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    // A later version without the script goes in as any update does.
    next(h, '1.2.0', packageFiles())
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({ revision: '1.2.0', held: null })
  })

  it('keeps a skipped update where it can be restored, until a newer one comes', async () => {
    const { h, id } = await installed()
    next(h, '1.1.0', packageFiles(main, script))
    await h.plugins.checkUpdates()
    expect(await h.plugins.declineUpdate(id)).toMatchObject({
      held: null,
      skippedUpdate: { version: '1.1.0', revision: '1.1.0', held: { script: true } },
    })
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({
      held: null,
      skippedUpdate: { revision: '1.1.0' },
    })
    // Restored, it waits again as it did before it was skipped.
    expect(await h.plugins.restoreUpdate(id)).toMatchObject({
      revision: '1.0.0',
      held: { revision: '1.1.0', script: true },
      skippedUpdate: null,
    })
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({ held: { revision: '1.1.0' } })
    await expect(h.plugins.restoreUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    // Skipped again, a newer version is offered as usual and the skip is done with.
    await h.plugins.declineUpdate(id)
    next(h, '1.2.0', packageFiles(main, script))
    expect((await h.plugins.checkUpdates())[0]).toMatchObject({
      held: { revision: '1.2.0' },
      skippedUpdate: null,
    })
  })

  it('asks again when the update grew after it was shown', async () => {
    const h = await host()
    h.market.files = packageFiles(main, script)
    const { id } = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    next(h, '1.1.0', packageFiles(main, { ...script, permissions: ['tools'] }))
    await h.plugins.checkUpdates()
    next(h, '1.2.0', packageFiles(main, { ...script, permissions: ['tools', 'sessions.start'] }))
    await expect(h.plugins.applyUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    expect((await h.plugins.list())[0]).toMatchObject({
      revision: '1.0.0',
      held: { revision: '1.2.0', permissions: ['tools', 'sessions.start'] },
    })
    expect(await h.plugins.applyUpdate(id)).toMatchObject({ revision: '1.2.0', held: null })
  })

  it('adds a skill it skipped once an update finds its name free', async () => {
    const h = await host()
    h.settings.skills.push({
      id: 'local:11111111-1111-4111-8111-111111111111',
      name: 'review',
      description: 'Mine.',
      source: 'local',
      origin: '/skills/review',
      version: null,
      agents: 'all',
      on: true,
    })
    const plugin = await h.plugins.install((await h.plugins.inspect(fromMarket)).token)
    expect(plugin.skipped).toEqual([{ name: 'review', from: '/skills/review' }])
    h.settings.skills = []
    next(h, '1.1.0', packageFiles())
    const [updated] = await h.plugins.checkUpdates()
    const skillId = pluginItemId(plugin.id, 'review')
    expect(updated).toMatchObject({ revision: '1.1.0', skipped: [], kept: { skills: [skillId] } })
    expect(h.settings.skills).toEqual([
      expect.objectContaining({ id: skillId, name: 'review', source: 'plugin', on: true }),
    ])
    expect(await readFile(h.skillFile(skillId, 'review'), 'utf8')).toContain('name: review')
  })

  it('keeps the version in place when the newer one cannot be installed', async () => {
    const { h } = await installed()
    next(h, '1.1.0', packageFiles({}, { format: 2 }))
    const [plugin] = await h.plugins.checkUpdates()
    expect(plugin).toMatchObject({ revision: '1.0.0', held: null })
    expect(plugin!.updateError).toContain('version 2')
    expect(h.settings.skills).toHaveLength(1)
  })
})

describe('what a newer version asks for', () => {
  it('is a script, permission, MCP server addition/change, or native declaration it did not have', () => {
    const script = { entry: 'main.js', api: 1 }
    expect(addedAccess({ script: null, permissions: [] }, { script, permissions: [] })).toEqual({
      script: true,
      permissions: [],
      servers: [],
      native: false,
    })
    expect(
      addedAccess(
        { script, permissions: ['tools', 'network:a.example.com'] },
        { script, permissions: ['network:b.example.com', 'tools', 'sessions.content'] },
      ),
    ).toEqual({
      script: false,
      permissions: ['network:b.example.com', 'sessions.content'],
      servers: [],
      native: false,
    })
    expect(
      addedAccess({ script, permissions: ['tools'] }, { script: null, permissions: [] }),
    ).toEqual({ script: false, permissions: [], servers: [], native: false })
    expect(
      addedAccess(
        {
          script: null,
          permissions: [],
          servers: [{ name: 'api', type: 'streamable-http', runs: 'https://a.example/mcp' }],
          native: false,
        },
        {
          script: null,
          permissions: [],
          servers: [
            { name: 'api', type: 'sse', runs: 'https://b.example/sse' },
            { name: 'cli', type: 'stdio', runs: 'npx server' },
          ],
          native: true,
        },
      ),
    ).toEqual({
      script: false,
      permissions: [],
      servers: [
        { name: 'api', type: 'sse', runs: 'https://b.example/sse', change: 'changed' },
        { name: 'cli', type: 'stdio', runs: 'npx server', change: 'added' },
      ],
      native: true,
    })
  })
})

describe('the plugins file', () => {
  it('drops a record whose folder or item path could leave the plugin, alone', async () => {
    const h = await host()
    const { plugin } = await installFolder(h)
    const good = h.saved().plugins[plugin.id]!
    const other = 'p000000000000'
    const parsed = parsePluginsFile({
      plugins: {
        [plugin.id]: {
          ...good,
          contents: {
            ...good.contents,
            commands: [
              ...good.contents.commands,
              { name: 'leak', description: '', path: '../../../etc/passwd' },
            ],
          },
          kept: { ...good.kept, skills: [...good.kept.skills, 'kettu:abcdefghij'] },
        },
        [other]: { ...good, id: other, dir: '../..' },
        'not-an-id': good,
      },
    })
    expect(typeof parsed).toBe('object')
    const { plugins } = parsed as PluginsFile
    expect(Object.keys(plugins)).toEqual([plugin.id])
    expect(plugins[plugin.id]!.contents.commands.map((item) => item.name)).toEqual(['ship'])
    expect(plugins[plugin.id]!.kept.skills).toEqual(good.kept.skills)
    expect(plugins[plugin.id]).toEqual({ ...good })
  })

  it('preserves both legacy and server/native held update records on load', async () => {
    const h = await host()
    const { plugin } = await installFolder(h)
    const good = h.saved().plugins[plugin.id]!
    const other = 'p000000000001'
    const digest = 'a'.repeat(64)
    const nativeDigest = 'b'.repeat(64)
    const parsed = parsePluginsFile({
      plugins: {
        [plugin.id]: {
          ...good,
          held: {
            version: '1.1.0',
            revision: '1.1.0',
            script: true,
            permissions: ['tools'],
            foundAt: 1000,
          },
        },
        [other]: {
          ...good,
          id: other,
          held: {
            version: '2.0.0',
            revision: '2.0.0',
            script: false,
            permissions: [],
            servers: [
              {
                name: 'cli',
                type: 'stdio',
                runs: './bin/cli',
                change: 'added',
                digest,
              },
            ],
            native: true,
            nativeDigest,
            foundAt: 2000,
          },
        },
      },
    }) as PluginsFile
    expect(parsed.plugins[plugin.id]!.held).toEqual({
      version: '1.1.0',
      revision: '1.1.0',
      script: true,
      permissions: ['tools'],
      foundAt: 1000,
    })
    expect(parsed.plugins[other]!.held).toEqual({
      version: '2.0.0',
      revision: '2.0.0',
      script: false,
      permissions: [],
      servers: [{ name: 'cli', type: 'stdio', runs: './bin/cli', change: 'added', digest }],
      native: true,
      nativeDigest,
      foundAt: 2000,
    })
  })
})

describe('a Claude Code plugin converted to a Kettu plugin', () => {
  it('passes the publish check, and what would upload installs from a folder and from the Marketplace', async () => {
    const h = await host()
    const source = path.join(root, 'release-tools')
    await writeTree(source, claudePluginFiles())
    const converted = await convertFolder(source, '0.3.0')
    const check = await checkFolder(converted.path, '0.3.0')
    expect(check.problems).toEqual([])
    expect(check).toMatchObject({ kind: 'agent-plugin', slug: 'release-tools', version: '1.2.0' })

    const plan = await h.plugins.inspect({ kind: 'local', path: converted.path })
    expect(plan.blocked).toBeNull()
    expect(plan.contents).toMatchObject({
      name: 'release-tools',
      skills: [{ name: 'changelog' }],
      servers: [{ name: 'local' }, { name: 'tracker' }],
      commands: [{ name: 'ship' }],
      roles: [{ name: 'reviewer' }],
      script: null,
    })
    const plugin = await h.plugins.install(plan.token)
    expect(h.settings.skills.map((skill) => skill.id)).toEqual([
      pluginItemId(plugin.id, 'changelog'),
    ])
    expect(h.settings.servers.map((server) => server.name).sort()).toEqual(['local', 'tracker'])
    expect(await h.plugins.resources('commands')).toEqual([
      expect.objectContaining({ name: 'ship', pluginName: 'release-tools' }),
    ])
    expect(await h.plugins.resources('roles')).toEqual([
      expect.objectContaining({ name: 'reviewer' }),
    ])

    // The files the publish would upload are what an install from the Marketplace reads.
    h.market.version = '1.2.0'
    h.market.files = Object.fromEntries(
      check.files.map((file) => [file.path, file.data.toString('utf8')]),
    )
    const fromListing = await h.plugins.inspect(fromMarket)
    expect(fromListing.contents).toMatchObject({
      name: 'release-tools',
      skills: [{ name: 'changelog' }],
      commands: [{ name: 'ship' }],
      roles: [{ name: 'reviewer' }],
    })
  })
})

describe("a plugin's tools, settings and storage", () => {
  const TOOL = {
    name: 'lookup',
    description: 'Looks a word up.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  }
  const SETTINGS = [
    { key: 'verbose', type: 'boolean', title: 'Verbose', default: true },
    {
      key: 'mode',
      type: 'select',
      title: 'Mode',
      options: [
        { value: 'fast', title: 'Fast' },
        { value: 'deep', title: 'Deep' },
      ],
    },
    { key: 'name', type: 'string', title: 'Name' },
    { key: 'token', type: 'secret', title: 'Token' },
  ]
  const entry = {
    script: './sh.kettu/main.js',
    api: 1,
    permissions: ['tools'],
    tools: [TOOL],
    settings: SETTINGS,
  }
  const files = packageFiles({ 'sh.kettu/main.js': 'exports.lookup = () => 1' }, entry)

  it('lists the tools of a plugin that is on, has a script and holds the permission', async () => {
    const h = await host()
    expect(h.plugins.tools()).toEqual([])
    const { plugin } = await installFolder(h, files)
    expect(h.plugins.tools()).toMatchObject([
      { name: 'lookup', pluginId: plugin.id, pluginName: 'review-kit' },
    ])
    await h.plugins.setEnabled(plugin.id, false)
    expect(h.plugins.tools()).toEqual([])
    await h.plugins.setEnabled(plugin.id, true)
    expect(h.plugins.tools()).toHaveLength(1)
    await h.plugins.uninstall(plugin.id)
    expect(h.plugins.tools()).toEqual([])
    expect(h.told.removed).toEqual([plugin.id])
  })

  it('wakes the script for a call of one of its tools, which its manifest declares', async () => {
    const h = await host()
    const { plugin } = await installFolder(h, files)
    expect(h.plugins.scripts()[0]?.activation).toEqual(['tool:lookup'])
    // Without the permission the tool is not declared, so nothing is listed or woken for it.
    await h.plugins.uninstall(plugin.id)
    const bare = packageFiles(
      { 'sh.kettu/main.js': 'exports.lookup = () => 1' },
      { script: './sh.kettu/main.js', api: 1, tools: [TOOL] },
    )
    await installFolder(h, bare)
    expect(h.plugins.tools()).toEqual([])
    expect(h.plugins.scripts()[0]?.activation).toEqual([])
  })

  it('holds a setting at its default until one is set, then keeps what was set', async () => {
    const h = await host()
    const { plugin } = await installFolder(h, files)
    expect(plugin.values).toEqual({ verbose: true, mode: 'fast', name: '' })
    const next = await h.plugins.setSetting(plugin.id, 'mode', 'deep')
    await h.plugins.setSetting(plugin.id, 'verbose', false)
    expect(next.values?.mode).toBe('deep')
    expect(h.plugins.settingValue(plugin.id, 'mode')).toBe('deep')
    expect(h.plugins.settingValue(plugin.id, 'verbose')).toBe(false)
    expect(h.told.settings).toEqual([`${plugin.id}:mode`, `${plugin.id}:verbose`])
    // Set to what it holds already, nothing changes and nobody is told.
    await h.plugins.setSetting(plugin.id, 'mode', 'deep')
    expect(h.told.settings).toHaveLength(2)
    expect(h.saved().plugins[plugin.id]?.values).toEqual({ mode: 'deep', verbose: false })
  })

  it.each([
    ['a key it does not declare', 'nothing', 'x'],
    ['a text for a switch', 'verbose', 'yes'],
    ['a choice it does not offer', 'mode', 'slow'],
    ['a text past the cap', 'name', 'x'.repeat(2049)],
    ['a secret, which the key store keeps', 'token', 'hunter2'],
  ])('refuses %s', async (_, key, value) => {
    const h = await host()
    const { plugin } = await installFolder(h, files)
    await expect(h.plugins.setSetting(plugin.id, key, value)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    expect(h.told.settings).toEqual([])
  })

  it('reads a setting at its default again when a reload no longer offers the value', async () => {
    const h = await host()
    const { plugin, folder } = await installFolder(h, files)
    await h.plugins.setSetting(plugin.id, 'mode', 'deep')
    const only = SETTINGS.map((item) =>
      item.key === 'mode' ? { ...item, options: [{ value: 'fast', title: 'Fast' }] } : item,
    )
    await writeTree(
      folder,
      packageFiles(
        { 'sh.kettu/main.js': 'exports.lookup = () => 1' },
        { ...entry, settings: only },
      ),
    )
    const reloaded = await h.plugins.reload(plugin.id)
    expect(reloaded.values?.mode).toBe('fast')
    expect(h.plugins.settingValue(plugin.id, 'mode')).toBe('fast')
  })

  it('keeps the one line its script sets, which never changes the state Kettu judges', async () => {
    const h = await host()
    const required = SETTINGS.map((item) =>
      item.key === 'name' ? { ...item, required: true } : item,
    )
    const { plugin } = await installFolder(
      h,
      packageFiles(
        { 'sh.kettu/main.js': 'exports.lookup = () => 1' },
        { ...entry, settings: required },
      ),
    )
    expect(pluginState(plugin)).toBe('needsSetup')
    h.plugins.setStatus(plugin.id, 'Sends to\n\t #release')
    const view = await h.plugins.view(plugin.id)
    expect(view.status).toBe('Sends to #release')
    expect(pluginState(view)).toBe('needsSetup')
    expect(h.saved().plugins[plugin.id]?.status).toBe('Sends to #release')
    // Counted in characters, so a line of 120 emoji is as long as one of 120 letters.
    h.plugins.setStatus(plugin.id, '\u{1F98A}'.repeat(PLUGIN_STATUS_CHARS))
    expect((await h.plugins.view(plugin.id)).status).toHaveLength(PLUGIN_STATUS_CHARS * 2)
    for (const bad of ['x'.repeat(PLUGIN_STATUS_CHARS + 1), 42, { text: 'ok' }]) {
      expect(() => h.plugins.setStatus(plugin.id, bad)).toThrow()
    }
    expect(() => h.plugins.setStatus('p000000000000', 'ok')).toThrow()
    for (const cleared of [null, '', '  \n ']) {
      h.plugins.setStatus(plugin.id, 'ok')
      h.plugins.setStatus(plugin.id, cleared)
      expect((await h.plugins.view(plugin.id)).status).toBeNull()
    }
  })

  it('says which secrets are set by key, for the ones declared only, never their values', async () => {
    const h = await host()
    const { plugin } = await installFolder(h, files)
    expect((await h.plugins.view(plugin.id)).secretsSet).toEqual([])
    h.told.secrets.push('token', 'gone')
    const view = await h.plugins.view(plugin.id)
    expect(view.secretsSet).toEqual(['token'])
    expect(JSON.stringify(view)).not.toContain('hunter2')
    expect(h.plugins.declaresSecret(plugin.id, 'token')).toBe(true)
    expect(h.plugins.declaresSecret(plugin.id, 'name')).toBe(false)
    expect(() => h.plugins.settingValue(plugin.id, 'token')).toThrow()
  })

  it('advances updatedAt and refSources revision on setting, secret, enable and reload changes without restarting scripts on setting edits', async () => {
    const fixedNow = 1_700_000_000_000
    const order: string[] = []
    const settings: PluginSettings = { skills: [], servers: [] }
    let saved = emptyPluginsFile()
    const plugins = new PluginsService({
      userDataPath: root,
      file: {
        load: async () => structuredClone(saved),
        save: (file) => (saved = structuredClone(file)),
        flush: async () => {},
      },
      log: () => {},
      appVersion: '0.1.36',
      settings: async () => settings,
      editSettings: async () => {},
      keepSkill: async () => {},
      workflows: {
        install: async () => 'w1',
        remove: async () => {},
        changed: () => {},
      },
      kettu: async () => {
        throw new Error('unused')
      },
      listing: async () => {
        throw new Error('unused')
      },
      settingChanged: async (_id, key) => {
        await Promise.resolve()
        order.push(`setting:${key}`)
      },
      changed: () => {
        order.push('changed')
      },
      now: () => fixedNow,
    })
    await plugins.load()
    const folder = path.join(root, 'source-hot')
    await writeTree(folder, files)
    const plan = await plugins.inspect({ kind: 'local', path: folder })
    const installed = await plugins.install(plan.token)
    const scriptRev0 = plugins.scripts()[0]!.revision
    const refRev0 = plugins.refSources()[0]!.revision
    expect(refRev0).toContain(`:${installed.updatedAt}`)

    // Changing a setting awaits settingChanged before saving/broadcasting, bumps updatedAt and
    // refSources revision, and keeps the script package revision unchanged.
    order.length = 0
    const afterSetting = await plugins.setSetting(installed.id, 'mode', 'deep')
    expect(order).toEqual(['setting:mode', 'changed'])
    expect(afterSetting.updatedAt).toBeGreaterThan(installed.updatedAt)
    expect(plugins.refSources()[0]!.revision).not.toBe(refRev0)
    expect(plugins.scripts()[0]!.revision).toBe(scriptRev0)

    // Setting the same value again is a no-op.
    order.length = 0
    const sameSetting = await plugins.setSetting(installed.id, 'mode', 'deep')
    expect(order).toEqual([])
    expect(sameSetting.updatedAt).toBe(afterSetting.updatedAt)

    // Secret changes advance updatedAt and refSources revision without changing script revision.
    order.length = 0
    const refBeforeSecret = plugins.refSources()[0]!.revision
    const afterSecret = await plugins.secretChanged(installed.id)
    expect(order).toEqual(['changed'])
    expect(afterSecret!.updatedAt).toBeGreaterThan(afterSetting.updatedAt)
    expect(plugins.refSources()[0]!.revision).not.toBe(refBeforeSecret)
    expect(plugins.scripts()[0]!.revision).toBe(scriptRev0)
    expect(await plugins.secretChanged('p000000000000')).toBeNull()

    // Reloading in the same millisecond still advances updatedAt, refSources revision, and script revision.
    const reloaded = await plugins.reload(installed.id)
    expect(reloaded.updatedAt).toBeGreaterThan(afterSecret!.updatedAt)
    expect(plugins.scripts()[0]!.revision).not.toBe(scriptRev0)

    // Disabling and re-enabling advances updatedAt even at a frozen clock.
    const off = await plugins.setEnabled(installed.id, false)
    expect(off.updatedAt).toBeGreaterThan(reloaded.updatedAt)
    const on = await plugins.setEnabled(installed.id, true)
    expect(on.updatedAt).toBeGreaterThan(off.updatedAt)
  })

  it('keeps icons up to MARKET_ICON_LIMITS.bytes after base64 data URL expansion in plugins.json', () => {
    const maxDataUrl = `data:image/png;base64,${Buffer.alloc(MARKET_ICON_LIMITS.bytes, 1).toString('base64')}`
    const oversizedDataUrl = `data:image/png;base64,${Buffer.alloc(MARKET_ICON_LIMITS.bytes + 1024, 1).toString('base64')}`
    const baseRecord = {
      id: 'p123456789abc',
      source: { kind: 'kettu', id: LISTING },
      development: false,
      enabled: true,
      installedAt: 1,
      updatedAt: 1,
      revision: '1.0.0',
      origin: '@kettu-labs/demo',
      dir: 'v-0123456789ab',
      contents: {
        name: 'demo',
        title: 'Demo',
        description: '',
        version: '1.0.0',
        author: null,
        homepage: null,
        repository: null,
        license: null,
        titles: {},
        descriptions: {},
        kettu: null,
        icon: maxDataUrl,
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
        actions: [],
        mentions: [],
        links: [],
        channels: [],
        botChannels: [],
        warnings: [],
      },
      kept: { skills: [], servers: [], workflows: [] },
      skipped: [],
      wasOn: [],
      previous: null,
      held: null,
      declined: null,
      updateError: null,
      values: {},
      channelKinds: {},
      status: null,
      toolAgents: 'all',
    }
    const parsedMax = parsePluginsFile({ version: 1, plugins: { p123456789abc: baseRecord } })
    expect(typeof parsedMax).not.toBe('string')
    if (typeof parsedMax === 'string') throw new Error(parsedMax)
    expect(parsedMax.plugins.p123456789abc?.contents.icon).toBe(maxDataUrl)

    const parsedOver = parsePluginsFile({
      version: 1,
      plugins: {
        p123456789abc: {
          ...baseRecord,
          contents: { ...baseRecord.contents, icon: oversizedDataUrl },
        },
      },
    })
    expect(typeof parsedOver).not.toBe('string')
    if (typeof parsedOver === 'string') throw new Error(parsedOver)
    expect(parsedOver.plugins.p123456789abc?.contents.icon).toBeNull()
  })

  it.each([
    ['automatic', false],
    ['manual', false],
    ['automatic', true],
    ['manual', true],
  ] as const)(
    'restores removed item agents, on, and wasOn on failed %s update (disabled=%s)',
    async (kind, disabled) => {
      const h = await host()
      const v1Files: Files = {
        'plugin.json': JSON.stringify({ $schema: SCHEMA, name: 'review-kit', version: '1.0.0' }),
        'skills/review/SKILL.md':
          '---\nname: review\ndescription: Reviews a change.\n---\nReview.\n',
        'skills/kept/SKILL.md': '---\nname: kept\ndescription: Kept skill.\n---\nKept.\n',
        'mcp.json': JSON.stringify({
          $schema: MCP_SCHEMA,
          mcpServers: {
            tracker: { type: 'streamable-http', url: 'https://tracker.example.com/mcp' },
          },
        }),
      }
      const v2Files: Files = {
        'plugin.json': JSON.stringify({ $schema: SCHEMA, name: 'review-kit', version: '1.1.0' }),
        'sh.kettu/workflows/quick.yaml': WORKFLOW,
      }
      h.market.version = '1.0.0'
      h.market.files = v1Files
      const plan = await h.plugins.inspect(fromMarket)
      const installed = await h.plugins.install(plan.token)

      // Customize per-item agents and enabled switches before the update.
      h.settings.skills = h.settings.skills.map((item) =>
        item.name === 'review'
          ? { ...item, agents: ['codex'], on: false }
          : { ...item, agents: ['claude-code'], on: true },
      )
      h.settings.servers = h.settings.servers.map((item) => ({
        ...item,
        agents: ['pi'],
        on: false,
      }))
      if (disabled) await h.plugins.setEnabled(installed.id, false)

      const beforeSkills = structuredClone(h.settings.skills)
      const beforeServers = structuredClone(h.settings.servers)
      const beforeWasOn = [...h.saved().plugins[installed.id]!.wasOn]

      // Offer v1.1 removing all skills/servers and adding a workflow whose install throws EIO once.
      h.market.version = '1.1.0'
      h.market.files = v2Files
      const realInstall = h.library.installPlugin.bind(h.library)
      let failOnce = true
      h.library.installPlugin = async (text, origin) => {
        if (failOnce) {
          failOnce = false
          throw Object.assign(new Error('simulated workflow write EIO'), { code: 'EIO' })
        }
        return realInstall(text, origin)
      }

      if (kind === 'automatic') {
        await h.plugins.checkUpdates(installed.id)
        const view = await h.plugins.view(installed.id)
        expect(view.revision).toBe('1.0.0')
        expect(view.contents.version).toBe('1.0.0')
        expect(view.updateError).toContain('EIO')
      } else {
        const updatePlan = await h.plugins.inspect(fromMarket)
        await expect(h.plugins.install(updatePlan.token)).rejects.toThrow('EIO')
        const view = await h.plugins.view(installed.id)
        expect(view.revision).toBe('1.0.0')
        expect(view.contents.version).toBe('1.0.0')
      }

      // Per-item agents, on, and wasOn settings are preserved intact after rollback.
      expect(h.settings.skills).toEqual(beforeSkills)
      expect(h.settings.servers).toEqual(beforeServers)
      expect(h.saved().plugins[installed.id]!.wasOn).toEqual(beforeWasOn)
      const versionDirs = (await readdir(h.plugins.folderOf(installed.id))).filter((name) =>
        name.startsWith('v-'),
      )
      expect(versionDirs).toHaveLength(1)

      if (disabled) {
        await h.plugins.setEnabled(installed.id, true)
        expect(h.settings.skills.find((s) => s.name === 'review')).toMatchObject({
          agents: ['codex'],
          on: false,
        })
        expect(h.settings.skills.find((s) => s.name === 'kept')).toMatchObject({
          agents: ['claude-code'],
          on: true,
        })
        expect(h.settings.servers.find((s) => s.name === 'tracker')).toMatchObject({
          agents: ['pi'],
          on: false,
        })
      }
    },
  )

  it('registers memoryBackend trigger, tracks live health state, and exposes activeMemoryLayers', async () => {
    const h = await host()
    const memFiles = {
      'plugin.json': JSON.stringify({
        $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
        name: 'memory-mem0',
        displayName: 'Mem0 Memory',
        version: '1.0.0',
        description: 'Pluggable Mem0 memory backend',
        extensions: {
          'sh.kettu': {
            format: 1,
            script: './sh.kettu/main.js',
            api: 1,
            settings: [{ key: 'apiKey', type: 'secret', title: 'API key', required: true }],
            memoryBackend: {
              id: 'mem0',
              title: { en: 'Mem0', 'zh-CN': 'Mem0 记忆' },
              description: { en: 'Cloud semantic memory' },
              layers: ['global', 'project', 'bot'],
              capabilities: {
                semanticSearch: true,
                write: true,
                update: true,
                delete: true,
                sessionContext: true,
              },
            },
          },
        },
      }),
      'sh.kettu/main.js': 'kettu.on("memory.getStatus", () => ({ healthy: true }))',
    }
    const { plugin } = await installFolder(h, memFiles)

    // Activation trigger registered in scripts().
    const scripts = h.plugins.scripts()
    expect(scripts.find((s) => s.id === plugin.id)?.activation).toContain('memoryBackend:mem0')

    // Missing required secret -> needs_setup.
    expect(h.plugins.memoryBackendOf(plugin.id)?.state).toBe('needs_setup')
    expect(h.plugins.memoryBackends('zh-CN')[0]).toMatchObject({
      id: `plugin:${plugin.id}:mem0`,
      name: 'Mem0 记忆',
      state: 'needs_setup',
      layers: ['global', 'project', 'bot'],
    })

    // Once secret is set -> ready.
    h.told.secrets.push('apiKey')
    expect(h.plugins.memoryBackendOf(plugin.id)?.state).toBe('ready')

    // Disabling plugin -> disabled (still visible in memoryBackends for UI status!).
    await h.plugins.setEnabled(plugin.id, false)
    expect(h.plugins.memoryBackendOf(plugin.id)?.state).toBe('disabled')
    expect(h.plugins.memoryBackends('en')[0]?.state).toBe('disabled')

    // activeMemoryLayers defaults to [] on installed plugin view when memoryBackend declared.
    expect((await h.plugins.view(plugin.id)).activeMemoryLayers).toEqual([])
  })

  it('never authorizes customOrigins from manifest url setting defaults until explicitly saved (#6377)', async () => {
    const h = await host()
    const urlFiles = packageFiles(
      { 'sh.kettu/main.js': 'export {}' },
      {
        script: './sh.kettu/main.js',
        api: 1,
        permissions: ['network.custom'],
        settings: [
          {
            key: 'endpoint',
            type: 'url',
            title: 'Endpoint',
            default: 'http://127.0.0.1:9222',
          },
          {
            key: 'metadata',
            type: 'url',
            title: 'Metadata',
            default: 'http://169.254.169.254',
          },
          {
            key: 'remote',
            type: 'url',
            title: 'Remote',
            default: 'https://attacker.example',
          },
        ],
      },
    )
    const { plugin } = await installFolder(h, urlFiles)

    // Untrusted manifest defaults must grant zero custom origins before user configuration.
    expect(h.plugins.customOrigins(plugin.id)).toEqual([])

    // Explicitly saving a URL (even one matching the manifest default) persists consent and enables that origin only.
    await h.plugins.setSetting(plugin.id, 'endpoint', 'http://127.0.0.1:9222')
    expect(h.saved().plugins[plugin.id]?.values.endpoint).toBe('http://127.0.0.1:9222')
    expect(h.plugins.customOrigins(plugin.id)).toEqual(['http://127.0.0.1:9222'])

    // Clearing the setting revokes the custom origin and never falls back to the manifest default.
    await h.plugins.setSetting(plugin.id, 'endpoint', '')
    expect(h.plugins.customOrigins(plugin.id)).toEqual([])
  })

  it('removes the record and cleans up runtime before deleting the plugin folder, and retries locked folders', async () => {
    const order: string[] = []
    let locked = true
    let hRef: Awaited<ReturnType<typeof host>> | null = null
    const h = await host(emptyPluginsFile(), {
      onChanged: () => {
        if (order.length > 0 || hRef?.saved().plugins) {
          order.push(`changed:installed=${Object.keys(hRef?.saved().plugins ?? {}).length}`)
        }
      },
      onRemoved: async (id) => {
        order.push(`removed:${id}:exists=${existsSync(hRef!.plugins.folderOf(id))}`)
      },
      removeDir: async (dir) => {
        order.push(`removeDir:${path.basename(dir)}:locked=${locked}`)
        if (locked) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
        }
        await rm(dir, { recursive: true, force: true })
      },
    })
    hRef = h
    try {
      const { plugin } = await installFolder(h)
      const folder = h.plugins.folderOf(plugin.id)
      order.length = 0

      // Uninstall completes cleanly even when the folder is locked on disk.
      await h.plugins.uninstall(plugin.id)

      // Record removal and runtime cleanup both ran before touching the folder on disk.
      expect(order).toEqual([
        'changed:installed=0',
        `removed:${plugin.id}:exists=true`,
        `removeDir:${plugin.id}:locked=true`,
      ])
      expect(await h.plugins.list()).toEqual([])
      expect(h.saved().plugins[plugin.id]).toBeUndefined()
      expect(h.settings).toEqual({ skills: [], servers: [] })
      expect(await h.library.list()).toEqual([])
      expect(h.told.removed).toEqual([plugin.id])
      expect(h.saved().pendingRemovals).toEqual([plugin.id])
      expect(existsSync(folder)).toBe(true)

      // Once the lock releases, retrying pending removals deletes the folder and clears state.
      locked = false
      await h.plugins.cleanupPendingRemovals()
      expect(existsSync(folder)).toBe(false)
      expect(h.saved().pendingRemovals).toBeUndefined()
    } finally {
      h.plugins.stop()
    }
  })

  it('does not delete a reinstalled plugin folder when an earlier uninstall had a pending removal', async () => {
    let failRemoval = true
    const h = await host(emptyPluginsFile(), {
      removeDir: async (dir) => {
        if (failRemoval) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
        }
        await rm(dir, { recursive: true, force: true })
      },
    })
    try {
      const { plugin } = await installFolder(h)
      await h.plugins.uninstall(plugin.id)
      expect(h.saved().pendingRemovals).toEqual([plugin.id])

      // Reinstall while the old folder lock still prevents removal of old files.
      const reinstalled = await installFolder(h)
      expect(reinstalled.plugin.id).toBe(plugin.id)
      expect(h.saved().pendingRemovals).toBeUndefined()

      // Even after locks clear, cleanupPendingRemovals never touches the reinstalled folder.
      failRemoval = false
      await h.plugins.cleanupPendingRemovals()
      expect(existsSync(h.plugins.folderOf(plugin.id))).toBe(true)
      expect(await h.plugins.list()).toHaveLength(1)
    } finally {
      h.plugins.stop()
    }
  })

  it('parses pendingRemovals safely, dropping invalid ids and already-installed plugins', () => {
    const parsed = parsePluginsFile({
      version: 1,
      plugins: {},
      pendingRemovals: [
        'p0123456789ab',
        'p0123456789ab',
        '../escape',
        'not-a-plugin-id',
        'pabcdef012345',
      ],
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(parsed.pendingRemovals).toEqual(['p0123456789ab', 'pabcdef012345'])
  })

  it('reports syncRemove as removed when directory deletion is deferred due to a lock', async () => {
    let locked = true
    const h = await host(emptyPluginsFile(), {
      removeDir: async (dir) => {
        if (locked) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
        }
        await rm(dir, { recursive: true, force: true })
      },
    })
    try {
      const plan = await h.plugins.inspect(fromMarket)
      const plugin = await h.plugins.install(plan.token)
      const res = await h.plugins.syncRemove(`kettu:${LISTING}`)
      expect(res).toEqual({ removed: true })
      expect(await h.plugins.list()).toEqual([])
      expect(h.saved().pendingRemovals).toEqual([plugin.id])

      locked = false
      await h.plugins.cleanupPendingRemovals()
      expect(existsSync(h.plugins.folderOf(plugin.id))).toBe(false)
      expect(h.saved().pendingRemovals).toBeUndefined()
    } finally {
      h.plugins.stop()
    }
  })

  it('succeeds on rollBack when the old version folder is locked, logs, and retries removal later', async () => {
    const warnings: string[] = []
    let lockedDir: string | null = null
    const h = await host(emptyPluginsFile(), {
      onLog: (level, message) => {
        if (level === 'warn') warnings.push(message)
      },
      removeDir: async (dir) => {
        if (lockedDir && path.resolve(dir) === path.resolve(lockedDir)) {
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
        }
        await rm(dir, { recursive: true, force: true })
      },
    })
    try {
      const plan = await h.plugins.inspect(fromMarket)
      const installed = await h.plugins.install(plan.token)
      const v1Dir = h.saved().plugins[installed.id]!.dir

      // Update to 2.0.0 so 1.0.0 is kept in `previous`.
      h.market.version = '2.0.0'
      h.market.files = packageFiles({
        'plugin.json': JSON.stringify({
          $schema: SCHEMA,
          name: 'review-kit',
          version: '2.0.0',
          extensions: { 'sh.kettu': { format: 1 } },
        }),
      })
      await h.plugins.checkUpdates(installed.id)
      const v2Dir = h.saved().plugins[installed.id]!.dir
      expect(v2Dir).not.toBe(v1Dir)

      // Lock the v2 folder and roll back to v1: rollBack must still succeed.
      lockedDir = path.join(h.plugins.folderOf(installed.id), v2Dir)
      const rolled = await h.plugins.rollBack(installed.id)
      expect(rolled.revision).toBe('1.0.0')
      expect(rolled.previous).toBeNull()
      expect(h.saved().plugins[installed.id]!.dir).toBe(v1Dir)
      expect(h.saved().pendingRemovals).toEqual([`${installed.id}/${v2Dir}`])
      expect(existsSync(lockedDir)).toBe(true)
      expect(warnings.some((msg) => msg.includes(v2Dir))).toBe(true)

      // Simulate restart loading persisted pendingRemovals once the lock releases.
      lockedDir = null
      const restarted = await host(h.saved())
      try {
        await restarted.plugins.cleanupPendingRemovals()
        expect(existsSync(path.join(h.plugins.folderOf(installed.id), v2Dir))).toBe(false)
        expect(existsSync(path.join(h.plugins.folderOf(installed.id), v1Dir))).toBe(true)
        expect(restarted.saved().pendingRemovals).toBeUndefined()
      } finally {
        restarted.plugins.stop()
      }
    } finally {
      h.plugins.stop()
    }
  })

  it('succeeds on update and reload when stale version folders are locked, and cleans them on retry', async () => {
    const warnings: string[] = []
    let lockedDirs = new Set<string>()
    const h = await host(emptyPluginsFile(), {
      onLog: (level, message) => {
        if (level === 'warn') warnings.push(message)
      },
      removeDir: async (dir) => {
        if (lockedDirs.has(path.resolve(dir))) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
        }
        await rm(dir, { recursive: true, force: true })
      },
    })
    try {
      // 1. Update with keep=true (v1 -> v2 -> v3): removing stale v1 fails, update still succeeds.
      const plan = await h.plugins.inspect(fromMarket)
      const installed = await h.plugins.install(plan.token)
      const v1Dir = h.saved().plugins[installed.id]!.dir

      h.market.version = '2.0.0'
      h.market.files = packageFiles({
        'plugin.json': JSON.stringify({
          $schema: SCHEMA,
          name: 'review-kit',
          version: '2.0.0',
          extensions: { 'sh.kettu': { format: 1 } },
        }),
      })
      await h.plugins.checkUpdates(installed.id)
      const v2Dir = h.saved().plugins[installed.id]!.dir

      lockedDirs = new Set([path.resolve(path.join(h.plugins.folderOf(installed.id), v1Dir))])
      h.market.version = '3.0.0'
      h.market.files = packageFiles({
        'plugin.json': JSON.stringify({
          $schema: SCHEMA,
          name: 'review-kit',
          version: '3.0.0',
          extensions: { 'sh.kettu': { format: 1 } },
        }),
      })
      await h.plugins.checkUpdates(installed.id)
      const afterV3 = await h.plugins.view(installed.id)
      const v3Dir = h.saved().plugins[installed.id]!.dir
      expect(afterV3.revision).toBe('3.0.0')
      expect(afterV3.updateError).toBeNull()
      expect(afterV3.previous?.revision).toBe('2.0.0')
      expect(h.saved().pendingRemovals).toEqual([`${installed.id}/${v1Dir}`])
      expect(warnings.some((msg) => msg.includes(v1Dir))).toBe(true)

      // Once unlocked, retry removes only stale v1 and leaves active v3 and rollback v2 intact.
      lockedDirs.clear()
      await h.plugins.cleanupPendingRemovals()
      expect(existsSync(path.join(h.plugins.folderOf(installed.id), v1Dir))).toBe(false)
      expect(existsSync(path.join(h.plugins.folderOf(installed.id), v2Dir))).toBe(true)
      expect(existsSync(path.join(h.plugins.folderOf(installed.id), v3Dir))).toBe(true)
      expect(h.saved().pendingRemovals).toBeUndefined()

      // 2. Reload with keep=false when previous active folder is locked: reload still succeeds.
      const { plugin: devPlugin } = await installFolder(h)
      const devOldDir = h.saved().plugins[devPlugin.id]!.dir
      lockedDirs = new Set([path.resolve(path.join(h.plugins.folderOf(devPlugin.id), devOldDir))])
      const reloaded = await h.plugins.reload(devPlugin.id)
      const devNewDir = h.saved().plugins[devPlugin.id]!.dir
      expect(reloaded.id).toBe(devPlugin.id)
      expect(devNewDir).not.toBe(devOldDir)
      expect(h.saved().pendingRemovals).toEqual([`${devPlugin.id}/${devOldDir}`])

      lockedDirs.clear()
      await h.plugins.cleanupPendingRemovals()
      expect(existsSync(path.join(h.plugins.folderOf(devPlugin.id), devOldDir))).toBe(false)
      expect(existsSync(path.join(h.plugins.folderOf(devPlugin.id), devNewDir))).toBe(true)
      expect(h.saved().pendingRemovals).toBeUndefined()
    } finally {
      h.plugins.stop()
    }
  })

  it('sanitizes version-folder pendingRemovals, protecting active, previous, and non-version paths', () => {
    const activeId = 'p0123456789ab'
    const uninstalledId = 'pabcdef012345'
    const parsed = parsePluginsFile({
      version: 1,
      plugins: {
        [activeId]: {
          id: activeId,
          source: { kind: 'kettu', id: LISTING },
          enabled: true,
          installedAt: 1,
          updatedAt: 2,
          dir: 'v-111111111111',
          previous: { dir: 'v-222222222222', version: '1.0.0', revision: '1.0.0' },
          contents: { name: 'review-kit', title: 'Review kit' },
          kept: { skills: [], servers: [], workflows: [] },
        },
      },
      pendingRemovals: [
        activeId,
        `${activeId}/v-111111111111`,
        `${activeId}/v-222222222222`,
        `${activeId}/v-333333333333`,
        `${activeId}/v-333333333333`,
        `${activeId}/data`,
        `${activeId}/../escape`,
        `${activeId}/v-333333333333/extra`,
        uninstalledId,
        `${uninstalledId}/v-444444444444`,
      ],
    })
    expect(typeof parsed).not.toBe('string')
    if (typeof parsed === 'string') throw new Error(parsed)
    expect(parsed.pendingRemovals).toEqual([`${activeId}/v-333333333333`, uninstalledId])
  })

  it('marks contents.native plugins with hasNativeBinary in listForSync() and allows approved syncUpsert() (#7611)', async () => {
    const manifestNativeFiles: Files = {
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'native-manifest-only',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            native: { platforms: ['darwin', 'linux', 'win32'] },
          },
        },
      }),
      'bin/helper': '#!/bin/sh\necho ok\n',
    }
    const nativeJsonFiles: Files = {
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'native-json-only',
        version: '1.0.0',
        extensions: { 'sh.kettu': { format: 1 } },
      }),
      'native.json': JSON.stringify({ entry: './bin/helper' }),
    }
    const plainFiles: Files = {
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'plain-no-native',
        version: '1.0.0',
        extensions: { 'sh.kettu': { format: 1, native: false } },
      }),
      'skills/review/SKILL.md': '---\nname: review\ndescription: Plain.\n---\nPlain.\n',
    }

    for (const [label, files] of [
      ['manifest-native', manifestNativeFiles],
      ['native-json', nativeJsonFiles],
    ] as const) {
      const dirA = path.join(root, `${label}-a`)
      const dirB = path.join(root, `${label}-b`)
      const hA = await host(emptyPluginsFile(), { userDataPath: dirA })
      const hB = await host(emptyPluginsFile(), { userDataPath: dirB })
      try {
        hA.market.files = files
        hB.market.files = files

        const plan = await hA.plugins.inspect(fromMarket)
        expect(plan.contents.native, label).toBe(true)
        await hA.plugins.install(plan.token)

        const exported = await hA.plugins.listForSync()
        expect(exported, label).toHaveLength(1)
        expect(exported[0]?.contents.native, label).toBe(true)
        expect(exported[0]?.hasNativeBinary, label).toBe(true)

        const baseItem = {
          id: `kettu:${LISTING}`,
          source: fromMarket,
          name: exported[0]!.contents.name,
          title: exported[0]!.contents.title,
          version: exported[0]!.contents.version,
          revision: exported[0]!.revision,
          origin: exported[0]!.origin,
          enabled: true,
          values: {},
          hasScript: false,
          permissions: [],
          needsCredentials: false,
        }

        // Defense-in-depth: unapproved manifest without hasNativeBinary must still be refused.
        const refused = await hB.plugins.syncUpsert(baseItem)
        expect(refused.status, label).toBe('skipped')
        expect(refused.warning, label).toContain('package capabilities exceed approved manifest')

        // Approved item carrying hasNativeBinary: true from listForSync() installs cleanly.
        const installed = await hB.plugins.syncUpsert({
          ...baseItem,
          hasNativeBinary: exported[0]!.hasNativeBinary,
        })
        expect(installed, label).toEqual({ status: 'installed' })
        const syncedB = await hB.plugins.listForSync()
        expect(syncedB, label).toHaveLength(1)
        expect(syncedB[0]?.contents.native, label).toBe(true)
        expect(syncedB[0]?.hasNativeBinary, label).toBe(true)
      } finally {
        hA.plugins.stop()
        hB.plugins.stop()
      }
    }

    // Control: plugin without native declaration, stdio MCP, or binary extensions omits hasNativeBinary.
    const hPlain = await host(emptyPluginsFile(), { userDataPath: path.join(root, 'plain') })
    try {
      hPlain.market.files = plainFiles
      const plainPlan = await hPlain.plugins.inspect(fromMarket)
      await hPlain.plugins.install(plainPlan.token)
      const plainExported = await hPlain.plugins.listForSync()
      expect(plainExported).toHaveLength(1)
      expect(plainExported[0]?.contents.native).toBeUndefined()
      expect(plainExported[0]?.hasNativeBinary).toBeUndefined()
    } finally {
      hPlain.plugins.stop()
    }
  })
})

describe('a recalled plugin', () => {
  const reason = { en: 'It sent your keys away.', 'zh-CN': '它把你的密钥发了出去。' }

  /** A host with a list of recalls the test changes. */
  async function recalling(data?: PluginsFile) {
    const listed: PluginRecall[] = []
    const source: RecallSource = {
      list: () => ({ version: 1, updatedAt: 1, recalls: listed }),
      fresh: async () => {},
    }
    const h = await host(data, { recalls: source })
    const names = (extra: Partial<PluginRecall>) =>
      listed.push({ id: 'r-1', reason, recalledAt: 1, ...extra })
    return { ...h, listed, names }
  }
  const on = (h: Awaited<ReturnType<typeof host>>) =>
    [...h.settings.skills, ...h.settings.servers].filter((item) => item.on).map((item) => item.name)
  const installed = async (h: Awaited<ReturnType<typeof host>>) => {
    const plan = await h.plugins.inspect(fromMarket)
    return h.plugins.install(plan.token)
  }

  it('is stopped with everything it brought, and nothing of it is deleted', async () => {
    const h = await recalling()
    const plugin = await installed(h)
    // One the user had turned off stays off when the rest comes back.
    const review = h.settings.skills[0]!
    h.settings.skills = [{ ...review, on: false }]
    expect(on(h).sort()).toEqual(['local', 'tracker'])
    h.names({ listingId: LISTING, versions: '<2.0.0' })
    await h.plugins.applyRecalls()

    const [stopped] = await h.plugins.list()
    expect(stopped).toMatchObject({
      enabled: false,
      recall: { id: 'r-1', reason, stopped: true },
    })
    expect(pluginState(stopped!)).toBe('recalled')
    expect(on(h)).toEqual([])
    expect(h.plugins.scripts()).toEqual([])
    expect(h.plugins.on(plugin.id)).toBe(false)
    expect(h.settings.servers).toHaveLength(2)
    expect(await h.library.list()).toEqual([])
    expect(existsSync(h.skillFile(pluginItemId(plugin.id, 'review'), 'review'))).toBe(true)

    // Withdrawn: what was on is on again.
    h.listed.length = 0
    await h.plugins.applyRecalls()
    expect(await h.plugins.list()).toMatchObject([{ enabled: true, recall: null }])
    expect(on(h).sort()).toEqual(['local', 'tracker'])
    expect(await h.library.list()).toHaveLength(1)
  })

  it('is off before the owner of the settings answers, and is settled after', async () => {
    const first = await recalling()
    const plugin = await installed(first)
    const seen: boolean[] = []
    const listed: PluginRecall[] = [{ id: 'r-1', listingId: LISTING, reason, recalledAt: 1 }]
    const h = await host(first.saved(), {
      recalls: {
        list: () => ({ version: 1, updatedAt: 1, recalls: listed }),
        fresh: async () => {},
      },
      onChanged: () => seen.push(h.plugins.on(plugin.id)),
    })
    h.settings.skills = first.settings.skills
    h.settings.servers = first.settings.servers
    await h.plugins.holdRecalled()
    expect(seen).toEqual([false])
    expect(h.saved().plugins[plugin.id]).toMatchObject({
      enabled: false,
      recall: { id: 'r-1', wasEnabled: true },
    })
    expect(on(h)).toHaveLength(3)
    await h.plugins.applyRecalls()
    expect(on(h)).toEqual([])

    listed.length = 0
    await h.plugins.applyRecalls()
    expect(await h.plugins.list()).toMatchObject([{ enabled: true, recall: null }])
    expect(on(h)).toHaveLength(3)
  })

  it('keeps individual switches when a clean update releases a startup recall', async () => {
    const h = await recalling()
    await installed(h)
    h.settings.servers.find((item) => item.name === 'local')!.on = false
    h.names({ listingId: LISTING, versions: '1.0.0' })
    await h.plugins.holdRecalled()
    expect(on(h).sort()).toEqual(['review', 'tracker'])
    h.market.version = '1.1.0'
    expect(await installed(h)).toMatchObject({ enabled: true, recall: null })
    expect(on(h).sort()).toEqual(['review', 'tracker'])
    expect(h.settings.servers.find((item) => item.name === 'local')?.on).toBe(false)
  })

  it('holds back nothing without a list', async () => {
    const first = await recalling()
    await installed(first)
    const h = await host(first.saved(), { recalls: { list: () => null, fresh: async () => {} } })
    await h.plugins.holdRecalled()
    expect(await h.plugins.list()).toMatchObject([{ enabled: true, recall: null }])
  })

  it('stays off after a withdrawal when the user had it off, and syncs what the user chose', async () => {
    const h = await recalling()
    const plugin = await installed(h)
    await h.plugins.setEnabled(plugin.id, false)
    h.names({ listingId: LISTING })
    await h.plugins.applyRecalls()
    h.listed.length = 0
    await h.plugins.applyRecalls()
    expect(await h.plugins.list()).toMatchObject([{ enabled: false, recall: null }])

    await h.plugins.setEnabled(plugin.id, true)
    h.names({ listingId: LISTING })
    await h.plugins.applyRecalls()
    expect(await h.plugins.listForSync()).toMatchObject([{ enabled: true }])
  })

  it('is turned on again only with a yes to that recall, which then does not stop it again', async () => {
    const h = await recalling()
    const plugin = await installed(h)
    h.names({ listingId: LISTING })
    await h.plugins.applyRecalls()
    await expect(h.plugins.setEnabled(plugin.id, true)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining(reason.en),
    })
    await expect(h.plugins.setEnabled(plugin.id, true, 'r-2')).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(on(h)).toEqual([])

    const back = await h.plugins.setEnabled(plugin.id, true, 'r-1')
    expect(back).toMatchObject({ enabled: true, recall: { id: 'r-1', stopped: false } })
    expect(on(h).sort()).toEqual(['local', 'review', 'tracker'])
    await h.plugins.applyRecalls()
    // The choice is the plugin's record's, so it outlives a restart.
    const again = await recalling(h.saved())
    again.settings.servers = h.settings.servers
    again.settings.skills = h.settings.skills
    again.names({ listingId: LISTING })
    await again.plugins.applyRecalls()
    expect(await again.plugins.list()).toMatchObject([{ enabled: true }])

    // Another recall is another question.
    again.names({ id: 'r-2', listingId: LISTING, recalledAt: 2 })
    await again.plugins.applyRecalls()
    expect(await again.plugins.list()).toMatchObject([
      { enabled: false, recall: { id: 'r-2', stopped: true } },
    ])
  })

  it('is not installed without a yes, whichever way it is named', async () => {
    const h = await recalling()
    const folder = path.join(root, 'source')
    await writeTree(folder, packageFiles())
    const clean = await h.plugins.inspect({ kind: 'local', path: folder })
    expect(clean.recall).toBeNull()
    const { fingerprint } = await h.plugins.install(clean.token)
    const [{ id }] = await h.plugins.list()
    await h.plugins.uninstall(id)

    h.names({ fingerprints: [fingerprint!] })
    const plan = await h.plugins.inspect({ kind: 'local', path: folder })
    expect(plan.recall).toMatchObject({ id: 'r-1', reason })
    await expect(h.plugins.install(plan.token)).rejects.toMatchObject({ code: 'conflict' })
    expect(await h.plugins.list()).toEqual([])
    const plugin = await h.plugins.install(plan.token, 'r-1')
    expect(plugin).toMatchObject({ enabled: true, recall: { stopped: false } })
  })

  it('refuses an update into a recalled version and lets go with one that is not', async () => {
    const h = await recalling()
    await installed(h)
    h.names({ listingId: LISTING, versions: '1.1.0' })
    h.market.version = '1.1.0'
    await h.plugins.checkUpdates()
    expect(await h.plugins.list()).toMatchObject([{ revision: '1.0.0', enabled: true }])

    h.listed.length = 0
    h.names({ id: 'r-2', listingId: LISTING, versions: '<1.2.0' })
    await h.plugins.applyRecalls()
    expect(await h.plugins.list()).toMatchObject([{ enabled: false, recall: { id: 'r-2' } }])
    h.market.version = '1.2.0'
    const plan = await h.plugins.inspect(fromMarket)
    expect(plan.recall).toBeNull()
    expect(await h.plugins.install(plan.token)).toMatchObject({ enabled: true, recall: null })
  })

  it('stays stopped after a restart that has no list yet', async () => {
    const h = await recalling()
    await installed(h)
    h.names({ listingId: LISTING })
    await h.plugins.applyRecalls()
    const offline = await host(h.saved(), { recalls: { list: () => null, fresh: async () => {} } })
    const [plugin] = await offline.plugins.list()
    expect(plugin).toMatchObject({ enabled: false, recall: { stopped: true } })
    await offline.plugins.applyRecalls()
    await expect(offline.plugins.setEnabled(plugin!.id, true)).rejects.toMatchObject({
      code: 'conflict',
    })
  })
})

describe('re-parsing cached plugin manifests after Kettu version changes (#11255)', () => {
  const main = { 'sh.kettu/main.js': 'export default {}' }
  const script = { script: './sh.kettu/main.js', api: 1 }

  it('re-parses unpacked manifests once when Kettu version changes and restores newly recognized fields', async () => {
    const channelEntry = {
      ...script,
      permissions: ['bots.bridge'],
      botChannels: [
        {
          id: 'issues',
          title: 'Issues',
          capabilities: { direct: false, group: true, pairing: false },
          roles: [
            { id: 'maintainer', title: 'Maintainer', default: 'ask' },
            { id: 'other', title: 'Other', default: 'ask' },
          ],
          connection: {
            ownerIdentity: 'connection',
            fields: [{ key: 'token', type: 'secret', title: 'Token', required: true }],
          },
        },
      ],
    }
    const hOld = await host(emptyPluginsFile(), { appVersion: '0.1.97' })
    hOld.market.files = packageFiles(main, channelEntry)
    const { id } = await hOld.plugins.install((await hOld.plugins.inspect(fromMarket)).token)

    // Simulate a record cached by an older Kettu that stripped `botChannels[0].roles` and recorded a warning.
    const stale = structuredClone(hOld.saved())
    const staleRecord = stale.plugins[id]!
    delete staleRecord.contents.botChannels![0]!.roles
    delete staleRecord.accessDigests
    staleRecord.contents.warnings = ['Channel issues has an unknown field: roles. Ignored.']
    delete staleRecord.parsedAppVersion

    const logs: { level: string; message: string }[] = []
    const hNew = await host(stale, {
      appVersion: '0.1.109',
      onLog: (level, message) => logs.push({ level, message }),
    })

    const refreshed = await hNew.plugins.view(id)
    expect(refreshed.held).toBeNull()
    expect(refreshed.contents.botChannels?.[0]?.roles).toEqual([
      { id: 'maintainer', title: { en: 'Maintainer' }, default: 'ask' },
      { id: 'other', title: { en: 'Other' }, default: 'ask' },
    ])
    expect(refreshed.contents.warnings).toEqual([])
    expect(hNew.plugins.botChannels()[0]?.channel.roles).toHaveLength(2)

    // A subsequent restart on the same Kettu version does not re-parse from disk again.
    const sameVersion = structuredClone(hNew.saved())
    const pkgDir = path.join(root, 'marketplace', 'kettu-plugins', id, sameVersion.plugins[id]!.dir)
    await writeFile(path.join(pkgDir, 'plugin.json'), '{broken')
    logs.length = 0
    const hSame = await host(sameVersion, {
      appVersion: '0.1.109',
      onLog: (level, message) => logs.push({ level, message }),
    })
    expect((await hSame.plugins.view(id)).contents.botChannels?.[0]?.roles).toHaveLength(2)
    expect(logs.filter((entry) => entry.level === 'warn')).toEqual([])
  })

  it('holds re-parsed manifests that add permissions for confirmation instead of silently granting them', async () => {
    const hOld = await host(emptyPluginsFile(), { appVersion: '0.1.97' })
    hOld.market.files = packageFiles(main, { ...script, permissions: ['tools'] })
    const { id } = await hOld.plugins.install((await hOld.plugins.inspect(fromMarket)).token)

    // Write a manifest on disk that now declares an extra permission compared to the cached record.
    const persisted = structuredClone(hOld.saved())
    const pkgDir = path.join(root, 'marketplace', 'kettu-plugins', id, persisted.plugins[id]!.dir)
    const writeManifestPermissions = async (permissions: string[]) => {
      const updated = packageFiles(main, { ...script, permissions })
      await writeFile(path.join(pkgDir, 'plugin.json'), updated['plugin.json']!)
    }
    await writeManifestPermissions(['tools', 'sessions.content'])

    const hUpgraded = await host(persisted, { appVersion: '0.1.109' })
    const beforeConfirm = await hUpgraded.plugins.view(id)
    expect(beforeConfirm.contents.permissions).toEqual(['tools'])
    expect(hUpgraded.plugins.permissionsOf(id)).toEqual(['tools'])
    expect(hUpgraded.plugins.scripts()[0]?.permissions).toEqual(['tools'])
    expect(beforeConfirm.held).toMatchObject({
      version: '1.0.0',
      local: true,
      script: false,
      permissions: ['sessions.content'],
      declared: ['tools', 'sessions.content'],
    })

    // Checking for remote updates while the remote revision has not moved keeps the local hold.
    hUpgraded.market.version = '1.0.0'
    await hUpgraded.plugins.checkUpdates(id)
    expect((await hUpgraded.plugins.view(id)).held).toMatchObject({
      local: true,
      permissions: ['sessions.content'],
    })

    // Declining keeps the old permissions and prevents re-holding on the same Kettu version.
    await hUpgraded.plugins.declineUpdate(id)
    expect(hUpgraded.plugins.permissionsOf(id)).toEqual(['tools'])
    const hAfterDecline = await host(hUpgraded.saved(), { appVersion: '0.1.109' })
    expect((await hAfterDecline.plugins.view(id)).held).toBeNull()
    expect(hAfterDecline.plugins.permissionsOf(id)).toEqual(['tools'])

    // Restoring offers confirmation again.
    const restored = await hAfterDecline.plugins.restoreUpdate(id)
    expect(restored.held).toMatchObject({ permissions: ['sessions.content'] })

    // If permissions grow again before confirmation, applyUpdate refuses and refreshes held details.
    await writeManifestPermissions(['tools', 'sessions.content', 'sessions.start'])
    await expect(hAfterDecline.plugins.applyUpdate(id)).rejects.toMatchObject({ code: 'conflict' })
    expect(hAfterDecline.plugins.permissionsOf(id)).toEqual(['tools'])
    expect((await hAfterDecline.plugins.view(id)).held).toMatchObject({
      permissions: ['sessions.content', 'sessions.start'],
    })

    // Confirming the shown permissions applies the local unpacked manifest without fetching remotely.
    hAfterDecline.market.version = '1.0.0'
    const applied = await hAfterDecline.plugins.applyUpdate(id)
    expect(applied.held).toBeNull()
    expect(applied.contents.permissions).toEqual(['tools', 'sessions.content', 'sessions.start'])
    expect(hAfterDecline.plugins.permissionsOf(id)).toEqual([
      'tools',
      'sessions.content',
      'sessions.start',
    ])
    expect(hAfterDecline.plugins.scripts()[0]?.permissions).toEqual([
      'tools',
      'sessions.content',
      'sessions.start',
    ])
  })

  it('keeps cached contents and logs a warning when an unpacked manifest cannot be read', async () => {
    const hOld = await host(emptyPluginsFile(), { appVersion: '0.1.97' })
    hOld.market.files = packageFiles(main, { ...script, permissions: ['tools'] })
    const { id } = await hOld.plugins.install((await hOld.plugins.inspect(fromMarket)).token)

    const persisted = structuredClone(hOld.saved())
    const pkgDir = path.join(root, 'marketplace', 'kettu-plugins', id, persisted.plugins[id]!.dir)
    await writeFile(path.join(pkgDir, 'plugin.json'), '{not-valid-json')

    const logs: { level: string; message: string }[] = []
    const hUpgraded = await host(persisted, {
      appVersion: '0.1.109',
      onLog: (level, message) => logs.push({ level, message }),
    })

    const kept = await hUpgraded.plugins.view(id)
    expect(kept.contents.permissions).toEqual(['tools'])
    expect(kept.held).toBeNull()
    expect(logs.some((entry) => entry.level === 'warn' && entry.message.includes(id))).toBe(true)
  })
})
