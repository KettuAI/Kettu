import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PROVIDER_EXTENSION_FILE,
  PROVIDER_EXTENSION_SOURCE,
  PROVIDER_EXTENSION_VARIABLE,
} from './provider-extension'

type Model = Record<string, unknown>
type Extension = (pi: unknown) => void | Promise<void>

const roots: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const EFFORT = `export const THINKING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']`
// Knows one model, as OMP's catalog does, and gives any other the usual levels.
const BUILD = `export function buildModel(model) {
  if (!model.api || !model.provider || !model.baseUrl) throw new Error('incomplete')
  return model.id === 'known'
    ? { ...model, thinking: { mode: 'known-mode', efforts: ['low', 'high'], defaultLevel: 'high' } }
    : { ...model, thinking: { mode: 'usual', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] } }
}`

/** What the extension registers in an OMP of `version` whose catalog has these modules. */
async function registered(
  version: string | undefined,
  models: Model[],
  catalog: { effort: string; build: string } | null = { effort: EFFORT, build: BUILD },
): Promise<Model[]> {
  const root = await mkdtemp(path.join(tmpdir(), 'kettu-extension-'))
  roots.push(root)
  if (catalog) {
    const folder = path.join(root, 'node_modules/@oh-my-pi/pi-catalog')
    await mkdir(folder, { recursive: true })
    await writeFile(
      path.join(folder, 'package.json'),
      JSON.stringify({
        type: 'module',
        exports: { './effort': './effort.js', './build': './build.js' },
      }),
    )
    await writeFile(path.join(folder, 'effort.js'), catalog.effort)
    await writeFile(path.join(folder, 'build.js'), catalog.build)
  }
  // Vitest leaves a file under node_modules to Node.js, which resolves its imports from there.
  const file = path.join(root, 'node_modules/kettu', PROVIDER_EXTENSION_FILE)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, PROVIDER_EXTENSION_SOURCE)
  const { default: extension } = (await import(/* @vite-ignore */ pathToFileURL(file).href)) as {
    default: Extension
  }
  const payload = {
    providerKey: 'kettu_relay',
    name: 'Relay',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'KETTU_PROVIDER_KEY',
    api: 'openai-completions',
    models,
  }
  vi.stubEnv(PROVIDER_EXTENSION_VARIABLE, JSON.stringify([payload]))
  const registerProvider = vi.fn<(key: string, config: { models: Model[] }) => void>()
  await extension({
    registerProvider,
    pi: version === undefined ? undefined : { VERSION: version },
  })
  expect(process.env[PROVIDER_EXTENSION_VARIABLE]).toBeUndefined()
  expect(registerProvider).toHaveBeenCalledOnce()
  return registerProvider.mock.calls[0]![1].models
}

const model = (id: string, fields: Model = {}): Model => ({ id, reasoning: true, ...fields })
const listed = { thinking: { efforts: ['low', 'max'] } }

describe('the thinking levels the provider extension gives OMP', () => {
  it('adds max to a model OMP does not know, and leaves one it knows to OMP', async () => {
    expect(await registered('19.8.11', [model('house'), model('known')])).toEqual([
      model('house', {
        thinking: { mode: 'usual', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
      }),
      model('known'),
    ])
  })

  it('takes the levels the user listed, in the mode OMP has for the model', async () => {
    expect(await registered('19.8.11', [model('house', listed), model('known', listed)])).toEqual([
      model('house', { thinking: { mode: 'usual', efforts: ['low', 'max'] } }),
      model('known', { thinking: { mode: 'known-mode', efforts: ['low', 'max'] } }),
    ])
  })

  it('gives a model that does not reason none', async () => {
    const plain = { id: 'house', reasoning: false }
    expect(await registered('19.8.11', [plain])).toEqual([plain])
  })

  it.each(['18.4.1', undefined])('never loads the catalog of OMP %s', async (version) => {
    const hangs = 'await new Promise(() => {})'
    expect(
      await registered(version, [model('house', listed)], { effort: hangs, build: hangs }),
    ).toEqual([model('house')])
  })

  it('writes out no import of an OMP module, which an older OMP would hang on', () => {
    expect(PROVIDER_EXTENSION_SOURCE).not.toContain('@oh-my-pi/')
  })

  it.each([
    ['is not there', null],
    ['has no max', { effort: `export const THINKING_EFFORTS = ['high']`, build: BUILD }],
    ['cannot build the model', { effort: EFFORT, build: `export const buildModel = () => null` }],
  ])('registers the models as before when the catalog %s', async (_case, catalog) => {
    expect(await registered('19.8.11', [model('house', listed)], catalog)).toEqual([model('house')])
  })

  it('re-registers providers when OMP invokes the extension again after env deletion (#13482)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kettu-extension-rebind-'))
    roots.push(root)
    const file = path.join(root, 'node_modules/kettu', PROVIDER_EXTENSION_FILE)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, PROVIDER_EXTENSION_SOURCE)
    const url = pathToFileURL(file).href
    const { default: extension } = (await import(/* @vite-ignore */ url)) as { default: Extension }
    const payload = {
      providerKey: 'kettu_magpie-1234',
      name: 'Magpie',
      baseUrl: 'https://magpie.example.com/v1',
      apiKey: 'KETTU_PROVIDER_KEY',
      api: 'openai-completions',
      models: [model('auto/deepseek-flash')],
    }
    vi.stubEnv(PROVIDER_EXTENSION_VARIABLE, JSON.stringify([payload]))

    const first = vi.fn<(key: string, config: { apiKey: string; models: Model[] }) => void>()
    await extension({ registerProvider: first, pi: { VERSION: '19.8.15' } })
    expect(process.env[PROVIDER_EXTENSION_VARIABLE]).toBeUndefined()
    expect(first).toHaveBeenCalledOnce()
    expect(first.mock.calls[0]![0]).toBe('kettu_magpie-1234')
    expect(first.mock.calls[0]![1].apiKey).toBe('KETTU_PROVIDER_KEY')

    // Second invocation (subagent/fork/reload) and cache-busted re-import still register the key.
    const second = vi.fn<(key: string, config: { apiKey: string; models: Model[] }) => void>()
    await extension({ registerProvider: second, pi: { VERSION: '19.8.15' } })
    expect(second).toHaveBeenCalledOnce()
    expect(second.mock.calls[0]![0]).toBe('kettu_magpie-1234')
    expect(second.mock.calls[0]![1].apiKey).toBe('KETTU_PROVIDER_KEY')

    const { default: reloaded } = (await import(/* @vite-ignore */ `${url}?reload=1`)) as {
      default: Extension
    }
    const third = vi.fn<(key: string, config: { apiKey: string; models: Model[] }) => void>()
    await reloaded({ registerProvider: third, pi: { VERSION: '19.8.15' } })
    expect(third).toHaveBeenCalledOnce()
    expect(third.mock.calls[0]![0]).toBe('kettu_magpie-1234')
    expect(third.mock.calls[0]![1].apiKey).toBe('KETTU_PROVIDER_KEY')
  })
})
