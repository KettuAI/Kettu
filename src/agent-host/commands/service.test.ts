import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import enHost from '@shared/locales/en/host.json'
import zhHost from '@shared/locales/zh-CN/host.json'
import type { CommunityListing } from '@shared/market-community'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { applyListEdit } from '@shared/settings'
import { applySlashChoice, mergeCommands } from '@shared/slash'
import { HostError } from '../errors'
import { PluginsService } from '../plugins/service'
import { emptyPluginsFile, type PluginsFile } from '../plugins/store'
import { CommandsService, USER_COMMANDS_DIR } from './service'

const SCHEMA_1_1_0 = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json'
const log = () => {}

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-commands-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function createPluginDir(options: {
  folder: string
  name: string
  displayName: string
  commands: Record<string, { description: string; body: string; arguments?: { name: string }[] }>
}): Promise<string> {
  const dir = path.join(root, 'packages', options.folder)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      $schema: SCHEMA_1_1_0,
      name: options.name,
      displayName: options.displayName,
      version: '1.0.0',
      extensions: { 'sh.kettu': { format: 1 } },
    }),
  )
  for (const [commandName, spec] of Object.entries(options.commands)) {
    const commandPath = path.join(dir, 'sh.kettu', 'commands', `${commandName}.md`)
    await mkdir(path.dirname(commandPath), { recursive: true })
    const argsYaml = spec.arguments
      ? `arguments:\n${spec.arguments.map((arg) => `  - name: ${arg.name}`).join('\n')}\n`
      : ''
    await writeFile(
      commandPath,
      `---\ndescription: ${spec.description}\n${argsYaml}---\n${spec.body}\n`,
    )
  }
  return dir
}

async function createHarness() {
  const userDataPath = path.join(root, 'user-data')
  await mkdir(userDataPath, { recursive: true })
  let saved: PluginsFile = emptyPluginsFile()
  const settings = { skills: [] as MarketSkill[], servers: [] as MarketServer[] }

  const plugins = new PluginsService({
    userDataPath,
    file: {
      load: async () => structuredClone(saved),
      save: (value) => {
        saved = structuredClone(value)
      },
      flush: async () => {},
    },
    log,
    appVersion: '0.3.0',
    settings: async () => ({ skills: [...settings.skills], servers: [...settings.servers] }),
    editSettings: async (edit) => {
      if (edit.skills) settings.skills = applyListEdit(settings.skills, edit.skills)
      if (edit.servers) settings.servers = applyListEdit(settings.servers, edit.servers)
    },
    keepSkill: async () => {},
    workflows: {
      install: async () => 'wf-unused',
      remove: async () => {},
      changed: () => {},
    },
    kettu: async () => {
      throw new Error('not used')
    },
    listing: async (): Promise<CommunityListing> => ({
      state: 'listed',
      listing: {
        id: 'unused',
        handle: 'unused',
        slug: 'unused',
        name: 'Unused',
        kind: 'agent-plugin',
        description: '',
        visibility: 'public',
        official: false,
        version: '1.0.0',
        versions: ['1.0.0'],
        installs: 0,
        updatedAt: '2026-01-01T00:00:00Z',
        mine: false,
      },
      server: null,
      bundle: null,
    }),
    count: () => {},
    secretsSet: () => [],
    removed: async () => {},
    settingChanged: () => {},
    autoUpdateSafeExtensions: () => true,
    changed: () => {},
  })
  await plugins.load()

  const commands = new CommandsService({
    userDataPath,
    plugins: () => plugins.resources('commands'),
    kept: () => ({ skills: [], mcp: [] }),
    log,
  })

  const installLocal = async (folderPath: string) => {
    const plan = await plugins.inspect({ kind: 'local', path: folderPath })
    expect(plan.replaces).toBeNull()
    return plugins.install(plan.token)
  }

  return { userDataPath, plugins, commands, installLocal }
}

