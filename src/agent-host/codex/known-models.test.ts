import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/agents'
import { ProviderLibrary } from '../providers/library'
import { FakeCodexCli } from '../testing/fake-codex-cli'

const model = (id: string, contextWindow: number, contextFilled?: true) => ({
  id,
  contextWindow,
  ...(contextFilled ? { contextFilled } : {}),
  price: null,
  enabled: true,
  source: 'synced' as const,
})

describe('CodexKnownModels', () => {
  let dir = ''
  let now = 0
  let disabled = false
  let told = 0
  let codex = new FakeCodexCli()

  const open = async () => {
    const library = new ProviderLibrary({
      userDataPath: dir,
      saveSecretKey: async () => {},
      fetch: async () => Response.json({ data: [] }),
      now: () => now,
      codex: {
        platform: 'darwin',
        agents: () => ({
          ids: () => ['claude-code', 'codex'] as AgentId[],
          isDisabled: (id) => id === 'codex' && disabled,
          harnessProgram: async () => ({ program: '/opt/codex', env: { HOME: dir } }),
        }),
        run: codex.run,
      },
    })
    library.onModelsChecked(() => told++)
    await library.load()
    return library
  }
  const kept = (library: ProviderLibrary) =>
    library
      .list()
      .flatMap((provider) => provider.models)
      .filter((one) => one.codexKeepsWindow)
      .map((one) => one.id)

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-codex-known-test-'))
    now = 1_000_000
    disabled = false
    told = 0
    codex = new FakeCodexCli()
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('marks a length from public data that Codex does not go by, and never stores the mark', async () => {
    const library = await open()
    const { id } = await library.create({
      name: 'Relay',
      endpoints: { responses: 'https://relay.example/v1' },
      models: [
        model('gpt-6-sol', 1_050_000, true),
        model('openai/gpt-5.5', 1_050_000, true),
        model('gpt-5.5', 400_000),
        model('claude-sonnet-4-5', 200_000, true),
      ],
    })
    await library.codexModels.refresh()
    expect(kept(library)).toEqual(['gpt-6-sol', 'openai/gpt-5.5'])
    expect(told).toBe(1)

    await library.update(id, { models: library.get(id)!.models })
    await library.flush()
    expect(await readFile(path.join(dir, 'state', 'providers.json'), 'utf8')).not.toContain(
      'codexKeepsWindow',
    )
    expect(kept(library)).toEqual(['gpt-6-sol', 'openai/gpt-5.5'])
  })

  it('asks Codex only for such a length, and forgets its models once it is off', async () => {
    const library = await open()
    const { id } = await library.create({
      name: 'Relay',
      endpoints: { responses: 'https://relay.example/v1' },
      models: [model('gpt-6-sol', 400_000)],
    })
    await library.codexModels.refresh()
    expect(codex.runs).toHaveLength(0)

    await library.update(id, { models: [model('gpt-6-sol', 1_050_000, true)] })
    await library.codexModels.refresh()
    await library.codexModels.refresh()
    expect(codex.runs).toHaveLength(1)
    expect(kept(library)).toEqual(['gpt-6-sol'])

    codex.models = []
    now += 60_000
    await library.codexModels.refresh()
    expect(kept(library)).toEqual([])

    codex.models = new FakeCodexCli().models
    now += 60_000
    await library.codexModels.refresh()
    expect(kept(library)).toEqual(['gpt-6-sol'])
    disabled = true
    await library.codexModels.refresh()
    expect(kept(library)).toEqual([])
  })
})
