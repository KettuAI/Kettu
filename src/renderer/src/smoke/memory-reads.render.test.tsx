import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryEntry, MemoryScope } from '@shared/memory'
import { useAllProjectMemories, useMemoryQuery } from '@renderer/features/settings/memory-data'
import { useMemorySection } from '@renderer/features/settings/memory-section'
import type { HostRequest } from '@renderer/lib/host'
import { HostScopeContext, useHostScope } from '@renderer/stores/host-scope'
import { memoryChanged } from '@renderer/stores/memory'
import { useViewStore } from '@renderer/stores/view'
import { settle } from './fixtures'

const GLOBAL: MemoryScope = { layer: 'global' }
const SHOP = { path: '/work/shop', name: 'Shop', count: 1 }
const SITE = { path: '/work/site', name: 'Site', count: 1 }

const entry = (id: string, updatedAt = 1): MemoryEntry => ({
  id,
  title: id,
  description: '',
  body: '',
  createdAt: 1,
  updatedAt,
  source: { agentId: null, sessionId: null },
})

/** Mounts a memory hook over a host that answers with `answer`. */
function mount<T>(answer: (method: string, params: never) => unknown, hook: () => T) {
  const request = (async (method: string, params: never) => answer(method, params)) as HostRequest
  function Host({ children }: PropsWithChildren) {
    return createElement(HostScopeContext, { value: { ...useHostScope(), request } }, children)
  }
  return renderHook(hook, { wrapper: Host }).result
}

afterEach(() => {
  cleanup()
})

describe('failed memory reads', () => {
  it('lists the projects that failed beside the entries that were read (#9496)', async () => {
    const down = new Set([SITE.path])
    const projects = [SHOP, SITE]
    const read = mount(
      (_method, { scope }: { scope: { project: string } }) => {
        if (down.has(scope.project)) throw new Error('unreadable')
        return [entry(scope.project)]
      },
      () => useAllProjectMemories(projects),
    )
    await settle()
    expect(read.current.value?.items.map((item) => item.entry.id)).toEqual([SHOP.path])
    expect(read.current.value?.failed).toEqual([{ project: SITE, error: 'unreadable' }])

    down.clear()
    act(() => read.current.retry())
    await settle()
    expect(read.current.value?.items).toHaveLength(2)
    expect(read.current.value?.failed).toEqual([])

    // One that fails later keeps what was read of it before.
    down.add(SHOP.path)
    act(() => memoryChanged(null))
    await settle()
    expect(read.current.value?.items).toHaveLength(2)
    expect(read.current.value?.failed).toEqual([{ project: SHOP, error: 'unreadable' }])
  })

  it('tries the failed page again and keeps the pages before it (#9497)', async () => {
    const offsets: number[] = []
    let down = false
    const read = mount(
      (_method, { offset }: { offset: number }) => {
        offsets.push(offset)
        if (down) throw new Error('offline')
        return { items: [entry(`e${offset}`), entry(`e${offset + 1}`)], hasMore: offset < 4 }
      },
      () => useMemoryQuery(GLOBAL, '', { limit: 2 }),
    )
    await settle()
    act(() => read.current.loadMore())
    await settle()
    down = true
    act(() => read.current.loadMore())
    await settle()
    expect(read.current).toMatchObject({ error: 'offline', moreFailed: true })
    expect(read.current.items).toHaveLength(4)

    down = false
    act(() => read.current.retry())
    await settle()
    expect(offsets).toEqual([0, 2, 4, 4])
    expect(read.current.items?.map((item) => item.id)).toEqual(['e0', 'e1', 'e2', 'e3', 'e4', 'e5'])
    expect(read.current).toMatchObject({ error: null, moreFailed: false })
  })
  it('tells of a failed refresh under the old lists, until a retry works (#9498)', async () => {
    useViewStore.setState({ settings: { open: true, section: 'memory', item: null } })
    let down = false
    const section = mount(
      (method) => {
        if (down) throw new Error('offline')
        return method === 'memory.overview'
          ? { enabled: true, global: [entry('mine')], projects: [SHOP], importable: 0 }
          : [entry('tests')]
      },
      () => useMemorySection(),
    )
    const ids = () => section.current.rows.map((row) => row.id)
    const failed = () => section.current.rows.filter((row) => row.id.endsWith('-failed'))
    await settle()
    expect(failed()).toEqual([])

    down = true
    act(() => memoryChanged(null))
    await settle()
    expect(ids()).toEqual(
      expect.arrayContaining(['entry:g/mine', 'global-failed', 'project-failed']),
    )
    expect(ids().at(-1)).toBe('project-failed')
    expect(ids().at(-2)).toMatch(/^entry:p\/tests\//)

    down = false
    const { container } = render(
      createElement(
        'div',
        null,
        failed().map((row) => createElement('div', { key: row.id }, row.render(null))),
      ),
    )
    for (const button of container.querySelectorAll('button')) fireEvent.click(button)
    await settle()
    expect(failed()).toEqual([])
    expect(ids()).toContain('entry:g/mine')
  })
})
