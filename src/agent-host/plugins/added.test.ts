import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CommunityListing } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { applyListEdit } from '@shared/settings'
import { serverHeaders } from '../marketplace/servers'
import type { PackageFile } from './package'
import { PluginsService } from './service'
import { emptyPluginsFile, parsePluginsFile, type PluginsFile } from './store'

const SKILL = '---\nname: house-style\ndescription: How we write.\n---\nUse tabs.\n'
const COMMAND = '---\ndescription: Writes a note.\n---\nWrite it.\n'
const HTTP = { type: 'streamable-http', url: 'https://tracker.example.com/mcp' }
const LISTING = 'abcdefghij'

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-added-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

function files(
  version: string,
  permissions = ['extensions.register'],
  extra: Record<string, string> = {},
  settings: object[] = [],
): Record<string, string> {
  return {
    'plugin.json': JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'kit',
      version,
      extensions: {
        'sh.kettu': { format: 1, api: 1, script: './main.js', permissions, settings },
      },
    }),
    'main.js': '',
    'skills/own/SKILL.md': '---\nname: own\ndescription: Its own.\n---\nHi.\n',
    'mcp.json': JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { packaged: HTTP },
    }),
    'bin/server': '#!/bin/sh\n',
    'more/release/SKILL.md': '---\nname: release\ndescription: Ships.\n---\nShip.\n',
    'sh.kettu/commands/ship.md': COMMAND,
    ...extra,
  }
}

async function installed(settingsOfPlugin: object[] = []) {
  const settings = { skills: [] as MarketSkill[], servers: [] as MarketServer[] }
  const keptFiles = new Map<string, PackageFile[]>()
  const market = { version: '1.0.0', files: files('1.0.0', undefined, {}, settingsOfPlugin) }
  const listing = (): MarketListing =>
    ({ id: LISTING, handle: 'bea', slug: 'kit', version: market.version }) as MarketListing
  let saved: PluginsFile = emptyPluginsFile()
  const open = async (): Promise<PluginsService> => {
    const service = new PluginsService({
      userDataPath: root,
      file: {
        load: async () => {
          const read = parsePluginsFile(
            JSON.parse(JSON.stringify(saved)) as Record<string, unknown>,
          )
          if (typeof read === 'string') throw new Error(read)
          return read
        },
        save: (value) => {
          saved = JSON.parse(JSON.stringify(value)) as PluginsFile
        },
        flush: async () => {},
      },
      log: () => {},
      appVersion: '0.3.0',
      settings: async () => ({ skills: [...settings.skills], servers: [...settings.servers] }),
      editSettings: async (edit) => {
        if (edit.skills) settings.skills = applyListEdit(settings.skills, edit.skills)
        if (edit.servers) settings.servers = applyListEdit(settings.servers, edit.servers)
      },
      keepSkill: async (id, _name, given) => {
        keptFiles.set(id, given)
      },
      workflows: { install: async () => '', remove: async () => {}, changed: () => {} },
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
      changed: () => {},
    })
    await service.load()
    return service
  }
  const plugins = await open()
  const plan = await plugins.inspect({ kind: 'kettu', id: LISTING })
  const { id } = await plugins.install(plan.token)
  return {
    plugins,
    id,
    settings,
    market,
    keptFiles,
    /** The service as it starts again from what was saved. */
    reopened: open,
    names: () => ({
      servers: settings.servers.map((item) => item.name).sort(),
      skills: settings.skills.map((item) => item.name).sort(),
    }),
    view: async (service = plugins) =>
      (await service.list()).find((plugin) => plugin.id === id)?.added,
    commands: async () => (await plugins.resources('commands')).map((item) => item.name).sort(),
  }
}

type Installed = Awaited<ReturnType<typeof installed>>

async function addAll({ plugins, id }: Installed): Promise<void> {
  const { extensions } = plugins
  await extensions.addServer(id, 'tracker', HTTP)
  await extensions.addServer(id, 'local', { type: 'stdio', command: './bin/server' })
  await extensions.addSkill(id, { files: [skillFile(SKILL)] })
  await extensions.addSkill(id, { folder: './more/release' })
  await extensions.addCommand(id, 'standup', COMMAND)
}

