import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent } from './agent-host'
import { PlacedEntries, type PlacedEntry, type PlacedRequest } from './plugin-placed'
import { pluginSlotKey } from './plugin-slot-key'

const A = 'p000000000001'
const B = 'p000000000002'
const key = (pluginId: string) => pluginSlotKey(pluginId, 'tile')
const entry = (pluginId: string) => ({ pluginId, entryId: 'tile', plugin: pluginId, title: 'Tile' })
const line = (text: string) => ({ ok: true as const, items: [{ text }] })

function setup(items: (pluginId: string, fresh?: boolean) => unknown) {
  const asked: string[] = []
  let shown: PlacedEntry[] = []
  const request = (async (method: string, params: { pluginId?: string; fresh?: boolean }) => {
    if (method === 'plugins.placed') return { entries: [entry(A), entry(B)] }
    asked.push(params.pluginId!)
    return items(params.pluginId!, params.fresh)
  }) as unknown as PlacedRequest
  const placed = new PlacedEntries({
    slot: 'tray.widget',
    request,
    changed: (entries) => (shown = entries),
    warn: () => {},
  })
  return { placed, asked, shows: (id: string) => shown.find((e) => e.pluginId === id)?.shows }
}

const settle = () => vi.advanceTimersByTimeAsync(0)

describe('following placed entries', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('asks only the entries the user put there', async () => {
    const { placed, asked, shows } = setup((id) => line(id))
    await placed.follow([key(A)])
    await settle()
    expect(asked).toEqual([A])
    expect(shows(A)).toEqual(line(A))
    expect(shows(B)).toBeNull()
  })

  it('shows one while another never answers', async () => {
    const { placed, shows } = setup((id) => (id === A ? new Promise(() => {}) : line(id)))
    await placed.follow([key(A), key(B)])
    await settle()
    expect(shows(A)).toBeNull()
    expect(shows(B)).toEqual(line(B))
  })

  it('asks again as often as the entry says, and no more once it stops', async () => {
    const { placed, asked } = setup(() => ({ ...line('x'), refreshSeconds: 15 }))
    await placed.follow([key(A)])
    await vi.advanceTimersByTimeAsync(31_000)
    expect(asked).toHaveLength(3)
    placed.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asked).toHaveLength(3)
  })

  it('takes what a script says, for a pinned entry and everywhere only', async () => {
    const { placed, shows } = setup(() => line('old'))
    await placed.follow([key(A)])
    await settle()
    const said = (pluginId: string, sessionId: string | null) =>
      placed.event({
        type: 'plugins.items',
        pluginId,
        entryId: 'tile',
        sessionId,
        shows: { items: [{ text: 'new' }] },
      } as HostEvent)
    said(A, 'a-session')
    said(B, null)
    expect(shows(A)).toEqual(line('old'))
    expect(shows(B)).toBeNull()
    said(A, null)
    expect(shows(A)).toEqual(line('new'))
  })
})
