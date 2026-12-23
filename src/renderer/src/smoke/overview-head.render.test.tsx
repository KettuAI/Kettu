import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import OverviewPage from '@renderer/features/overview/overview-page'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { seedStores, settle } from './fixtures'

const REPORT: AgentInboxItem = {
  id: 'report-1',
  sessionId: 'running',
  kind: 'report',
  renderKind: 'report',
  title: 'The report',
  taskTitle: 'The task',
  createdAt: 1_770_000_000_000,
  updatedAt: 1_770_000_000_000,
  unread: true,
  status: 'open',
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  useAgentInboxStore.setState({ byId: { [REPORT.id]: REPORT }, loaded: true })
})

afterEach(() => {
  cleanup()
  useAgentInboxStore.setState({ byId: {}, loaded: false })
  vi.restoreAllMocks()
})

describe("Overview's title row", () => {
  it.each([
    { room: 400, folds: false },
    { room: 100, folds: true },
  ])('folds Archive notices ($folds) with $room px for it (#9741)', async ({ room, folds }) => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(room)
    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()
    // The icon alone keeps the button's name.
    const archive = screen.getByRole('button', { name: 'Archive notices' })
    expect(archive.closest('header')!.matches('[data-fold~="archive"]')).toBe(folds)
  })
})
