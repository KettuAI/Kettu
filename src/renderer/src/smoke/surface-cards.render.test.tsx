import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { SurfaceCards } from '@renderer/features/shell/surface-cards'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const APP = '/Users/me/code/app'

afterEach(cleanup)

const cards = () => [...document.querySelectorAll<HTMLElement>('.ksc-card')]
const isOff = (card: HTMLElement) => card.getAttribute('aria-disabled') === 'true'

it('shows eight cards for a session with side chats and opens one by its letter', async () => {
  seedStores()
  const guard = mountGuard()
  try {
    render(<SurfaceCards panel="running" projectPath={APP} />, guard.rootOptions)
    await settle()
    guard.expectNoCrash('the empty side panel')
    expect(cards()).toHaveLength(8)
    expect(document.querySelector('.ksc-picture[data-kind="side"]')).not.toBeNull()
    expect(document.querySelector('.ksc-picture[data-kind="requests"]')).not.toBeNull()
    fireEvent.keyDown(document.querySelector('[data-surface-list]')!, { key: 'g' })
    await settle()
    expect(useViewStore.getState().sideTabs.running).toContain('git')
  } finally {
    guard.restore()
  }
})

it('keeps the cards that need a project in place, off, when there is none', async () => {
  seedStores()
  const guard = mountGuard()
  try {
    render(<SurfaceCards panel="running" projectPath={null} />, guard.rootOptions)
    await settle()
    guard.expectNoCrash('the empty side panel without a project')
    expect(cards()).toHaveLength(8)
    expect(cards().filter(isOff).length).toBeGreaterThanOrEqual(3)
  } finally {
    guard.restore()
  }
})

it('omits the side chat card on subagent sessions', async () => {
  seedStores()
  const base = useSessionsStore.getState().byId.running!
  useSessionsStore.getState().upsert({ ...base, id: 'sub-1', origin: 'subagent' })
  const guard = mountGuard()
  try {
    render(<SurfaceCards panel="sub-1" projectPath={APP} />, guard.rootOptions)
    await settle()
    guard.expectNoCrash('subagent empty side panel')
    expect(cards()).toHaveLength(7)
    expect(document.querySelector('.ksc-picture[data-kind="side"]')).toBeNull()
  } finally {
    guard.restore()
  }
})
