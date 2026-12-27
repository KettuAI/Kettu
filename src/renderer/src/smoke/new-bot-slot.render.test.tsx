import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotView } from '@shared/bots'
import { BotsGroup, GlobalBotsGroup } from '@renderer/features/sidebar/bot-group'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { useViewStore } from '@renderer/stores/view'
import { seedStores } from './fixtures'

const bot = {
  id: 'bot-1',
  name: 'Ops Bot',
  handle: 'ops',
  description: '',
  roleMarkdown: '',
  avatar: { kind: 'preset', preset: 'fox' },
  agentId: 'codex',
  model: null,
  effort: null,
  paused: false,
  status: 'idle',
  needsYouCount: 0,
  activeCount: 0,
  unread: false,
  createdAt: 1,
  updatedAt: 1,
  chats: [],
} as unknown as BotView

const slot = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-new-bot-slot]')
const plus = (root: HTMLElement) => root.querySelector('.kettu-bots-head [aria-label="New Bot"]')

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  useBotsStore.setState({ loaded: true, byId: {}, homes: {} })
})
afterEach(cleanup)

describe('New Bot in an empty Bot section', () => {
  it.each([
    ['one computer', () => <BotsGroup />],
    ['every computer in one list', () => <GlobalBotsGroup hosts={[null]} away={[]} />],
  ])('is the only New Bot and opens the page: %s', (_, group) => {
    const { container } = render(group())
    expect(plus(container)).toBeNull()
    fireEvent.click(slot(container)!)
    expect(useViewStore.getState().main).toMatchObject({ kind: 'bot-edit' })
  })

  it('moves to the heading once folded, and once there is a Bot', () => {
    const { container } = render(<BotsGroup />)
    const heading = container.querySelector<HTMLElement>('[data-bots-group-toggle]')!
    fireEvent.click(heading)
    expect(plus(container)).not.toBeNull()
    fireEvent.click(heading)
    expect(plus(container)).toBeNull()
    act(() => useBotsStore.setState({ byId: { [bot.id]: bot } }))
    expect(slot(container)).toBeNull()
    expect(plus(container)).not.toBeNull()
  })

  it('stays away with nowhere to create one', () => {
    const { container } = render(<GlobalBotsGroup hosts={['gone']} away={['gone']} />)
    expect(container.childElementCount).toBe(0)
  })
})
