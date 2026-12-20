// Auto-compact config writers: changing one threshold leaves unrelated YAML values intact,
// including integers past Number.MAX_SAFE_INTEGER.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentRequestError } from '../connection'
import { CodexConnection } from '../codex/connection'
import { FakeAppServer } from '../testing/fake-app-server'
import { sameConfigValue, setConfigValue } from './config-files'
import { readAutoCompact, writeAutoCompact, type CompactPlace } from './settings'
import { heldValue } from './targets'

let dir: string

function place(harness: CompactPlace['harness'], file: string): CompactPlace {
  return { harness, file, version: null, config: undefined }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-auto-compact-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('auto-compact YAML config preservation', () => {
  it('preserves unrelated 64-bit integers when updating hermes compression.threshold (#7474)', async () => {
    const file = path.join(dir, 'config.yaml')
    const initial = [
      'compression:',
      '  threshold: 0.75',
      'custom:',
      '  channel_id: 1234567890123456789',
      '',
    ].join('\n')
    await writeFile(file, initial, 'utf8')

    // Unchanged write leaves the file byte-for-byte identical.
    await writeAutoCompact(place('hermes', file), { model: null, value: 75 })
    expect(await readFile(file, 'utf8')).toBe(initial)

    // Updating the threshold changes only the target key and preserves exact integer digits.
    await writeAutoCompact(place('hermes', file), { model: null, value: 80 })
    const readback = await readAutoCompact(place('hermes', file))
    expect(readback.all).toBe(80)

    const updated = await readFile(file, 'utf8')
    expect(updated).toBe(
      ['compression:', '  threshold: 0.8', 'custom:', '  channel_id: 1234567890123456789', ''].join(
        '\n',
      ),
    )
    expect(updated).not.toContain('1234567890123456800')
  })

  it('preserves negative, huge, nested, map-key, and hex/octal large integers plus comments', async () => {
    const file = path.join(dir, 'config.yaml')
    const initial = [
      '# Hermes settings',
      'compression:',
      '  threshold: 0.75 # auto compact',
      'custom:',
      '  channel_id: 1234567890123456789 # keep exact',
      '  min_i64: -9223372036854775808',
      '  max_u64: 18446744073709551615',
      '  huge: 1234567890123456789012345678901234567890',
      '  hex_id: 0x1234567890abcdef12',
      '  oct_id: 0o12345670123456701234567',
      '  nested:',
      '    ids:',
      '      - 9007199254740993',
      '      - -9007199254740993',
      '    channels:',
      '      1234567890123456789: general',
      '      1234567890123456790: alerts',
      '',
    ].join('\n')
    await writeFile(file, initial, 'utf8')

    await writeAutoCompact(place('hermes', file), { model: null, value: 85 })
    const updated = await readFile(file, 'utf8')
    expect(updated).toContain('# Hermes settings')
    expect(updated).toContain('threshold: 0.85 # auto compact')
    expect(updated).toContain('channel_id: 1234567890123456789 # keep exact')
    expect(updated).toContain('min_i64: -9223372036854775808')
    expect(updated).toContain('max_u64: 18446744073709551615')
    expect(updated).toContain('huge: 1234567890123456789012345678901234567890')
    expect(updated).toContain('hex_id: 0x1234567890abcdef12')
    expect(updated).toContain('oct_id: 0o12345670123456701234567')
    expect(updated).toContain('- 9007199254740993')
    expect(updated).toContain('- -9007199254740993')
    expect(updated).toContain('1234567890123456789: general')
    expect(updated).toContain('1234567890123456790: alerts')

    // Clearing removes the emptied compression map while preserving all large integers.
    await writeAutoCompact(place('hermes', file), { model: null, value: null })
    const cleared = await readFile(file, 'utf8')
    expect(cleared).not.toContain('compression:')
    expect(cleared).toContain('channel_id: 1234567890123456789 # keep exact')
    expect(cleared).toContain('min_i64: -9223372036854775808')
    expect(cleared).toContain('huge: 1234567890123456789012345678901234567890')
    expect((await readAutoCompact(place('hermes', file))).all).toBeNull()
  })

  it('handles integer target values and 100% fraction without redundant rewrites', async () => {
    const hermesFile = path.join(dir, 'hermes.yaml')
    const hermesInitial = [
      'compression:',
      '  threshold: 1',
      'custom:',
      '  channel_id: 1234567890123456789',
      '  spacing:   kept-on-noop',
      '',
    ].join('\n')
    await writeFile(hermesFile, hermesInitial, 'utf8')

    expect((await readAutoCompact(place('hermes', hermesFile))).all).toBe(100)
    expect(await setConfigValue(hermesFile, 'yaml', ['compression', 'threshold'], 1)).toBe(false)
    expect(await readFile(hermesFile, 'utf8')).toBe(hermesInitial)

    const ompFile = path.join(dir, 'omp.yaml')
    const ompInitial = [
      'compaction:',
      '  thresholdTokens: 100000',
      'custom:',
      '  channel_id: 1234567890123456789',
      '  spacing:   kept-on-noop',
      '',
    ].join('\n')
    await writeFile(ompFile, ompInitial, 'utf8')

    expect((await readAutoCompact(place('omp', ompFile))).all).toBe(100000)
    expect(await setConfigValue(ompFile, 'yaml', ['compaction', 'thresholdTokens'], 100000)).toBe(
      false,
    )
    expect(await readFile(ompFile, 'utf8')).toBe(ompInitial)

    await writeAutoCompact(place('omp', ompFile), { model: null, value: 200000 })
    const ompUpdated = await readFile(ompFile, 'utf8')
    expect((await readAutoCompact(place('omp', ompFile))).all).toBe(200000)
    expect(ompUpdated).toContain('thresholdTokens: 200000')
    expect(ompUpdated).toContain('channel_id: 1234567890123456789')
  })

  it('preserves unrelated large integers when updating deepseek cordis.patch.yml', async () => {
    const file = path.join(dir, 'cordis.patch.yml')
    const initial = [
      '- id: discord-bridge',
      '  config:',
      '    channel_id: 1234567890123456789',
      '- id: compaction-basic',
      '  config:',
      '    keep_id: -9223372036854775808',
      '    thresholdRatio: 0.75',
      '',
    ].join('\n')
    await writeFile(file, initial, 'utf8')

    // Unchanged write leaves file untouched.
    await writeAutoCompact(place('deepseek', file), { model: null, value: 75 })
    expect(await readFile(file, 'utf8')).toBe(initial)

    // Updating preserves large integers in both rows.
    await writeAutoCompact(place('deepseek', file), { model: null, value: 80 })
    expect((await readAutoCompact(place('deepseek', file))).all).toBe(80)
    const updated = await readFile(file, 'utf8')
    expect(updated).toContain('channel_id: 1234567890123456789')
    expect(updated).toContain('keep_id: -9223372036854775808')
    expect(updated).toContain('thresholdRatio: 0.8')

    // 100% writes integer 1, reads back 100, and no-ops when unchanged.
    await writeAutoCompact(place('deepseek', file), { model: null, value: 100 })
    expect((await readAutoCompact(place('deepseek', file))).all).toBe(100)
    const atHundred = await readFile(file, 'utf8')
    expect(atHundred).toContain('channel_id: 1234567890123456789')
    expect(atHundred).toContain('thresholdRatio: 1')

    await writeAutoCompact(place('deepseek', file), { model: null, value: 100 })
    expect(await readFile(file, 'utf8')).toBe(atHundred)

    // Clearing removes thresholdRatio while keeping sibling keys and large integers.
    await writeAutoCompact(place('deepseek', file), { model: null, value: null })
    const cleared = await readFile(file, 'utf8')
    expect((await readAutoCompact(place('deepseek', file))).all).toBeNull()
    expect(cleared).not.toContain('thresholdRatio')
    expect(cleared).toContain('channel_id: 1234567890123456789')
    expect(cleared).toContain('keep_id: -9223372036854775808')
  })

  it('preserves unrelated large integers when creating missing target sections and guards bigint boundaries', async () => {
    const hermesFile = path.join(dir, 'missing-section.yaml')
    await writeFile(hermesFile, 'custom:\n  channel_id: 1234567890123456789\n', 'utf8')

    await writeAutoCompact(place('hermes', hermesFile), { model: null, value: 80 })
    const hermesWritten = await readFile(hermesFile, 'utf8')
    expect(hermesWritten).toContain('channel_id: 1234567890123456789')
    expect((await readAutoCompact(place('hermes', hermesFile))).all).toBe(80)

    const dshFile = path.join(dir, 'missing-row.yml')
    await writeFile(
      dshFile,
      '- id: discord-bridge\n  config:\n    channel_id: 1234567890123456789\n',
      'utf8',
    )

    await writeAutoCompact(place('deepseek', dshFile), { model: null, value: 80 })
    const dshWritten = await readFile(dshFile, 'utf8')
    expect(dshWritten).toContain('channel_id: 1234567890123456789')
    expect((await readAutoCompact(place('deepseek', dshFile))).all).toBe(80)

    // Bigint equality never conflates distinct large integers past Number.MAX_SAFE_INTEGER.
    expect(sameConfigValue(100000n, 100000)).toBe(true)
    expect(sameConfigValue(100000, 100000n)).toBe(true)
    expect(sameConfigValue(9007199254740993n, 9007199254740992)).toBe(false)
    expect(sameConfigValue(1n, 0.8)).toBe(false)
    expect(heldValue(1n, 'fraction')).toEqual({ value: 100 })
    expect(heldValue(10n ** 400n, undefined)).toBeNull()
  })

  it('reconnects Codex readAutoCompact and writeAutoCompact when the first connection closes or hits a broken writer (#7734)', async () => {
    const firstServer = new FakeAppServer()
    const rawWriter = firstServer.transport.stream.writable.getWriter()
    let breakFirst = false
    const flakyConnection = new CodexConnection(
      {
        kind: 'messages',
        stream: {
          readable: firstServer.transport.stream.readable,
          writable: {
            getWriter() {
              return {
                write(chunk: unknown) {
                  if (breakFirst) {
                    throw new TypeError("Cannot read properties of undefined (reading 'promise')")
                  }
                  return rawWriter.write(chunk)
                },
                close() {
                  return rawWriter.close()
                },
              } as unknown as WritableStreamDefaultWriter<unknown>
            },
          } as unknown as WritableStream<unknown>,
        },
        close: () => firstServer.transport.close(),
      },
      { log: () => {}, traffic: () => {}, ignored: () => {}, account: () => {} },
    )
    await flakyConnection.initialize('1.2.3')
    breakFirst = true

    const secondServer = new FakeAppServer()
    let storedLimit: number | null = 150000
    secondServer.on('config/read', () => ({
      config: storedLimit === null ? {} : { model_auto_compact_token_limit: storedLimit },
    }))
    secondServer.on('config/value/write', (params) => {
      storedLimit = (params as { value: number | null }).value
      return {}
    })
    const freshConnection = new CodexConnection(secondServer.transport, {
      log: () => {},
      traffic: () => {},
      ignored: () => {},
      account: () => {},
    })
    await freshConnection.initialize('1.2.3')

    let acquires = 0
    const codexPlace: CompactPlace = {
      harness: 'codex',
      file: '',
      version: '0.175.0',
      config: undefined,
      codex: async () => {
        acquires++
        const conn = acquires === 1 ? flakyConnection : freshConnection
        return conn.request.bind(conn)
      },
    }

    const read = await readAutoCompact(codexPlace)
    expect(acquires).toBe(2)
    expect(flakyConnection.isClosed).toBe(true)
    expect(read.all).toBe(150000)

    // writeAutoCompact also retries once if its acquired Codex connection is already closed.
    let writeAcquires = 0
    const writePlace: CompactPlace = {
      ...codexPlace,
      codex: async () => {
        writeAcquires++
        const conn = writeAcquires === 1 ? flakyConnection : freshConnection
        return conn.request.bind(conn)
      },
    }
    await writeAutoCompact(writePlace, { model: null, value: 180000 })
    expect(writeAcquires).toBe(2)
    expect(storedLimit).toBe(180000)

    // Non-closed agent errors are surfaced immediately without retrying.
    let errAcquires = 0
    await expect(
      readAutoCompact({
        ...codexPlace,
        codex: async () => {
          errAcquires++
          return async () => {
            throw new AgentRequestError('agent_error', 'config unavailable')
          }
        },
      }),
    ).rejects.toThrow('config unavailable')
    expect(errAcquires).toBe(1)

    freshConnection.close()
  })

  it('omits synthetic Magpie gateway aliases from Claude Code auto-compact rows (#7242)', async () => {
    const file = path.join(dir, 'settings.json')
    await writeFile(
      file,
      JSON.stringify({
        autoCompactWindow: 200_000,
        modelSettings: {
          'claude-sonnet-5-5': { autoCompactWindow: 400_000 },
          'group/ds-auto': { autoCompactWindow: 160_000 },
          'mythos-magpie-4311473857': { autoCompactWindow: 160_000 },
          'anthropic/magpie-6893172139': { autoCompactWindow: 160_000 },
          'claude-magpie-1234567890': { autoCompactWindow: 160_000 },
          'magpie-1234567890.anthropic.claude-opus-5-5': { autoCompactWindow: 160_000 },
        },
      }),
      'utf8',
    )

    const result = await readAutoCompact({
      harness: 'claude-code',
      file,
      version: '2.1.330',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'sonnet',
          choices: [
            { value: 'sonnet', name: 'Sonnet 5.5', modelId: 'claude-sonnet-5-5' },
            {
              value: 'mythos-magpie-4311473857',
              name: 'Proxy Alias',
              modelId: 'mythos-magpie-4311473857',
            },
          ],
        },
      ],
    })

    expect(result.all).toBe(200_000)
    expect(result.models).toEqual([
      { model: 'claude-sonnet-5-5', name: 'Sonnet 5.5', value: 400_000, other: null },
      { model: 'group/ds-auto', name: null, value: 160_000, other: null },
    ])
  })
})
