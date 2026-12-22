import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { SidebarRow } from '@renderer/stores/sessions'
import { useStableActiveRows } from '@renderer/features/sidebar/use-stable-active-rows'

afterEach(cleanup)

function row(id: string, running = false): SidebarRow {
  const summary = {
    id,
    status: running ? 'running' : 'ready',
    phase: running ? 'working' : null,
    attention: 'none',
    permissionCount: 0,
    origin: 'user',
    pinnedAt: null,
    archivedAt: null,
  } as SessionSummary
  const own = { permissionCount: 0, running }
  return {
    kind: 'session',
    id,
    node: { summary, children: [], subagents: [], permissionCount: 0, running, own, latestAt: 0 },
  }
}

function mount(rows: SidebarRow[], enabled: boolean) {
  let renders = 0
  const hook = renderHook(
    (props: { rows: SidebarRow[]; enabled: boolean }) => {
      renders++
      return useStableActiveRows(props.rows, props.enabled, 'activity', undefined, false)
    },
    { initialProps: { rows, enabled } },
  )
  return {
    ids: () => hook.result.current.map((item) => item.id),
    current: () => hook.result.current,
    /** Renders with new props and returns how many passes it took. */
    update: (next: SidebarRow[], on: boolean) => {
      const before = renders
      hook.rerender({ rows: next, enabled: on })
      return renders - before
    },
  }
}

describe('useStableActiveRows', () => {
  it('passes new rows through in one render while off (#8457)', () => {
    const hook = mount([row('a'), row('b', true)], false)
    for (let i = 0; i < 3; i++) {
      const rows = [row('a'), row('b', true)]
      expect(hook.update(rows, false)).toBe(1)
      expect(hook.current()).toBe(rows)
    }
  })

  it('keeps active rows in place while on, and starts afresh after being off', () => {
    const hook = mount([row('idle'), row('a', true), row('b', true)], true)
    expect(hook.ids()).toEqual(['a', 'b', 'idle'])
    const swapped = [row('b', true), row('a', true), row('idle')]
    hook.update(swapped, true)
    expect(hook.ids()).toEqual(['a', 'b', 'idle'])
    hook.update(swapped, false)
    expect(hook.ids()).toEqual(['b', 'a', 'idle'])
    hook.update(swapped, true)
    expect(hook.ids()).toEqual(['b', 'a', 'idle'])
  })
})
