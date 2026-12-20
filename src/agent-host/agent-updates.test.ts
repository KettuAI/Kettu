import { describe, expect, it } from 'vitest'
import type { NpmOptions, NpmRun } from './adapter-install'
import { fetchLatest, type LatestOptions } from './agent-updates'
import { TextRing } from './ring'

function npmRun(stdout: string, overrides: Partial<NpmRun> = {}): NpmRun {
  return {
    code: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    output: new TextRing(1024),
    stdout,
    ...overrides,
  }
}

function makeOptions(
  responder: (options: NpmOptions, callIndex: number) => NpmRun | Promise<NpmRun>,
  overrides: Partial<LatestOptions> = {},
): { asked: string[][]; options: LatestOptions } {
  const asked: string[][] = []
  const run = async (options: NpmOptions): Promise<NpmRun> => {
    const callIndex = asked.length
    asked.push([...options.args])
    return responder(options, callIndex)
  }
  const options: LatestOptions = {
    npm: '/usr/bin/npm',
    package: '@openai/codex',
    cli: null,
    env: {},
    platform: 'darwin',
    cwd: '/tmp',
    timeoutMs: 5_000,
    run,
    ...overrides,
  }
  return { asked, options }
}

describe('fetchLatest npm view JSON parsing', () => {
  it('parses npm 11 plain object output with unpacked size', async () => {
    const { asked, options } = makeOptions(() =>
      npmRun(JSON.stringify({ version: '0.179.0', 'dist.unpackedSize': 13706 })),
    )

    await expect(fetchLatest(options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13706,
    })
    expect(asked).toHaveLength(1)
    expect(asked[0]).toEqual([
      'view',
      '@openai/codex',
      'version',
      'dependencies',
      'dist.unpackedSize',
      '--json',
      '--no-update-notifier',
      '--fetch-retries=0',
    ])
  })

  it('unwraps npm 12+ single-element JSON array output with unpacked size', async () => {
    const { options } = makeOptions(() =>
      npmRun(JSON.stringify([{ version: '0.179.0', 'dist.unpackedSize': 13706 }])),
    )

    await expect(fetchLatest(options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13706,
    })
  })

  it('unwraps npm 12+ single-element JSON array with dependencies and dependent CLI view', async () => {
    const { asked, options } = makeOptions(
      (_npmOptions, callIndex) => {
        if (callIndex === 0) {
          return npmRun(
            JSON.stringify([
              {
                version: '1.2.3',
                dependencies: { '@vendor/cli': '^2.0.0' },
                'dist.unpackedSize': 42_000,
              },
            ]),
          )
        }
        return npmRun(JSON.stringify(['2.1.0', '2.3.4']))
      },
      {
        package: '@vendor/adapter',
        cli: { package: '@vendor/cli', field: 'version' },
      },
    )

    await expect(fetchLatest(options)).resolves.toEqual({
      adapterVersion: '1.2.3',
      cliVersion: '2.3.4',
      unpackedSize: 42_000,
    })
    expect(asked).toHaveLength(2)
    expect(asked[1]?.slice(0, 3)).toEqual(['view', '@vendor/cli@^2.0.0', 'version'])
  })

  it('supports bare version strings in both npm 11 and npm 12+ array forms', async () => {
    const npm11 = makeOptions(() => npmRun(JSON.stringify('0.179.0')))
    await expect(fetchLatest(npm11.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
    })

    const npm12 = makeOptions(() => npmRun(JSON.stringify(['0.179.0'])))
    await expect(fetchLatest(npm12.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
    })
  })

  it('handles own-package CLI and dist-tag lookups with npm 12+ arrays', async () => {
    const { asked, options } = makeOptions(
      () => npmRun(JSON.stringify([{ version: '0.180.0-alpha.1', 'dist.unpackedSize': 14_500 }])),
      {
        tag: 'alpha',
        cli: { package: '@openai/codex', field: 'version' },
      },
    )

    await expect(fetchLatest(options)).resolves.toEqual({
      adapterVersion: '0.180.0-alpha.1',
      cliVersion: '0.180.0-alpha.1',
      unpackedSize: 14_500,
    })
    expect(asked[0]?.[1]).toBe('@openai/codex@alpha')
  })

  it('picks the latest valid version from multi-element JSON arrays', async () => {
    const ascending = makeOptions(() =>
      npmRun(
        JSON.stringify([
          { version: '0.178.0', 'dist.unpackedSize': 12_000 },
          { version: '0.179.0', 'dist.unpackedSize': 13_706 },
        ]),
      ),
    )
    await expect(fetchLatest(ascending.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13_706,
    })

    const unsorted = makeOptions(() =>
      npmRun(
        JSON.stringify([
          { version: '0.180.0', 'dist.unpackedSize': 15_000 },
          { version: '0.179.0', 'dist.unpackedSize': 13_706 },
        ]),
      ),
    )
    await expect(fetchLatest(unsorted.options)).resolves.toEqual({
      adapterVersion: '0.180.0',
      cliVersion: null,
      unpackedSize: 15_000,
    })

    const duplicate = makeOptions(() =>
      npmRun(
        JSON.stringify([
          { version: '0.179.0', 'dist.unpackedSize': 12_000 },
          { version: '0.179.0', 'dist.unpackedSize': 13_706 },
        ]),
      ),
    )
    await expect(fetchLatest(duplicate.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13_706,
    })

    const mixedWithInvalid = makeOptions(() =>
      npmRun(
        JSON.stringify([
          null,
          { version: 'not-a-semver' },
          { version: '0.179.0', 'dist.unpackedSize': 13_706 },
        ]),
      ),
    )
    await expect(fetchLatest(mixedWithInvalid.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
      unpackedSize: 13_706,
    })

    const stringArray = makeOptions(() => npmRun(JSON.stringify(['0.178.0', '0.179.0'])))
    await expect(fetchLatest(stringArray.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: null,
    })
  })

  it('handles range queries for both npm 11 objects and npm 12+ single/multi arrays', async () => {
    const singleArray = makeOptions(
      () =>
        npmRun(
          JSON.stringify([
            {
              version: '0.3.314',
              claudeCodeVersion: '2.1.349',
              'dist.unpackedSize': 98_000,
            },
          ]),
        ),
      {
        package: '@anthropic-ai/claude-agent-sdk',
        range: '^0.3.0',
        cli: { package: '@anthropic-ai/claude-agent-sdk', field: 'claudeCodeVersion' },
      },
    )
    await expect(fetchLatest(singleArray.options)).resolves.toEqual({
      adapterVersion: '0.3.314',
      cliVersion: '2.1.349',
      unpackedSize: 98_000,
    })

    const multiArray = makeOptions(
      () =>
        npmRun(
          JSON.stringify([
            { version: '0.3.313', claudeCodeVersion: '2.1.340', 'dist.unpackedSize': 90_000 },
            { version: '0.3.314', claudeCodeVersion: '2.1.349', 'dist.unpackedSize': 98_000 },
          ]),
        ),
      {
        package: '@anthropic-ai/claude-agent-sdk',
        range: '^0.3.0',
        cli: { package: '@anthropic-ai/claude-agent-sdk', field: 'claudeCodeVersion' },
      },
    )
    await expect(fetchLatest(multiArray.options)).resolves.toEqual({
      adapterVersion: '0.3.314',
      cliVersion: '2.1.349',
      unpackedSize: 98_000,
    })

    const bareRangeOwnVersion = makeOptions(() => npmRun(JSON.stringify(['0.179.0'])), {
      range: '^0.179.0',
      cli: { package: '@openai/codex', field: 'version' },
    })
    await expect(fetchLatest(bareRangeOwnVersion.options)).resolves.toEqual({
      adapterVersion: '0.179.0',
      cliVersion: '0.179.0',
    })
  })

  it.each([
    ['empty array', '[]'],
    ['null JSON', 'null'],
    ['empty stdout', ''],
    ['whitespace stdout', '   \n'],
    ['invalid JSON', '{not-json'],
    ['number payload', '123'],
    ['boolean payload', 'true'],
    ['empty object', '{}'],
    ['invalid version string', '"latest"'],
    ['array of null', '[null]'],
    ['array of empty object', '[{}]'],
    ['array of non-objects', '[123, true, "not-a-semver"]'],
    ['array with invalid version field', '[{"version":"latest","dist.unpackedSize":13706}]'],
    ['nested array of string', '[["0.179.0"]]'],
    ['nested array of object', '[[{"version":"0.179.0"}]]'],
  ])('rejects %s payloads in fetchLatest and range mode', async (_label, stdout) => {
    const direct = makeOptions(() => npmRun(stdout))
    await expect(fetchLatest(direct.options)).rejects.toThrow()

    const ranged = makeOptions(() => npmRun(stdout), { range: '^0.179.0' })
    await expect(fetchLatest(ranged.options)).rejects.toThrow()
  })

  it('surfaces npm view JSON error summaries from both object and single-element array shapes', async () => {
    const objError = makeOptions(() =>
      npmRun(JSON.stringify({ error: { code: 'E404', summary: '404 Not Found' } }), { code: 1 }),
    )
    await expect(fetchLatest(objError.options)).rejects.toThrow('404 Not Found')

    const arrError = makeOptions(() =>
      npmRun(JSON.stringify([{ error: { code: 'E404', summary: '404 Not Found (array)' } }]), {
        code: 1,
      }),
    )
    await expect(fetchLatest(arrError.options)).rejects.toThrow('404 Not Found (array)')
  })
})
