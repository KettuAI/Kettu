import { afterEach, describe, expect, it } from 'vitest'
import type { IdleReleaseMode, IdleReleaseState } from '@shared/idle-release'
import { IdleRelease, type MemoryReading } from './idle-release'

const PLENTY: MemoryReading = { state: 'plenty', available: 60, pressure: 1 }
const TIGHT: MemoryReading = { state: 'tight', available: 15, pressure: 2 }

let idle: IdleRelease | null = null

afterEach(() => {
  idle?.stop()
  idle = null
})

function setup(release: IdleReleaseMode) {
  const h = {
    release,
    read: async (): Promise<MemoryReading> => PLENTY,
    said: [] as IdleReleaseState[],
  }
  const made = new IdleRelease({
    platform: 'darwin',
    settings: () => ({ release: h.release, outOfView: 5, inView: 30, limit: 1 }),
    log: () => {},
    changed: () => h.said.push(made.state()),
    read: () => h.read(),
    totalBytes: () => 16 * 1024 ** 3,
  })
  idle = made
  made.start()
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const change = async (next: IdleReleaseMode) => {
    h.said = []
    h.release = next
    made.notify()
    await settle()
    return h.said.map((state) => state.memory)
  }
  return { h, change }
}

describe('a switch to Auto while no agent runs (#9755)', () => {
  it.each(['never', 'custom'] as const)(
    'reads the memory before it answers, from %s',
    async (from) => {
      const { h, change } = setup(from)
      expect(await change('auto')).toEqual(['plenty'])

      // What an earlier Auto read is not said again.
      expect(await change(from)).toEqual(['plenty'])
      h.read = async () => TIGHT
      expect(await change('auto')).toEqual(['tight'])
    },
  )

  it('says unknown when the memory cannot be read', async () => {
    const { h, change } = setup('never')
    h.read = async () => {
      throw new Error('no sysctl')
    }
    expect(await change('auto')).toEqual(['unknown'])
  })

  it('says nothing once the host stopped', async () => {
    const { h, change } = setup('never')
    h.read = async () => {
      idle!.stop()
      return PLENTY
    }
    expect(await change('auto')).toEqual([])
  })
})