describe('CommandsService slash disambiguation (#7487)', () => {
  it('disambiguates two same-name plugins providing the same slash command end-to-end', async () => {
    const { commands, installLocal } = await createHarness()
    const alphaDir = await createPluginDir({
      folder: 'alpha',
      name: 'kit',
      displayName: 'Alpha',
      commands: {
        review: { description: 'Alpha', body: 'Alpha text' },
      },
    })
    const betaDir = await createPluginDir({
      folder: 'beta',
      name: 'kit',
      displayName: 'Beta',
      commands: {
        review: { description: 'Beta', body: 'Beta text' },
      },
    })

    const alphaPlugin = await installLocal(alphaDir)
    const betaPlugin = await installLocal(betaDir)
    expect(alphaPlugin.id).not.toBe(betaPlugin.id)

    const kettu = await commands.list()
    const merged = mergeCommands({ builtin: [], kettu, agent: [] })
    expect(merged).toHaveLength(2)

    const alphaChoice = merged.find((item) => item.description === 'Alpha')
    const betaChoice = merged.find((item) => item.description === 'Beta')
    expect(alphaChoice?.name).toBe(`kit:review#${alphaPlugin.id}`)
    expect(betaChoice?.name).toBe(`kit:review#${betaPlugin.id}`)

    // Selecting Beta via applySlashChoice expands Beta's body and origin, never Alpha's.
    const betaPicked = applySlashChoice(
      '/review',
      { start: 0, query: 'review' },
      betaChoice!,
      merged,
    )
    expect(betaPicked.text).toBe(`/kit:review#${betaPlugin.id} `)
    const betaExpanded = await commands.expand(betaPicked.text, new Set())
    expect(betaExpanded?.run).toEqual({
      name: 'review',
      origin: { kind: 'plugin', id: betaPlugin.id, name: 'kit', title: 'Beta' },
      sent: 'Beta text',
    })

    // Selecting Alpha via applySlashChoice expands Alpha's body and origin.
    const alphaPicked = applySlashChoice(
      '/review',
      { start: 0, query: 'review' },
      alphaChoice!,
      merged,
    )
    expect(alphaPicked.text).toBe(`/kit:review#${alphaPlugin.id} `)
    const alphaExpanded = await commands.expand(alphaPicked.text, new Set())
    expect(alphaExpanded?.run).toEqual({
      name: 'review',
      origin: { kind: 'plugin', id: alphaPlugin.id, name: 'kit', title: 'Alpha' },
      sent: 'Alpha text',
    })
  })

  it('rejects manually typed ambiguous /kit:review and /review instead of silently expanding the first plugin', async () => {
    const { commands, installLocal } = await createHarness()
    const alphaDir = await createPluginDir({
      folder: 'alpha',
      name: 'kit',
      displayName: 'Alpha',
      commands: { review: { description: 'Alpha', body: 'Alpha text' } },
    })
    const betaDir = await createPluginDir({
      folder: 'beta',
      name: 'kit',
      displayName: 'Beta',
      commands: { review: { description: 'Beta', body: 'Beta text' } },
    })

    const alphaPlugin = await installLocal(alphaDir)
    const betaPlugin = await installLocal(betaDir)

    await expect(commands.expand('/kit:review ', new Set())).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining(`/kit:review#${alphaPlugin.id} (Alpha)`),
    })
    await expect(commands.expand('/kit:review ', new Set())).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining(`/kit:review#${betaPlugin.id} (Beta)`),
    })

    await expect(commands.expand('/review ', new Set())).rejects.toBeInstanceOf(HostError)
    await expect(commands.expand('/review ', new Set())).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining(`/kit:review#${betaPlugin.id} (Beta)`),
    })

    // Unknown/stale plugin id or mismatched qualifier must not fall back to another plugin.
    await expect(commands.expand('/kit:review#p000000000000 ', new Set())).resolves.toBeNull()
    await expect(commands.expand(`/other:review#${betaPlugin.id} `, new Set())).resolves.toBeNull()
  })

  it('preserves arguments when expanding a disambiguated plugin command', async () => {
    const { commands, installLocal } = await createHarness()
    const alphaDir = await createPluginDir({
      folder: 'alpha',
      name: 'kit',
      displayName: 'Alpha',
      commands: {
        review: {
          description: 'Alpha',
          arguments: [{ name: 'target' }],
          body: 'Alpha reviews {{target}}',
        },
      },
    })
    const betaDir = await createPluginDir({
      folder: 'beta',
      name: 'kit',
      displayName: 'Beta',
      commands: {
        review: {
          description: 'Beta',
          arguments: [{ name: 'target' }],
          body: 'Beta reviews {{target}}',
        },
      },
    })

    await installLocal(alphaDir)
    const betaPlugin = await installLocal(betaDir)

    const expanded = await commands.expand(`/kit:review#${betaPlugin.id} src/app.ts`, new Set())
    expect(expanded?.run).toEqual({
      name: 'review',
      origin: { kind: 'plugin', id: betaPlugin.id, name: 'kit', title: 'Beta' },
      sent: 'Beta reviews src/app.ts',
    })
  })

  it('keeps non-colliding single-plugin and distinct-plugin UX unchanged', async () => {
    const { commands, installLocal } = await createHarness()
    const alphaDir = await createPluginDir({
      folder: 'alpha',
      name: 'kit',
      displayName: 'Alpha',
      commands: { review: { description: 'Alpha', body: 'Alpha text' } },
    })
    const alphaPlugin = await installLocal(alphaDir)

    // Single plugin: unqualified `/review`, qualified `/kit:review`, and explicit id all work.
    const singleMerged = mergeCommands({ builtin: [], kettu: await commands.list(), agent: [] })
    expect(singleMerged.map((item) => item.name)).toEqual(['review'])
    expect((await commands.expand('/review ', new Set()))?.run.sent).toBe('Alpha text')
    expect((await commands.expand('/kit:review ', new Set()))?.run.sent).toBe('Alpha text')
    expect((await commands.expand(`/kit:review#${alphaPlugin.id} `, new Set()))?.run.sent).toBe(
      'Alpha text',
    )

    // Distinct plugin names (`kit` vs `other`): qualified without `#pluginId`, bare `/review` rejected.
    const otherDir = await createPluginDir({
      folder: 'beta',
      name: 'other',
      displayName: 'Beta',
      commands: { review: { description: 'Beta', body: 'Beta text' } },
    })
    const otherPlugin = await installLocal(otherDir)

    const distinctMerged = mergeCommands({ builtin: [], kettu: await commands.list(), agent: [] })
    expect(distinctMerged.map((item) => item.name)).toEqual(['kit:review', 'other:review'])

    const betaChoice = distinctMerged.find((item) => item.name === 'other:review')!
    const picked = applySlashChoice('/rev', { start: 0, query: 'rev' }, betaChoice, distinctMerged)
    expect(picked.text).toBe('/other:review ')
    expect((await commands.expand(picked.text, new Set()))?.run).toEqual({
      name: 'review',
      origin: { kind: 'plugin', id: otherPlugin.id, name: 'other', title: 'Beta' },
      sent: 'Beta text',
    })

    // Manual bare `/review` across two distinct plugins suggests `/kit:review` and `/other:review`.
    await expect(commands.expand('/review ', new Set())).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('/kit:review (Alpha)'),
    })
    await expect(commands.expand('/review ', new Set())).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('/other:review (Beta)'),
    })
  })

  it('preserves agent-own precedence and user-folder commands even with colliding plugins', async () => {
    const { userDataPath, commands, installLocal } = await createHarness()
    const userDir = path.join(userDataPath, USER_COMMANDS_DIR)
    await mkdir(userDir, { recursive: true })
    await writeFile(
      path.join(userDir, 'review.md'),
      '---\ndescription: User review\n---\nUser text\n',
    )

    // Plugin literally named `user` plus two `kit` plugins all providing `review`.
    const userNamedPluginDir = await createPluginDir({
      folder: 'user-plugin',
      name: 'user',
      displayName: 'User Plugin',
      commands: { review: { description: 'User plugin review', body: 'User plugin text' } },
    })
    const alphaDir = await createPluginDir({
      folder: 'alpha',
      name: 'kit',
      displayName: 'Alpha',
      commands: { review: { description: 'Alpha', body: 'Alpha text' } },
    })
    const betaDir = await createPluginDir({
      folder: 'beta',
      name: 'kit',
      displayName: 'Beta',
      commands: { review: { description: 'Beta', body: 'Beta text' } },
    })

    const userNamedPlugin = await installLocal(userNamedPluginDir)
    const alphaPlugin = await installLocal(alphaDir)
    const betaPlugin = await installLocal(betaDir)

    const merged = mergeCommands({
      builtin: [],
      kettu: await commands.list(),
      agent: [{ name: 'review', description: 'Agent review' }],
    })
    expect(merged.map((item) => item.name)).toEqual([
      'user:review',
      `kit:review#${alphaPlugin.id}`,
      `kit:review#${betaPlugin.id}`,
      `user:review#${userNamedPlugin.id}`,
      'review',
    ])

    // Agent's own `/review` passes through untouched when present in `agentOwn`.
    await expect(commands.expand('/review ', new Set(['review']))).resolves.toBeNull()

    // Without agentOwn, user folder owns bare `/review` and `/user:review`.
    expect((await commands.expand('/review ', new Set()))?.run).toEqual({
      name: 'review',
      origin: { kind: 'user' },
      sent: 'User text',
    })
    expect((await commands.expand('/user:review ', new Set()))?.run).toEqual({
      name: 'review',
      origin: { kind: 'user' },
      sent: 'User text',
    })

    // Plugin literally named `user` is still uniquely addressable via its disambiguated id.
    expect((await commands.expand(`/user:review#${userNamedPlugin.id} `, new Set()))?.run).toEqual({
      name: 'review',
      origin: { kind: 'plugin', id: userNamedPlugin.id, name: 'user', title: 'User Plugin' },
      sent: 'User plugin text',
    })
  })

  it('rejects ambiguous /user:review when two user-named plugins collide with no user-folder command', async () => {
    const { commands, installLocal } = await createHarness()
    const firstDir = await createPluginDir({
      folder: 'user-a',
      name: 'user',
      displayName: 'User A',
      commands: { review: { description: 'User A', body: 'User A text' } },
    })
    const secondDir = await createPluginDir({
      folder: 'user-b',
      name: 'user',
      displayName: 'User B',
      commands: { review: { description: 'User B', body: 'User B text' } },
    })

    const first = await installLocal(firstDir)
    const second = await installLocal(secondDir)

    await expect(commands.expand('/user:review ', new Set())).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining(`/user:review#${first.id} (User A)`),
    })
    await expect(commands.expand('/user:review ', new Set())).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining(`/user:review#${second.id} (User B)`),
    })
    expect((await commands.expand(`/user:review#${second.id} `, new Set()))?.run.sent).toBe(
      'User B text',
    )
  })

  it('defines matching commands.ambiguous locale entries in en and zh-CN', () => {
    expect(enHost.commands.ambiguous).toContain('{{command}}')
    expect(enHost.commands.ambiguous).toContain('{{options}}')
    expect(zhHost.commands.ambiguous).toContain('{{command}}')
    expect(zhHost.commands.ambiguous).toContain('{{options}}')
  })
})
