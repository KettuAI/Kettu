import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pluginCallerId } from '@shared/plugin-caller'
import type { InstalledKettuPlugin, PluginContents, PluginPlan } from '@shared/plugins'
import type { Caller } from '../artifacts/tools'
import type { ChangedItem } from '../plugins/changes'
import { readPackage, readPackageFolder } from '../plugins/package'
import {
  AuthoringRefusal,
  CHECK_PLUGIN,
  CREATE_PLUGIN,
  PluginAuthoring,
  RELOAD_PLUGIN,
  type PluginAuthoringDeps,
} from './plugin-authoring'

let folder: string
let outside: string

beforeEach(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-authoring-')))
  outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-outside-')))
})
afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

const SCRIPT = { entry: 'sh.kettu/main.js' } as unknown as PluginContents['script']

function contents(about: Partial<PluginContents> = {}): PluginContents {
  return {
    name: 'demo',
    title: 'Demo',
    version: '1.0.0',
    script: SCRIPT,
    permissions: ['sessions.summary'],
    servers: [],
    settings: [],
    views: [],
    actions: [],
    warnings: [],
    ...about,
  } as unknown as PluginContents
}

function setup(
  about: {
    direct?: boolean
    full?: boolean
    installed?: PluginContents
    now?: PluginContents
    development?: boolean
    /** Ordinary installs pass without a card, as in Auto. */
    auto?: boolean
    at?: string
    changed?: ChangedItem[]
    fails?: boolean
  } = {},
) {
  const loaded: string[] = []
  const discarded: string[] = []
  const asked: string[] = []
  const plugin = {
    id: 'p1',
    source: { kind: 'local', path: about.at ?? path.join(folder, 'demo') },
    development: about.development ?? true,
    enabled: true,
    values: {},
    secretsSet: [],
    contents: about.installed ?? contents(),
  } as unknown as InstalledKettuPlugin
  const deps: PluginAuthoringDeps = {
    listPlugins: async () => [plugin],
    inspectPlugin: async (source) =>
      ({ token: 'plan', source, contents: about.now ?? contents() }) as unknown as PluginPlan,
    pluginChanges: async () => about.changed ?? [],
    installPlugin: async (token) => {
      if (about.fails) throw new Error('the disk is full')
      loaded.push(token)
      return { ...plugin, contents: about.now ?? contents() }
    },
    discardPlugin: (token) => void discarded.push(token),
    directAccess: () => about.direct ?? true,
    gate: () => (about.full || about.auto ? 'allow' : 'default'),
    fullAccess: () => about.full ?? false,
    startPlugin: async () => 'started',
    pluginLogs: () => [],
    pluginView: async (_id, view) => {
      asked.push(`view ${view}`)
      return { ok: false, error: { code: 'not_found' } }
    },
    pluginAction: async (_id, action) => {
      asked.push(`action ${action}`)
      return { ok: false, error: { code: 'not_found' } }
    },
  }
  return { tools: new PluginAuthoring(deps), loaded, discarded, asked }
}

const caller = (): Caller => ({ sessionId: 's1', project: folder })

