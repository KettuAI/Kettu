import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { SurfaceCards } from '@renderer/features/shell/surface-cards'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const APP = '/Users/me/code/app'

afterEach(cleanup)

const cards = () => [...document.querySelectorAll<HTMLElement>('.ksc-card')]
const isOff = (card: HTMLElement) => card.getAttribute('aria-disabled') === 'true'

it('shows a card for each kind, opens one by its letter and keeps the others', async () => {
  seedStores()
  const guard = mountGuard()
  try {
    render(<SurfaceCards panel="running" projectPath={APP} />, guard.rootOptions)
    await settle()
    guard.expectNoCrash('the empty side panel')
    expect(cards()).toHaveLength(6)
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
    expect(cards()).toHaveLength(6)
    expect(cards().filter(isOff).length).toBeGreaterThanOrEqual(3)
  } finally {
    guard.restore()
  }
})
