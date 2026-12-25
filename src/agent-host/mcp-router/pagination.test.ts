import { describe, expect, it } from 'vitest'
import { collectPaginatedItems, MAX_MCP_LIST_ITEMS, MAX_MCP_LIST_PAGES } from './pagination'

interface FakeTool {
  name: string
  version?: number
}

describe('collectPaginatedItems', () => {
  it('collects all pages normally and deduplicates duplicate names while keeping the first', async () => {
    const logs: string[] = []
    const pages = new Map<string | undefined, { items: FakeTool[]; nextCursor?: string }>([
      [
        undefined,
        {
          items: [
            { name: 'alpha', version: 1 },
            { name: 'alpha', version: 2 },
            { name: '__proto__', version: 1 },
          ],
          nextCursor: 'p2',
        },
      ],
      [
        'p2',
        {
          items: [
            { name: 'alpha', version: 3 },
            { name: 'beta', version: 1 },
          ],
        },
      ],
    ])
    const items = await collectPaginatedItems<FakeTool>({
      serverName: 'normal-srv',
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async (cursor) => pages.get(cursor) ?? { items: [] },
    })
    expect(items).toEqual([
      { name: 'alpha', version: 1 },
      { name: '__proto__', version: 1 },
      { name: 'beta', version: 1 },
    ])
    expect(logs).toEqual([])
  })

  it('does not warn on an empty single page or a trailing empty final page without nextCursor', async () => {
    const logs: string[] = []
    const empty = await collectPaginatedItems<FakeTool>({
      serverName: 'empty-ok',
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async () => ({ items: [] }),
    })
    expect(empty).toEqual([])

    const trailing = await collectPaginatedItems<FakeTool>({
      serverName: 'trailing-ok',
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async (cursor) =>
        cursor === undefined ? { items: [{ name: 'one' }], nextCursor: 'end' } : { items: [] },
    })
    expect(trailing).toEqual([{ name: 'one' }])
    expect(logs).toEqual([])
  })

  it('stops on an empty page with nextCursor and logs only the server name (not the cursor)', async () => {
    const logs: string[] = []
    let calls = 0
    const items = await collectPaginatedItems<FakeTool>({
      serverName: 'empty-loop',
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async () => {
        calls++
        return { items: [], nextCursor: `secret-cursor-${calls}` }
      },
    })
    expect(items).toEqual([])
    expect(calls).toBe(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('empty-loop')
    expect(logs[0]).not.toContain('secret-cursor')
  })

  it('stops on a repeated cursor while keeping all already-read items', async () => {
    const logs: string[] = []
    let calls = 0
    const items = await collectPaginatedItems<FakeTool>({
      serverName: 'cursor-cycle',
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async (cursor) => {
        calls++
        if (cursor === undefined) return { items: [{ name: 'a' }], nextCursor: 'c1' }
        if (cursor === 'c1') return { items: [{ name: 'b' }], nextCursor: 'c2' }
        return { items: [{ name: 'c' }], nextCursor: 'c1' }
      },
    })
    expect(items).toEqual([{ name: 'a' }, { name: 'b' }, { name: 'c' }])
    expect(calls).toBe(3)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('cursor-cycle')
    expect(logs[0]).not.toContain('c1')
  })

  it('stops when a page only repeats previously seen items even with a new cursor', async () => {
    const logs: string[] = []
    let calls = 0
    const items = await collectPaginatedItems<FakeTool>({
      serverName: 'repeat-tools',
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async () => {
        calls++
        return { items: [{ name: 'only' }], nextCursor: `c${calls}` }
      },
    })
    expect(items).toEqual([{ name: 'only' }])
    expect(calls).toBe(2)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('repeat-tools')
  })

  it('enforces the page cap and keeps items collected up to the cap', async () => {
    const logs: string[] = []
    let calls = 0
    const items = await collectPaginatedItems<FakeTool>({
      serverName: 'endless-pages',
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async () => {
        calls++
        return { items: [{ name: `t${calls}` }], nextCursor: `c${calls}` }
      },
    })
    expect(calls).toBe(MAX_MCP_LIST_PAGES)
    expect(items).toHaveLength(MAX_MCP_LIST_PAGES)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('endless-pages')
    expect(logs[0]).toContain(String(MAX_MCP_LIST_PAGES))
  })

  it('enforces the item cap without falsely truncating on trailing duplicates', async () => {
    const logs: string[] = []
    const exact = await collectPaginatedItems<FakeTool>({
      serverName: 'exact-cap',
      maxItems: 2,
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async () => ({
        items: [{ name: 'a' }, { name: 'b' }, { name: 'a' }],
      }),
    })
    expect(exact).toEqual([{ name: 'a' }, { name: 'b' }])
    expect(logs).toEqual([])

    const over = await collectPaginatedItems<FakeTool>({
      serverName: 'over-cap',
      maxItems: 2,
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async () => ({
        items: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
        nextCursor: 'p2',
      }),
    })
    expect(over).toEqual([{ name: 'a' }, { name: 'b' }])
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('over-cap')
    expect(MAX_MCP_LIST_ITEMS).toBe(2_000)
  })

  it('uses progressKeys when local filtering removes every item from a non-empty upstream page', async () => {
    const logs: string[] = []
    let calls = 0
    const items = await collectPaginatedItems<FakeTool>({
      serverName: 'filtered-srv',
      log: (_level, msg) => logs.push(msg),
      keyOf: (tool) => tool.name,
      fetchPage: async (cursor) => {
        calls++
        if (cursor === undefined) {
          return { items: [], progressKeys: ['disabled-a'], nextCursor: 'p2' }
        }
        return { items: [{ name: 'enabled-b' }], progressKeys: ['enabled-b'] }
      },
    })
    expect(calls).toBe(2)
    expect(items).toEqual([{ name: 'enabled-b' }])
    expect(logs).toEqual([])
  })
})