describe('create_plugin', () => {
  it('writes a plugin that Kettu reads without a warning', async () => {
    const { tools } = setup()
    await tools.call(caller(), CREATE_PLUGIN, { path: 'my-first', title: 'The "first" one' })
    const root = path.join(folder, 'my-first')
    const files = await readPackageFolder(root, undefined, true)
    expect(files.some((file) => file.path.startsWith('node_modules/'))).toBe(false)
    const read = readPackage(files, '1.0.0').contents
    expect(read).toMatchObject({ name: 'my-first', title: 'The "first" one', warnings: [] })
  })

  it('leaves the files of a plugin that is there alone', async () => {
    const { tools } = setup()
    const root = path.join(folder, 'mine')
    await mkdir(root)
    await writeFile(path.join(root, 'plugin.json'), '{}')
    await tools.call(caller(), CREATE_PLUGIN, { path: 'mine' })
    expect(await readFile(path.join(root, 'plugin.json'), 'utf8')).toBe('{}')
    expect(
      await readFile(path.join(root, 'node_modules/@kettuai/plugin-api/index.d.ts'), 'utf8'),
    ).toContain('interface')
  })

  it('writes nothing outside the session’s folder, through a link or over other files', async () => {
    const { tools } = setup()
    await expect(
      tools.call(caller(), CREATE_PLUGIN, { path: path.join(outside, 'x') }),
    ).rejects.toThrow('inside this session')
    await symlink(outside, path.join(folder, 'link'), 'junction')
    await expect(tools.call(caller(), CREATE_PLUGIN, { path: 'link/x' })).rejects.toThrow(
      'inside this session',
    )
    const root = path.join(folder, 'mine')
    await mkdir(root)
    await writeFile(path.join(root, 'plugin.json'), '{}')
    await symlink(outside, path.join(root, 'node_modules'), 'junction')
    await expect(tools.call(caller(), CREATE_PLUGIN, { path: 'mine' })).rejects.toThrow('is a link')
    await writeFile(path.join(folder, 'notes.txt'), 'mine')
    await expect(tools.call(caller(), CREATE_PLUGIN, { path: '.' })).rejects.toThrow('not empty')
  })

  it('writes nothing in a session that asks before it changes anything', async () => {
    const { tools } = setup({ direct: false })
    await expect(tools.call(caller(), CREATE_PLUGIN, { path: 'new' })).rejects.toThrow(
      'nothing was written',
    )
  })
})

describe('reload_plugin', () => {
  const reload = (about: Parameters<typeof setup>[0]) => {
    const made = setup(about)
    return { ...made, run: made.tools.call(caller(), RELOAD_PLUGIN, { plugin: 'demo' }) }
  }

  it('loads a folder again that asks for nothing more', async () => {
    const { run, loaded } = reload({})
    await run
    expect(loaded).toEqual(['plan'])
  })

  it.each([
    ['one more permission', { now: contents({ permissions: ['sessions.summary', 'tools'] }) }],
    ['a script that was not there', { installed: contents({ script: null }) }],
    [
      'code that holds a high-risk permission',
      {
        installed: contents({ permissions: ['sessions.start'] }),
        now: contents({ permissions: ['sessions.start'] }),
      },
    ],
    [
      'an MCP server',
      {
        now: contents({
          servers: [{ name: 's', type: 'stdio', runs: 'node x' }] as PluginContents['servers'],
        }),
      },
    ],
    ['a skill that is new or changed', { changed: [{ kind: 'skill', name: 'review' }] }],
    ['a workflow that is new or changed', { changed: [{ kind: 'workflow', name: 'quick' }] }],
    ['any change in a session that asks', { direct: false }],
  ] as [string, Parameters<typeof setup>[0]][])('leaves %s to the user', async (_what, about) => {
    const { run, loaded, discarded } = reload(about)
    await expect(run).rejects.toThrow('install_extension')
    expect(loaded).toEqual([])
    expect(discarded).toEqual(['plan'])
    const full = reload({ ...about, full: true })
    await full.run
    expect(full.loaded).toEqual(['plan'])
  })

  it('loads outside the session’s folder only in Full access', async () => {
    for (const about of [{}, { auto: true }]) {
      const { run, loaded } = reload({ at: outside, ...about })
      await expect(run).rejects.toThrow('not inside this session')
      expect(loaded).toEqual([])
    }
    const full = reload({ at: outside, full: true })
    await full.run
    expect(full.loaded).toEqual(['plan'])
  })

  it('goes by where the folder really is, past links and `..`', async () => {
    const real = path.join(outside, 'demo')
    await mkdir(real)
    await mkdir(path.join(folder, 'demo'))
    await symlink(outside, path.join(folder, 'link'), 'junction')
    for (const at of [
      path.join(folder, 'link'),
      path.join(folder, 'link', 'demo'),
      `${folder}/demo/../../${path.basename(outside)}/demo`,
      // The system reads this as a folder beside the link's target, the text as one in the session's.
      `${folder}/link/../demo`,
      `${folder}-beside`,
    ]) {
      const { run, loaded } = reload({ at })
      await expect(run, at).rejects.toThrow('not inside this session')
      expect(loaded).toEqual([])
    }
    // A link from elsewhere into the session's folder ends in it.
    await symlink(folder, path.join(outside, 'back'), 'junction')
    for (const at of [
      folder,
      `${folder}/demo/../demo`,
      path.join(outside, 'back', 'demo'),
      path.join(folder, '..demo'),
    ]) {
      const { run, loaded } = reload({ at })
      await run
      expect(loaded, at).toEqual(['plan'])
    }
  })

  it('goes by the folder the session works in, not its project’s', async () => {
    const worktree = { ...caller(), folder: outside }
    const { tools, loaded } = setup()
    await expect(tools.call(worktree, RELOAD_PLUGIN, { plugin: 'demo' })).rejects.toThrow(
      'not inside this session',
    )
    expect(loaded).toEqual([])
  })

  it('lets go of the plan when loading it fails, and says why', async () => {
    const { run, discarded } = reload({ fails: true })
    await expect(run).rejects.toThrow(AuthoringRefusal)
    await expect(run).rejects.toThrow('the disk is full')
    expect(discarded).toEqual(['plan'])
  })

  it('refuses a plugin that came from the Marketplace', async () => {
    await expect(reload({ development: false }).run).rejects.toThrow('not added from a folder')
  })
})

