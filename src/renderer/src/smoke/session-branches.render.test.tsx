import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionBranchesResult, SessionSummary } from '@shared/agent-host'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { SessionHeader } from '@renderer/features/session/session-header'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentsStore } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { mountGuard, seedStores, settle } from './fixtures'

const branches = (...previews: string[]): SessionBranchesResult => ({
  activeLeafId: previews[0]!,
  branchCount: previews.length,
  hasBranches: previews.length > 1,
  nodes: previews.map((preview, index) => ({
    id: preview,
    parentId: null,
    label: null,
    preview,
    previewRole: 'user',
    timestamp: null,
    turnCount: 1,
    depth: 0,
    isLeaf: true,
    isCurrent: index === 0,
    onActivePath: index === 0,
  })),
})

let guard: ReturnType<typeof mountGuard>
let answer: () => Promise<SessionBranchesResult>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  useAgentsStore.setState((s) => {
    const codex = s.byId['codex']!
    return {
      byId: {
        ...s.byId,
        codex: { ...codex, capabilities: { ...codex.capabilities, branches: true } },
      },
    }
  })
  Object.assign(window.kettu, {
    agents: {
      ...window.kettu.agents,
      request: (method: string) =>
        method === 'sessions.branches' ? answer() : new Promise(() => {}),
      onEvent: () => () => {},
    },
  })
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

const at = (status: SessionSummary['status']) => (
  <TooltipProvider>
    <SessionHeader
      summary={{ ...useSessionsStore.getState().byId['pinned']!, status }}
      session={undefined}
    />
  </TooltipProvider>
)

const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const rows = () =>
  Array.from(document.querySelectorAll('.ks-branch__row-title'), (row) => row.textContent)

/** Mounts the header while the agent works and opens its branch list. */
async function open() {
  const view = render(at('running'), guard.rootOptions)
  await settle()
  act(() => void fireEvent.click(find('session-branches-trigger')!))
  await settle()
  return view
}

describe('The open branch list', () => {
  it('shows what the top bar reads when a turn ends (#9490)', async () => {
    answer = async () => branches('one', 'two')
    const view = await open()
    expect(rows()).toEqual(['one', 'two'])

    answer = async () => branches('three', 'one', 'two')
    view.rerender(at('ready'))
    await settle()
    expect(find('session-branches-trigger')!.textContent).toContain('3 branches')
    expect(rows()).toEqual(['three', 'one', 'two'])
  })

  it('keeps the old list, says it is not fresh and tries again (#9492)', async () => {
    answer = async () => branches('one', 'two')
    const view = await open()
    expect(find('session-branches-stale')).toBeNull()

    answer = async () => Promise.reject(new Error('offline'))
    view.rerender(at('ready'))
    await settle()
    expect(find('session-branches-stale')!.textContent).toContain('offline')
    expect(rows()).toEqual(['one', 'two'])
    expect(document.querySelector<HTMLButtonElement>('.ks-branch__row')!.disabled).toBe(false)

    answer = async () => branches('three', 'one', 'two')
    act(() => void fireEvent.click(find('session-branches-stale')!.querySelector('button')!))
    await settle()
    expect(find('session-branches-stale')).toBeNull()
    expect(rows()).toEqual(['three', 'one', 'two'])
  })

  it('says so when a list read before cannot be read again on opening (#9492)', async () => {
    answer = async () => branches('one', 'two')
    render(at('ready'), guard.rootOptions)
    await settle()
    answer = async () => Promise.reject(new Error('offline'))
    act(() => void fireEvent.click(find('session-branches-trigger')!))
    await settle()
    expect(find('session-branches-stale')).not.toBeNull()
    expect(rows()).toEqual(['one', 'two'])
  })

  it('drops an answer that comes after a newer one', async () => {
    let late!: (value: SessionBranchesResult) => void
    answer = () => new Promise((resolve) => (late = resolve))
    const view = render(at('running'), guard.rootOptions)
    await settle()
    answer = async () => branches('new', 'one')
    view.rerender(at('ready'))
    await settle()
    act(() => late(branches('one')))
    act(() => void fireEvent.click(find('session-branches-trigger')!))
    await settle()
    expect(rows()).toEqual(['new', 'one'])
  })
})
