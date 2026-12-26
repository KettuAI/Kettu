import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parse as parseToml } from '@decimalturn/toml-patch'
import { afterEach, describe, expect, it } from 'vitest'
import type { ModelProvider } from '@shared/providers'
import type { CatalogModel } from '../codex/model-catalog'
import type { SealedConfigBackups } from '../config-backup'
import { BUNDLED, FakeCodexCli } from '../testing/fake-codex-cli'
import { clearManagedCodexProviderConfig, clearTerminalProviderConfig } from './adapters'
import { CodexTerminalCatalogs } from './codex-terminal-catalog'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const PROVIDER = {
  id: 'example',
  name: 'Example',
  authKind: 'none',
  headers: {},
  endpoints: { responses: 'https://api.example.com/v1' },
  models: [
    { id: 'glm-5.4', contextWindow: 1_000_000, price: null, enabled: true, source: 'custom' },
    { id: 'gpt-5.5', contextWindow: 100_000, price: null, enabled: true, source: 'custom' },
    {
      id: 'gpt-6-sol',
      contextWindow: 1_050_000,
      contextFilled: true,
      price: null,
      enabled: true,
      source: 'synced',
    },
  ],
} as unknown as ModelProvider

async function setup(config = '') {
  const root = await mkdtemp(path.join(tmpdir(), 'kettu-terminal-catalog-'))
  roots.push(root)
  const home = path.join(root, 'home')
  const file = path.join(home, '.codex', 'config.toml')
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, config)
  const codex = new FakeCodexCli()
  const installed = { value: true }
  const catalogs = new CodexTerminalCatalogs({
    userDataPath: path.join(root, 'data'),
    platform: 'darwin',
    programOf: async () =>
      installed.value ? { program: '/opt/codex', env: { HOME: home } } : null,
    run: codex.run,
  })
  const backups = {
    writeFile: async ({ nextText }) => {
      const before = await readFile(file, 'utf8')
      const after = await nextText(before)
      if (after === null || after === before) return { written: false, backupId: null }
      await writeFile(file, after)
      return { written: true, backupId: null }
    },
  } as Pick<SealedConfigBackups, 'writeFile'> as SealedConfigBackups
  const ctx = {
    agentId: 'codex' as const,
    harnessId: 'codex' as const,
    env: {},
    platform: 'darwin' as const,
    home,
  }
  const text = () => readFile(file, 'utf8')
  return {
    file,
    codex,
    installed,
    text,
    config: async () => parseToml(await text()) as Record<string, unknown>,
    catalog: path.join(root, 'data', 'codex-model-catalogs', 'codex.json'),
    models: async (name: string) =>
      (JSON.parse(await readFile(name, 'utf8')) as { models: CatalogModel[] }).models,
    write: (mainModel: string) =>
      catalogs.writeConfig({
        ...ctx,
        provider: PROVIDER,
        binding: { providerId: PROVIDER.id, mainModel },
        protocol: 'responses',
        baseUrl: PROVIDER.endpoints.responses!,
        token: null,
        backups,
      }),
    refresh: () => catalogs.refresh(ctx, backups),
    remove: () => catalogs.remove('codex'),
    clear: () => clearTerminalProviderConfig({ ...ctx, providerId: PROVIDER.id, backups }),
    clearManaged: () => clearManagedCodexProviderConfig({ ...ctx, backups }),
  }
}

describe('the model catalog of Codex in a terminal (#9916)', () => {
  it('is in the folder of Kettu, for a model Codex does not know', async () => {
    const t = await setup('# mine\napproval_policy = "never"\n')
    await t.write('glm-5.4')
    expect(await t.config()).toMatchObject({
      approval_policy: 'never',
      model: 'glm-5.4',
      model_context_window: 1_000_000,
      model_catalog_json: t.catalog,
    })
    expect(await t.text()).toContain('# mine')
    expect(await t.models(t.catalog)).toEqual([
      ...BUNDLED,
      expect.objectContaining({ slug: 'glm-5.4', context_window: 1_000_000 }),
    ])
    expect(await readdir(path.dirname(t.file))).toEqual(['config.toml'])

    await t.write('gpt-5.5')
    expect(await t.config()).not.toHaveProperty('model_catalog_json')
    expect(existsSync(t.catalog)).toBe(false)
  })

  it.each(['clear', 'clearManaged'] as const)('goes with the provider (%s)', async (clear) => {
    const t = await setup('approval_policy = "never"\n')
    await t.write('glm-5.4')
    // Also after the user chose another provider in the file.
    await writeFile(
      t.file,
      (await t.text()).replace(/^model_provider = .*$/m, 'model_provider = "openai"'),
    )
    await t[clear]()
    expect(await t.config()).not.toHaveProperty('model_catalog_json')
    expect(await t.config()).toMatchObject({ approval_policy: 'never' })
  })

  it('leaves a catalog of the user', async () => {
    const t = await setup('model_catalog_json = "/home/me/models.json"\n')
    await t.write('glm-5.4')
    await t.refresh()
    await t.clear()
    expect(await t.config()).toEqual({ model_catalog_json: '/home/me/models.json' })
  })

  it("leaves a model Codex knows at Codex's own window over one from public data (#12504)", async () => {
    const t = await setup('model_context_window = 200000\n')
    await t.write('gpt-6-sol')
    expect(await t.config()).toMatchObject({ model: 'gpt-6-sol', model_context_window: 200_000 })

    // What Kettu wrote for the model before goes with it.
    await t.write('glm-5.4')
    expect(await t.config()).toMatchObject({ model_context_window: 1_000_000 })
    await t.write('gpt-6-sol')
    expect(await t.config()).toMatchObject({ model: 'gpt-6-sol' })
    expect(await t.config()).not.toHaveProperty('model_context_window')
  })

  it('writes what it did before for a Codex that knows no catalogs', async () => {
    const t = await setup()
    t.codex.knows = 'bundled'
    await t.write('glm-5.4')
    expect(await t.config()).toMatchObject({ model: 'glm-5.4', model_context_window: 1_000_000 })
    expect(await t.config()).not.toHaveProperty('model_catalog_json')
  })

  it('follows the installed Codex, and never leaves the file named but missing', async () => {
    const t = await setup()
    await t.write('glm-5.4')
    t.codex.models = [...BUNDLED, { ...BUNDLED[0]!, slug: 'gpt-7' }]
    await rm(t.catalog)
    await t.refresh()
    expect((await t.models(t.catalog)).map((model) => model.slug)).toContain('gpt-7')

    // Not found for a moment: the catalog that is there stays.
    t.installed.value = false
    await t.refresh()
    expect(await t.config()).toMatchObject({ model_catalog_json: t.catalog })
    expect(existsSync(t.catalog)).toBe(true)

    t.installed.value = true
    t.codex.knows = 'none'
    await t.refresh()
    expect(await t.config()).not.toHaveProperty('model_catalog_json')
    expect(await t.config()).toMatchObject({ model: 'glm-5.4' })
    expect(existsSync(t.catalog)).toBe(false)
  })
})