describe('check_plugin', () => {
  it('tries only a plugin that is loaded from a folder', async () => {
    const input = { plugin: 'demo', view: 'sessions', action: 'open' }
    const own = setup()
    await own.tools.call(caller(), CHECK_PLUGIN, input)
    expect(own.asked).toEqual(['view sessions', 'action open'])
    const other = setup({ development: false })
    await expect(other.tools.call(caller(), CHECK_PLUGIN, input)).rejects.toThrow('from a folder')
    expect(other.asked).toEqual([])
  })

  it.each([{ view: 'sessions' }, { action: 'open' }, { view: 'sessions', action: 'open' }])(
    'tries nothing in a session that asks: %o',
    async (what) => {
      const { tools, asked } = setup({ direct: false })
      await expect(tools.call(caller(), CHECK_PLUGIN, { plugin: 'demo', ...what })).rejects.toThrow(
        'without asking',
      )
      expect(asked).toEqual([])
      const state = await tools.call(caller(), CHECK_PLUGIN, { plugin: 'demo' })
      expect(state.structuredContent).toMatchObject({ state: 'ready' })
    },
  )
})

describe('a call from no session', () => {
  const external = { starterId: 'external', label: 'Client', transport: 'http' } as const
  it.each([
    ['a client outside Kettu', () => ({ ...caller(), external })],
    ['a plugin', () => ({ ...caller(), sessionId: pluginCallerId('p2', 1) })],
  ])('loads and tries nothing for %s, whatever its mode counts as', async (_who, from) => {
    const { tools, loaded, asked } = setup({ direct: true, full: true })
    const call = (name: string, input: object) => tools.call(from(), name, input)
    await expect(call(RELOAD_PLUGIN, { plugin: 'demo' })).rejects.toThrow('only a session')
    for (const what of [{ view: 'sessions' }, { action: 'open' }]) {
      await expect(call(CHECK_PLUGIN, { plugin: 'demo', ...what })).rejects.toThrow(
        'without asking',
      )
    }
    await expect(call(CREATE_PLUGIN, { path: 'new' })).rejects.toThrow('nothing was written')
    expect([...loaded, ...asked]).toEqual([])
    const state = await call(CHECK_PLUGIN, { plugin: 'demo' })
    expect(state.structuredContent).toMatchObject({ state: 'ready' })
  })
})