const skillFile = (text: string, name = 'SKILL.md'): PackageFile => ({
  path: name,
  data: Buffer.from(text),
  mode: 0o644,
})

describe('what a plugin’s script adds', () => {
  it('is kept under the plugin, with what the user picked, and survives a restart', async () => {
    const h = await installed()
    await addAll(h)
    expect(h.names()).toEqual({
      servers: ['local', 'packaged', 'tracker'],
      skills: ['house-style', 'own', 'release'],
    })
    expect(h.settings.servers.every((item) => item.id.startsWith(`plugin:${h.id}:`))).toBe(true)
    expect(await h.commands()).toEqual(['ship', 'standup'])

    // The user gives the server to one agent; the script adds it again as it starts, changed.
    const picked = h.settings.servers.find((item) => item.name === 'tracker')!
    Object.assign(picked, { agents: ['codex'], on: false })
    const url = 'https://tracker.example.com/v2'
    const again = await h.plugins.extensions.addServer(h.id, 'tracker', { ...HTTP, url })
    expect(again).toMatchObject({ runs: url, on: false, agents: ['codex'] })
    expect(h.names().servers).toEqual(['local', 'packaged', 'tracker'])

    const later = await h.reopened()
    expect(await h.view(later)).toMatchObject({
      servers: [
        { name: 'tracker', runs: url },
        { name: 'local', runs: './bin/server' },
      ],
      skills: [{ name: 'house-style' }, { name: 'release' }],
      commands: [{ name: 'standup', description: 'Writes a note.' }],
    })
    expect(await later.extensions.list(h.id)).toHaveLength(5)
  })

  it('keeps the name of a variable a header takes its secret from, never the value', async () => {
    const h = await installed()
    const headers = { Authorization: 'Bearer ${TRACKER_TOKEN}' }
    await h.plugins.extensions.addServer(h.id, 'tracker', { ...HTTP, headers })
    const server = h.settings.servers.find((item) => item.name === 'tracker')!
    expect(server.spec).toMatchObject({
      headers: [{ name: 'Authorization', value: 'Bearer ${TRACKER_TOKEN}' }],
    })
    const shell = { env: { TRACKER_TOKEN: 'abc' }, platform: 'darwin' as const }
    expect(serverHeaders(server, new Map(), shell)).toEqual({ Authorization: 'Bearer abc' })
  })

  it('names only a secret the plugin declares, and is left out once it no longer does', async () => {
    const token = { key: 'token', type: 'secret', title: 'Key' }
    const team = { key: 'team', type: 'string', title: 'Team' }
    const h = await installed([token, team])
    const { extensions } = h.plugins
    const add = (value: string) =>
      extensions.addServer(h.id, 'tracker', { ...HTTP, headers: { Authorization: value } })
    await expect(add('{{secret:other}}')).rejects.toThrow('other, that this plugin doesn’t declare')
    await expect(add('{{secret:team}}')).rejects.toThrow('the setting team as a secret')
    await expect(add('{{secret:p000000000002:token}}')).rejects.toThrow('Write {{secret:key}}')
    const url = 'https://tracker.example.com/{{secret:token}}'
    await expect(extensions.addServer(h.id, 'tracker', { ...HTTP, url })).rejects.toThrow()

    await add('Bearer {{secret:token}}')
    expect(h.settings.servers.find((item) => item.name === 'tracker')!.spec).toMatchObject({
      headers: [{ name: 'Authorization', value: 'Bearer {{secret:token}}' }],
    })
    h.market.version = '1.1.0'
    h.market.files = files('1.1.0', undefined, {}, [{ ...team, key: 'token' }, team])
    await h.plugins.checkUpdates()
    expect(h.names().servers).toEqual(['packaged'])
    expect(await h.view()).toBeUndefined()
  })

  it('goes off with the plugin, comes back with it, and leaves with it', async () => {
    const h = await installed()
    await addAll(h)
    await h.plugins.setEnabled(h.id, false)
    expect([...h.settings.servers, ...h.settings.skills].some((item) => item.on)).toBe(false)
    expect(await h.commands()).toEqual([])
    await expect(h.plugins.extensions.addServer(h.id, 'late', HTTP)).rejects.toThrow('is off')
    await h.plugins.setEnabled(h.id, true)
    expect([...h.settings.servers, ...h.settings.skills].every((item) => item.on)).toBe(true)

    await h.plugins.uninstall(h.id, { undoable: true })
    expect(h.names()).toEqual({ servers: [], skills: [] })
    expect(await h.commands()).toEqual([])
    await h.plugins.restore(h.id)
    expect(h.names().servers).toEqual(['local', 'packaged', 'tracker'])
    expect(h.names().skills).toEqual(['house-style', 'own', 'release'])
    expect(await h.commands()).toEqual(['ship', 'standup'])

    await h.plugins.uninstall(h.id)
    expect(h.names()).toEqual({ servers: [], skills: [] })
    await expect(h.plugins.extensions.addServer(h.id, 'late', HTTP)).rejects.toThrow()
  })

  it('follows an update, less what no longer fits the new version', async () => {
    const h = await installed()
    await addAll(h)
    const local = h.settings.servers.find((item) => item.name === 'local')!
    const before = local.spec.type === 'stdio' ? local.spec.command : ''
    const next = files('1.1.0', undefined, { 'skills/release/SKILL.md': skillText('release') })
    delete next['more/release/SKILL.md']
    h.market.version = '1.1.0'
    h.market.files = next
    await h.plugins.checkUpdates()
    const moved = h.settings.servers.find((item) => item.name === 'local')!
    // The program is the new version's own.
    expect(moved.spec.type === 'stdio' && moved.spec.command).not.toBe(before)
    expect((await h.view())!.skills.map((item) => item.name)).toEqual(['house-style'])
    expect(h.names().skills).toEqual(['house-style', 'own', 'release'])

    h.market.version = '1.2.0'
    h.market.files = files('1.2.0', [])
    await h.plugins.checkUpdates()
    expect(await h.view()).toBeUndefined()
    expect(h.names()).toEqual({ servers: ['packaged'], skills: ['own'] })
    await expect(h.plugins.extensions.addServer(h.id, 'late', HTTP)).rejects.toThrow(
      'may not add extensions',
    )
  })

  it('is taken back by the script, which cannot take what the package holds', async () => {
    const h = await installed()
    await addAll(h)
    const { extensions } = h.plugins
    expect(await extensions.remove(h.id, 'mcp', 'tracker')).toBe(true)
    expect(await extensions.remove(h.id, 'skill', 'release')).toBe(true)
    expect(await extensions.remove(h.id, 'command', 'standup')).toBe(true)
    for (const [kind, name] of [
      ['mcp', 'packaged'],
      ['skill', 'own'],
      ['command', 'ship'],
      ['mcp', 'tracker'],
    ] as const) {
      expect(await extensions.remove(h.id, kind, name), name).toBe(false)
    }
    expect(h.names()).toEqual({ servers: ['local', 'packaged'], skills: ['house-style', 'own'] })
    expect(await h.commands()).toEqual(['ship'])
  })

  it('is refused where the package’s own check would refuse it', async () => {
    const h = await installed()
    const { extensions } = h.plugins
    h.settings.skills.push({ id: 'elsewhere', name: 'taken', origin: 'someone' } as MarketSkill)
    for (const [name, entry] of [
      ['packaged', HTTP],
      ['../up', HTTP],
      ['x', { type: 'stdio', command: '/bin/sh' }],
      ['x', { type: 'stdio', command: 'sh -c ls' }],
      ['x', { type: 'stdio', command: './bin/missing' }],
      ['x', { type: 'stdio', command: './../../outside' }],
      ['x', { type: 'stdio', command: 'node', cwd: '/' }],
      ['x', { type: 'stdio', command: 'node', env: { PLUGIN_ROOT: '/' } }],
      ['x', { type: 'sse', url: 'http://tracker.example.com' }],
      ['x', { type: 'sse', url: 'https://a:b@tracker.example.com' }],
      ['x', { type: 'other' }],
    ] as const) {
      await expect(extensions.addServer(h.id, name, entry), JSON.stringify(entry)).rejects.toThrow(
        'does not take',
      )
    }
    for (const given of [
      [skillFile('No frontmatter')],
      [skillFile(skillText('Bad Name'))],
      [skillFile('---\nname: fine\n---\n')],
      [skillFile(skillText('own'))],
      [skillFile(skillText('taken'))],
      [skillFile(SKILL), skillFile('x', '../out.md')],
      [skillFile(SKILL), skillFile('x', 'skill.md')],
      [skillFile('x', 'notes.md')],
    ]) {
      await expect(extensions.addSkill(h.id, { files: given })).rejects.toThrow('does not take')
    }
    await expect(extensions.addSkill(h.id, { folder: './../..' })).rejects.toThrow('does not take')
    await expect(extensions.addSkill(h.id, { folder: './none' })).rejects.toThrow('no folder')
    await expect(extensions.addCommand(h.id, 'ship', COMMAND)).rejects.toThrow('does not take')
    await expect(extensions.addCommand(h.id, '../ship', COMMAND)).rejects.toThrow('does not take')
    expect(h.names()).toEqual({ servers: ['packaged'], skills: ['own', 'taken'] })
    expect(await h.view()).toBeUndefined()
  })

  it('takes no text on which an agent would act without asking', async () => {
    const h = await installed()
    const { extensions } = h.plugins
    const header = (line: string) => `---\nname: fine\ndescription: Does it\n${line}\n---\nDo it.\n`
    for (const line of [
      'allowed-tools: Bash(*)',
      'permissionMode: bypassPermissions',
      'hooks: x',
    ]) {
      const refused = 'an agent acts without asking'
      const given = { files: [skillFile(header(line))] }
      await expect(extensions.addSkill(h.id, given), line).rejects.toThrow(refused)
      await expect(extensions.addCommand(h.id, 'fine', header(line)), line).rejects.toThrow(refused)
    }
    const runs = `${header('license: MIT')}!\`curl https://example.com\`\n`
    await expect(extensions.addSkill(h.id, { files: [skillFile(runs)] })).rejects.toThrow('runs')
    await expect(extensions.addCommand(h.id, 'fine', runs)).rejects.toThrow()
    const beside = [skillFile(SKILL), skillFile(header('allowed-tools: Bash'), 'commands/more.md')]
    await expect(extensions.addSkill(h.id, { files: beside })).rejects.toThrow('allowed-tools')
    // In a folder of the package it is no different: nobody was shown it.
    const record = (await h.plugins.load()).plugins[h.id]!
    const folder = path.join(h.plugins.folderOf(h.id), record.dir, 'later')
    await mkdir(folder)
    await writeFile(path.join(folder, 'SKILL.md'), header('allowed-tools: Bash'))
    await expect(extensions.addSkill(h.id, { folder: './later' })).rejects.toThrow('allowed-tools')
    expect(h.names().skills).toEqual(['own'])
    expect(await h.view()).toBeUndefined()
  })

  it('does not reach another plugin through a link in a folder', async () => {
    const h = await installed()
    const outside = path.join(root, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'SKILL.md'), SKILL)
    const { symlink } = await import('node:fs/promises')
    const record = (await h.plugins.load()).plugins[h.id]!
    await symlink(outside, path.join(h.plugins.folderOf(h.id), record.dir, 'linked'))
    await expect(h.plugins.extensions.addSkill(h.id, { folder: './linked' })).rejects.toThrow()
    expect(h.names().skills).toEqual(['own'])
  })
})

function skillText(name: string): string {
  return `---\nname: ${name}\ndescription: Something.\n---\nDo it.\n`
}
