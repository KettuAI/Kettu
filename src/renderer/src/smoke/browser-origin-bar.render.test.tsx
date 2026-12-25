import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserOriginRequest, BrowserState } from '@shared/browser'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BrowserPane } from '@renderer/features/browser/browser-pane'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBrowserStore } from '@renderer/stores/browser'
import { seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const answerOrigin = vi.fn()
const browserProxy = new Proxy(
  {
    answerOrigin,
  } as Record<PropertyKey, unknown>,
  {
    get(target, key) {
      if (key in target) return target[key]
      if (key === 'then' || typeof key === 'symbol') return undefined
      return () => Promise.resolve(undefined)
    },
  },
)

function makeBrowserState(
  sessionId: string,
  originRequest: BrowserOriginRequest | null,
): BrowserState {
  return {
    sessionId,
    url: 'https://example.com/',
    title: 'Example',
    page: true,
    loading: false,
    canBack: false,
    canForward: false,
    tabs: [
      {
        id: 'tab-1',
        title: 'Example',
        url: 'https://example.com/',
        loading: false,
        owner: 'agent',
        agent: 'claude-code',
      },
    ],
    selected: 'tab-1',
    viewport: 'desktop',
    frameSize: null,
    devtools: 'closed',
    annotating: false,
    notice: null,
    certException: null,
    originRequest,
    dialog: null,
    control: { kind: 'agent', agent: 'claude-code' },
    ask: null,
  } as unknown as BrowserState
}

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  useBrowserStore.setState({
    bySession: {},
    externalBySession: {},
    externalTabOpen: {},
    stills: {},
    devtoolsStills: {},
    unseen: {},
    consoleErrors: {},
  })
  answerOrigin.mockReset().mockResolvedValue(undefined)
  Object.assign(window.kettu as unknown as Record<string, unknown>, { browser: browserProxy })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderPane(panel: string) {
  return render(
    <TooltipProvider>
      <BrowserPane panel={panel} maximized={false} />
    </TooltipProvider>,
  )
}

function originButtons(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>('[data-origin-bar] button')]
}

describe('BrowserPane OriginBar state reset and error recovery (#11793)', () => {
  it('shows decision buttons for a consecutive site request in the same session', async () => {
    useBrowserStore.getState().receive(
      makeBrowserState('s1', {
        id: 1,
        origin: 'https://first.example',
        decision: null,
      }),
    )

    renderPane('s1')
    await settle()

    expect(originButtons()).toHaveLength(3)
    fireEvent.click(originButtons()[2]!)
    await settle()
    expect(answerOrigin).toHaveBeenCalledWith('s1', 1, 'session')

    // Request 1 stays visible in its answered state for 10s, then request 2 replaces it directly.
    useBrowserStore.getState().receive(
      makeBrowserState('s1', {
        id: 1,
        origin: 'https://first.example',
        decision: 'session',
      }),
    )
    await settle()
    expect(document.querySelector('[data-origin-bar]')?.hasAttribute('data-answered')).toBe(true)

    useBrowserStore.getState().receive(
      makeBrowserState('s1', {
        id: 2,
        origin: 'https://second.example',
        decision: null,
      }),
    )
    await settle()

    expect(originButtons()).toHaveLength(3)
    fireEvent.click(originButtons()[0]!)
    await settle()
    expect(answerOrigin).toHaveBeenCalledWith('s1', 2, 'deny')
  })

  it('shows decision buttons when switching to another session with an unanswered request, even with the same request id', async () => {
    useBrowserStore.getState().receive(
      makeBrowserState('s1', {
        id: 1,
        origin: 'https://first.example',
        decision: null,
      }),
    )
    useBrowserStore.getState().receive(
      makeBrowserState('s2', {
        id: 1,
        origin: 'https://other.example',
        decision: null,
      }),
    )

    const view = renderPane('s1')
    await settle()

    fireEvent.click(originButtons()[2]!)
    await settle()
    expect(answerOrigin).toHaveBeenCalledWith('s1', 1, 'session')

    useBrowserStore.getState().receive(
      makeBrowserState('s1', {
        id: 1,
        origin: 'https://first.example',
        decision: 'session',
      }),
    )
    await settle()

    view.rerender(
      <TooltipProvider>
        <BrowserPane panel="s2" maximized={false} />
      </TooltipProvider>,
    )
    await settle()

    expect(originButtons()).toHaveLength(3)
    fireEvent.click(originButtons()[1]!)
    await settle()
    expect(answerOrigin).toHaveBeenCalledWith('s2', 1, 'project')
  })

  it('logs and restores decision buttons when answerOrigin rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    answerOrigin
      .mockRejectedValueOnce(new Error('IPC unavailable'))
      .mockResolvedValueOnce(undefined)

    useBrowserStore.getState().receive(
      makeBrowserState('s1', {
        id: 5,
        origin: 'https://retry.example',
        decision: null,
      }),
    )

    renderPane('s1')
    await settle()

    expect(originButtons()).toHaveLength(3)
    fireEvent.click(originButtons()[2]!)

    await waitFor(() => expect(originButtons()).toHaveLength(3))
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(answerOrigin).toHaveBeenCalledWith('s1', 5, 'session')

    // Retrying works cleanly after recovery.
    fireEvent.click(originButtons()[0]!)
    await settle()
    expect(answerOrigin).toHaveBeenCalledWith('s1', 5, 'deny')
  })
})
