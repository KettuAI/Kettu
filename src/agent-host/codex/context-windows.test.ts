import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BUNDLED, FakeCodexCli } from '../testing/fake-codex-cli'
import { CodexContextWindows, type ThreadWindow } from './context-windows'
import { knownModel, type CatalogModel } from './model-catalog'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function setup(codex = new FakeCodexCli()) {
  const root = await mkdtemp(path.join(tmpdir(), 'kettu-windows-'))
  roots.push(root)
  const user = { catalog: null as string | null }
  const windows = new CodexContextWindows(
    {
      command: '/opt/codex',
      env: { HOME: '/home', CODEX_HOME: '/home/.codex' },
      platform: 'darwin',
      run: codex.run,
    },
    async () => user.catalog,
    () => {},
    root,
  )
  return { root, user, windows, codex }
}

const set = (tokens: number) => ({ tokens, guessed: false })
const fileOf = (window: ThreadWindow) => window.config.model_catalog_json!
async function modelsOf(window: ThreadWindow): Promise<CatalogModel[]> {
  return (JSON.parse(await readFile(fileOf(window), 'utf8')) as { models: CatalogModel[] }).models
}

describe('the context windows of Codex threads (#9916)', () => {
  it('gives an unknown and a bundled model side by side the windows they are set to', async () => {
    const { windows } = await setup()
    const [unknown, bundled, other] = await Promise.all([
      windows.prepare('glm-5.4', set(1_000_000)),
      windows.prepare('gpt-5.5', set(500_000)),
      windows.prepare('glm-5.4', set(400_000)),
    ])
    expect(new Set([unknown, bundled, other].map(fileOf)).size).toBe(3)

    const windowOf = async (window: ThreadWindow, slug: string) => {
      const model = (await modelsOf(window)).find((item) => item.slug === slug)
      return [model?.context_window, model?.max_context_window]
    }
    expect(await windowOf(unknown, 'glm-5.4')).toEqual([1_000_000, 1_000_000])
    expect(await windowOf(other, 'glm-5.4')).toEqual([400_000, 400_000])
    expect(await windowOf(bundled, 'gpt-5.5')).toEqual([500_000, 500_000])
    // The models Codex brings with it stay as they are.
    expect(await modelsOf(unknown)).toEqual([...BUNDLED, expect.anything()])
    expect(await modelsOf(bundled)).toEqual([
      BUNDLED[0],
      { ...BUNDLED[1], context_window: 500_000, max_context_window: 500_000 },
    ])
  })

  it('leaves to model_context_window what it does alone', async () => {
    const { windows } = await setup()
    for (const [model, tokens] of [
      ['gpt-5.5', 100_000],
      ['gpt-6-sol', 872_000],
    ] as const) {
      expect((await windows.prepare(model, set(tokens))).config).toEqual({
        model_context_window: tokens,
      })
    }
  })

  it("leaves a model Codex knows at Codex's own window over one from public data (#12504)", async () => {
    const { windows } = await setup()
    const guessed = { tokens: 1_000_000, guessed: true }
    for (const model of ['gpt-6-sol', 'gpt-5.5', 'openai/gpt-6-sol']) {
      expect(await windows.prepare(model, guessed)).toEqual({ config: {}, expected: null })
    }
    const unknown = await windows.prepare('glm-5.4', guessed)
    expect(unknown.config.model_context_window).toBe(1_000_000)
    expect(fileOf(unknown)).toBeTruthy()
  })

  it('names models as Codex does', () => {
    const known = (slug: string) => knownModel(slug, BUNDLED)?.slug
    expect(known('gpt-5.5-2026-01-01')).toBe('gpt-5.5')
    expect(known('openai/gpt-5.5')).toBe('gpt-5.5')
    for (const slug of ['a/b/gpt-5.5', 'x-gpt-5.5', 'GPT-5.5']) expect(known(slug)).toBeUndefined()
  })

  it.each(['none', 'bundled'] as const)(
    'changes nothing for a Codex that knows %s',
    async (knows) => {
      const codex = new FakeCodexCli()
      codex.knows = knows
      const { windows, root } = await setup(codex)
      expect((await windows.prepare('glm-5.4', set(1_000_000))).config).toEqual({
        model_context_window: 1_000_000,
      })
      const [folder] = await readdir(root)
      expect((await readdir(path.join(root, folder!))).filter((n) => n.endsWith('.json'))).toEqual(
        [],
      )
    },
  )

  it('never runs Codex with the home of the user, and keeps a catalog of theirs', async () => {
    const { windows, codex, root, user } = await setup()
    await windows.prepare('glm-5.4', set(1_000_000))
    expect(codex.runs.length).toBeGreaterThan(0)
    for (const run of codex.runs) expect(run.env.CODEX_HOME!.startsWith(root)).toBe(true)

    user.catalog = path.join(root, 'mine.json')
    const mine = { ...BUNDLED[0]!, slug: 'mine' }
    await writeFile(user.catalog, JSON.stringify({ models: [mine] }))
    const window = await windows.prepare('glm-5.4', set(1_000_000))
    expect((await modelsOf(window)).map((model) => model.slug)).toEqual(['mine', 'glm-5.4'])
    expect(JSON.parse(await readFile(user.catalog, 'utf8'))).toEqual({ models: [mine] })
  })

  it('removes a catalog with its last thread, and all of them with Codex', async () => {
    const { windows, root } = await setup()
    const open = async (id: string, tokens: number) => {
      const window = await windows.prepare('glm-5.4', set(tokens))
      windows.opened(id, window)
      return fileOf(window)
    }
    const shared = await open('a', 1_000_000)
    expect(await open('b', 1_000_000)).toBe(shared)
    windows.closed('a')
    expect(existsSync(shared)).toBe(true)
    // One being opened with it counts as well.
    const opening = await windows.prepare('glm-5.4', set(1_000_000))
    windows.closed('b')
    expect(existsSync(shared)).toBe(true)
    windows.opened('c', opening)
    const next = await open('c', 500_000)
    await expect.poll(() => existsSync(shared)).toBe(false)

    expect(existsSync(next)).toBe(true)
    windows.dispose()
    expect(await readdir(root)).toEqual([])
  })

  it('removes what a Kettu that crashed left, and nothing else', async () => {
    const { windows, root } = await setup()
    const names = [
      'kettu-codex-models-99999999-abc',
      `kettu-codex-models-${process.pid}-abc`,
      'other',
    ]
    for (const name of names) await mkdir(path.join(root, name))
    await windows.prepare('glm-5.4', set(1_000_000))
    const left = await readdir(root)
    expect(left).not.toContain(names[0])
    expect(left).toEqual(expect.arrayContaining(names.slice(1)))
  })

  it('tells of another window than the chosen one only', async () => {
    const { windows } = await setup()
    windows.opened('a', await windows.prepare('glm-5.4', set(1_000_000)))
    for (const same of [950_000, 1_000_000, null]) expect(windows.notice('a', same)).toBeNull()
    expect(windows.notice('a', 258_400)).toMatchObject({
      kind: 'notice',
      title: expect.stringMatching(/258K.*1M/) as string,
    })
    windows.opened('a', await windows.prepare('glm-5.4', { tokens: 1_000_000, guessed: true }))
    expect(windows.notice('a', 258_400)).toBeNull()
  })
})
