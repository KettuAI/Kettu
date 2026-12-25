import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { parseVmStat, SystemReader, type LoadSample } from './system'

const APPLE_SILICON_VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                                    12000.',
  'Pages active:                                 120000.',
  'Pages inactive:                               110000.',
  'Pages speculative:                              1000.',
  'Pages wired down:                              40000.',
  'Pages purgeable:                                5000.',
  'File-backed pages:                             80000.',
  'Anonymous pages:                               95000.',
  'Pages stored in compressor:                    50000.',
  'Pages occupied by compressor:                  30000.',
].join('\n')

const INTEL_VM_STAT = [
  'Mach Virtual Memory Statistics: (page size of 4096 bytes)',
  'Pages free:                                    25000.',
  'Pages wired down:                             150000.',
  'Pages purgeable:                               10000.',
  'Anonymous pages:                              310000.',
  'Pages occupied by compressor:                  50000.',
].join('\n')

function samplePair(): [LoadSample, LoadSample] {
  const from: LoadSample = {
    cpu: { at: 1_000, busy: 100, total: 1_000 },
    io: null,
    network: null,
  }
  const to: LoadSample = {
    cpu: { at: 2_000, busy: 200, total: 2_000 },
    io: null,
    network: null,
  }
  return [from, to]
}

describe('parseVmStat', () => {
  it('computes macOS used memory bytes from Apple Silicon 16384-byte pages', () => {
    // (95000 - 5000 + 40000 + 30000) * 16384 = 160000 * 16384 = 2,621,440,000
    expect(parseVmStat(APPLE_SILICON_VM_STAT)).toBe(160_000 * 16_384)
  })

  it('computes macOS used memory bytes from Intel 4096-byte pages', () => {
    // (310000 - 10000 + 150000 + 50000) * 4096 = 500000 * 4096 = 2,048,000,000
    expect(parseVmStat(INTEL_VM_STAT)).toBe(500_000 * 4_096)
  })

  it('returns null when page size or any required page counter is missing', () => {
    expect(parseVmStat('')).toBeNull()
    expect(parseVmStat('Mach Virtual Memory Statistics: (page size of 0 bytes)\n')).toBeNull()
    expect(
      parseVmStat(
        [
          'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
          'Pages wired down: 100.',
          'Pages purgeable: 10.',
          'Anonymous pages: 200.',
        ].join('\n'),
      ),
    ).toBeNull()
  })
})

describe('SystemReader macOS memory', () => {
  it('uses vm_stat for used memory while preserving memory pressure state from readMemory', async () => {
    const reader = new SystemReader({
      platform: 'darwin',
      folders: () => [],
      onBattery: () => null,
      readMemory: async () => ({ state: 'plenty', available: 58, pressure: 1 }),
      readCommand: async (file) => {
        if (file === '/usr/bin/vm_stat') return APPLE_SILICON_VM_STAT
        return ''
      },
      log: () => {},
    })
    const [from, to] = samplePair()
    const load = await reader.read(from, to)
    expect(load.memory.used).toBe(Math.min(os.totalmem(), 160_000 * 16_384))
    expect(load.memory.state).toBe('plenty')
  })

  it('falls back to the memorystatus_level percentage when vm_stat fails or cannot be parsed', async () => {
    const total = os.totalmem()
    const expectedFallback = Math.round(total * (1 - 58 / 100))

    const throwingReader = new SystemReader({
      platform: 'darwin',
      folders: () => [],
      onBattery: () => null,
      readMemory: async () => ({ state: 'tight', available: 58, pressure: 2 }),
      readCommand: async (file) => {
        if (file === '/usr/bin/vm_stat') throw new Error('ENOENT')
        return ''
      },
      log: () => {},
    })
    const [from, to] = samplePair()
    const failedLoad = await throwingReader.read(from, to)
    expect(failedLoad.memory).toEqual({
      used: expectedFallback,
      total,
      state: 'tight',
    })

    const badOutputReader = new SystemReader({
      platform: 'darwin',
      folders: () => [],
      onBattery: () => null,
      readMemory: async () => ({ state: 'critical', available: 58, pressure: 4 }),
      readCommand: async (file) => {
        if (file === '/usr/bin/vm_stat') return 'unexpected output'
        return ''
      },
      log: () => {},
    })
    const unparsedLoad = await badOutputReader.read(from, to)
    expect(unparsedLoad.memory).toEqual({
      used: expectedFallback,
      total,
      state: 'critical',
    })
  })
})
