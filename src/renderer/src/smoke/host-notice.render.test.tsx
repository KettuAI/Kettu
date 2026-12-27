// The notice about the agent host at the sidebar's foot: every state of it, in both languages, and
// that a restart asks first while sessions run.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TrayPanelApi } from '@shared/tray'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { HostNoticeCard } from '@renderer/features/shell/host-notice-card'
import { HostNoticeCorner } from '@renderer/features/shell/host-notice-corner'
import { PanelApiContext } from '@renderer/features/tray/context'
import { HostDownBar } from '@renderer/features/tray/widgets'
import { applyLanguage, i18n } from '@renderer/lib/i18n'
import { useConnectionStore } from '@renderer/stores/connection'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

let guard: ReturnType<typeof mountGuard>
const restart = vi.fn<() => Promise<void>>()

beforeEach(async () => {
  seedStores()
  await settle()
  guard = mountGuard()
  restart.mockReset().mockReturnValue(new Promise(() => {}))
  Object.assign(window.kettu, { agents: { ...window.kettu.agents, restart } })
  useConnectionStore.setState({ agentHost: 'connected', silentSince: null })
})

afterEach(() => {
  cleanup()
  useConnectionStore.setState({ agentHost: 'connected', silentSince: null })
  guard.restore()
})

const card = () => document.querySelector('[data-host-notice]')
const press = (key: string) =>
  fireEvent.click(screen.getByRole('button', { name: i18n.t(`shell:${key}` as never) }))
const show = (node = <HostNoticeCard />) =>
  render(<TooltipProvider>{node}</TooltipProvider>, guard.rootOptions)
const silent = () => useConnectionStore.setState({ silentSince: Date.now() - 65_000 })

describe.each(['en', 'zh-CN'] as const)('the host notice in %s', (language) => {
  beforeEach(() => applyLanguage(language))

  it('shows each state and leaves with it', () => {
    show()
    expect(card()).toBeNull()
    const texts = new Set<string>()
    for (const state of ['reconnecting', 'resuming', 'failed', 'revoked'] as const) {
      act(() => useConnectionStore.setState({ agentHost: state }))
      texts.add(card()!.textContent!)
    }
    act(() => useConnectionStore.setState({ agentHost: 'connected' }))
    expect(card()).toBeNull()
    act(silent)
    texts.add(card()!.textContent!)
    expect(texts.size).toBe(5)
    for (const text of texts) expect(text).not.toMatch(/hostNotice|hostBanner|\{\{/)
    guard.expectNoCrash('the host notice')
  })

  it('names the sessions a restart interrupts before it restarts', () => {
    show()
    act(silent)
    press('hostBanner.restart')
    expect(restart).not.toHaveBeenCalled()
    const running = card()!.querySelectorAll('li')
    expect(running.length).toBeGreaterThan(0)
    press('hostNotice.wait')
    expect(card()!.querySelector('li')).toBeNull()
    press('hostBanner.restart')
    press('hostNotice.restartNow')
    expect(restart).toHaveBeenCalledOnce()
    expect(card()!.textContent).toBe(i18n.t('shell:hostNotice.restarting'))
    guard.expectNoCrash('a restart')
  })

  it('restarts at once while nothing runs, and says why it could not', async () => {
    useSessionsStore.setState({ byId: {} })
    restart.mockRejectedValue(new Error('no such process'))
    show()
    act(silent)
    press('hostBanner.restart')
    expect(restart).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(card()!.textContent).toContain('no such process'))
  })
})

it('stands in the corner only while the sidebar is hidden, and folds to its mark', () => {
  applyLanguage('en')
  useViewStore.setState({ sidebarCollapsed: false })
  show(<HostNoticeCorner />)
  act(silent)
  expect(card()).toBeNull()
  act(() => useViewStore.setState({ sidebarCollapsed: true }))
  expect(card()).not.toBeNull()
  press('hostNotice.silent')
  expect(card()).toBeNull()
  act(() => useViewStore.setState({ sidebarCollapsed: false }))
  guard.expectNoCrash('the corner')
})

it('opens the app from the menu bar, where a restart asks first', () => {
  applyLanguage('en')
  const open = vi.fn()
  const api = { tray: { open }, agents: { restart } } as unknown as TrayPanelApi
  render(
    <PanelApiContext value={api}>
      <HostDownBar silent />
    </PanelApiContext>,
    guard.rootOptions,
  )
  fireEvent.click(screen.getByRole('button'))
  expect(open).toHaveBeenCalledWith({ kind: 'app' })
  expect(restart).not.toHaveBeenCalled()
})
