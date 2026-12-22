import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ForwardedKey } from '@shared/ipc'
import { useKeyboardShortcuts } from '@renderer/app/shortcuts'
import {
  closeLinkConfirm,
  confirmLinkOpen,
  useLinkConfirmStore,
} from '@renderer/features/session/open-link'
import { openTerminalLink, terminalLinkHandler } from '@renderer/features/terminal/xterm-registry'
import { focusedPane } from '@renderer/features/split/layout'
import { loadSiteDomains } from '@renderer/lib/site-domain'
import { useSettingsStore } from '@renderer/stores/settings'
import { useTerminalsStore, type TerminalState } from '@renderer/stores/terminals'
import { openSession, useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

// The modules read the platform as they load.
vi.hoisted(() => {
  Object.assign(window.kettu, { platform: 'win32' })
})

const shownView = () => focusedPane(useViewStore.getState().layout).view.kind

beforeEach(async () => {
  seedStores()
  await settle()
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  useLinkConfirmStore.setState({ request: null })
  vi.restoreAllMocks()
})

describe('App shortcuts and the terminal focus outside macOS', () => {
  let forward: (key: ForwardedKey) => void
  const quit = vi.fn()

  const ctrl = (key: string, extra: Partial<ForwardedKey> = {}): ForwardedKey => ({
    key,
    code: `Key${key.toUpperCase()}`,
    shiftKey: false,
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    ...extra,
  })

  beforeEach(() => {
    quit.mockClear()
    const app = Object.assign(Object.create(window.kettu.app) as typeof window.kettu.app, {
      onShortcut: (listener: typeof forward) => {
        forward = listener
        return () => {}
      },
      quitByShortcut: quit,
    })
    Object.assign(window.kettu, { app })
    openSession('running', '/Users/dev/app')
    renderHook(() => useKeyboardShortcuts())

    const terminal = document.createElement('div')
    terminal.dataset['terminal'] = 't1'
    const input = document.createElement('textarea')
    terminal.append(input)
    document.body.append(terminal)
    input.focus()
    expect(document.activeElement).toBe(input)
    expect(shownView()).toBe('session')
  })

  it('starts a session on Ctrl+N from a browser page over a stale terminal focus', () => {
    forward(ctrl('n', { browserSession: 'running' }))
    expect(shownView()).toBe('new')
  })

  it('leaves Ctrl+N to a terminal that has the keyboard', () => {
    const event = new KeyboardEvent('keydown', { ...ctrl('n'), bubbles: true, cancelable: true })
    document.activeElement!.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(shownView()).toBe('session')
  })

  it('quits once on a held Ctrl+Q from a browser page', () => {
    forward(ctrl('q', { browserSession: 'running' }))
    forward(ctrl('q', { browserSession: 'running', repeat: true }))
    expect(quit).toHaveBeenCalledTimes(1)
  })
})

describe('Links a program marks in a terminal (OSC 8)', () => {
  const click = new MouseEvent('click')
  const range = { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } }
  const activate = (uri: string) => terminalLinkHandler('t1').activate(click, uri, range)
  const asked = () => useLinkConfirmStore.getState().request

  beforeEach(async () => {
    // A click before the list of domains is here opens once it is.
    await loadSiteDomains()
    useTerminalsStore.setState({
      byId: { t1: { id: 't1', sessionId: 'running', owner: null } as TerminalState },
    })
  })

  it('shows the address first, then opens it', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    for (const url of ['https://example.com/terms', 'http://example.com/a?b=1']) {
      activate(url)
      expect(asked()).toMatchObject({ url, open: true })
      expect(open).not.toHaveBeenCalled()
      confirmLinkOpen('browser', false)
      closeLinkConfirm()
      expect(open).toHaveBeenCalledExactlyOnceWith(url, '_blank', 'noreferrer')
      open.mockClear()
    }
  })

  it('asks even where a visible address opens at once', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { settings } = useSettingsStore.getState()
    useSettingsStore.setState({
      settings: {
        ...settings,
        thread: { ...settings.thread, alwaysOpenIn: { 'example.com': 'browser' } },
      },
    })
    const url = 'https://example.com/'
    openTerminalLink('t1', { ctrlKey: true, metaKey: false }, url)
    expect(asked()).toBeNull()
    expect(open).toHaveBeenCalledTimes(1)
    activate(url)
    expect(asked()).toMatchObject({ url, open: true })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('refuses every other protocol', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    for (const uri of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,x',
      'vscode://file/x',
      'not a url',
    ]) {
      activate(uri)
    }
    expect(asked()).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })
})
