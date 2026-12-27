// Regression tests for #10561 (Bot right column uncapped width), #12533 (workflow page composer
// pop-up menu layering and empty add menu omission), and #11444 (GenUI HTML iframe wheel fallback).

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskView, WorkflowStep } from '@shared/workflow'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotColumnResizer } from '@renderer/features/bots/bot-panel-resizer'
import { GenUiHtmlFrame } from '@renderer/features/session/genui/genui-html-frame'
import TaskPage from '@renderer/features/tasks/task-page'
import { applyLanguage } from '@renderer/lib/i18n'
import {
  botPanelWidth,
  botPanelWidthBounds,
  clampBotPanelWidth,
  DEFAULT_BOT_PANEL_WIDTH,
  dragBotPanelWidth,
  MIN_BOT_CHAT_WIDTH,
  MIN_BOT_PANEL_WIDTH,
  setBotPanelWidth,
  stepBotPanelWidth,
  useBotPanelStore,
} from '@renderer/stores/bot-panel'
import { useTasksStore } from '@renderer/stores/tasks'
import { mountGuard, seedStores, settle } from './fixtures'

const { kettu: originalKettu } = window

beforeEach(async () => {
  await applyLanguage('en')
  seedStores()
  await settle()
  useBotPanelStore.setState({
    closed: {},
    view: {},
    widths: {},
    width: DEFAULT_BOT_PANEL_WIDTH,
    overlay: null,
    focus: null,
    fileFocus: null,
    folderFocus: null,
    diffPreview: null,
    record: null,
    memoryDoc: null,
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'kettu', { value: originalKettu, configurable: true })
})

describe('Bot column width bounds and resizer (#10561)', () => {
  it('expands up to available width minus MIN_BOT_CHAT_WIDTH while keeping MIN_BOT_PANEL_WIDTH', () => {
    expect(botPanelWidthBounds(2560)).toEqual({
      min: MIN_BOT_PANEL_WIDTH,
      max: 2560 - MIN_BOT_CHAT_WIDTH,
    })
    expect(botPanelWidthBounds(1200)).toEqual({
      min: MIN_BOT_PANEL_WIDTH,
      max: 1200 - MIN_BOT_CHAT_WIDTH,
    })
    expect(botPanelWidthBounds(800)).toEqual({
      min: MIN_BOT_PANEL_WIDTH,
      max: MIN_BOT_PANEL_WIDTH,
    })
    expect(botPanelWidthBounds(0)).toEqual({ min: 0, max: 0 })

    expect(clampBotPanelWidth(1200, 2000)).toBe(1200)
    expect(clampBotPanelWidth(1800, 2000)).toBe(2000 - MIN_BOT_CHAT_WIDTH)
    expect(clampBotPanelWidth(200, 2000)).toBe(MIN_BOT_PANEL_WIDTH)

    expect(dragBotPanelWidth(400, 2000, -600)).toBe(1000)
    expect(stepBotPanelWidth(400, 2000, 'End')).toBe(2000 - MIN_BOT_CHAT_WIDTH)
    expect(stepBotPanelWidth(1000, 2000, 'Home')).toBe(MIN_BOT_PANEL_WIDTH)

    setBotPanelWidth('bot-wide', 1100)
    expect(botPanelWidth(useBotPanelStore.getState(), 'bot-wide')).toBe(1100)
    setBotPanelWidth('bot-narrow', 120)
    expect(botPanelWidth(useBotPanelStore.getState(), 'bot-narrow')).toBe(MIN_BOT_PANEL_WIDTH)
  })

  it('omits a hardcoded 560 px aria-valuemax on BotColumnResizer and syncs dynamic max width', () => {
    function Harness() {
      const containerRef = useRef<HTMLDivElement>(null)
      const slotRef = useRef<HTMLDivElement>(null)
      return (
        <div ref={containerRef} data-testid="container">
          <div ref={slotRef} data-testid="slot">
            <BotColumnResizer botId="bot-wide" containerRef={containerRef} slotRef={slotRef} />
          </div>
        </div>
      )
    }

    const { getByRole, getByTestId } = render(<Harness />)
    const container = getByTestId('container')
    const slot = getByTestId('slot')
    const separator = getByRole('separator')

    expect(separator.getAttribute('aria-valuemin')).toBe(String(MIN_BOT_PANEL_WIDTH))
    expect(separator.getAttribute('aria-valuemax')).toBeNull()

    Object.defineProperty(container, 'clientWidth', { value: 2000, configurable: true })
    Object.defineProperty(container, 'offsetWidth', { value: 2000, configurable: true })
    container.getBoundingClientRect = () =>
      ({ width: 2000, height: 900, top: 0, left: 0, right: 2000, bottom: 900 }) as DOMRect
    slot.getBoundingClientRect = () =>
      ({ width: 400, height: 900, top: 0, left: 1600, right: 2000, bottom: 900 }) as DOMRect

    fireEvent.focus(separator)
    expect(separator.getAttribute('aria-valuemax')).toBe(String(2000 - MIN_BOT_CHAT_WIDTH))

    fireEvent.keyDown(separator, { key: 'End' })
    expect(separator.getAttribute('aria-valuenow')).toBe(String(2000 - MIN_BOT_CHAT_WIDTH))
    expect(botPanelWidth(useBotPanelStore.getState(), 'bot-wide')).toBe(2000 - MIN_BOT_CHAT_WIDTH)
  })
})

describe('Workflow page composer add-menu omission and graph layering (#12533)', () => {
  it('omits the + trigger and menu when addSections is empty, and renders them when non-empty', () => {
    const empty = render(
      <ChatComposer
        approvalModes={[]}
        addSections={[]}
        models={[]}
        folders={[]}
        apps={[]}
        voice={false}
        foot={null}
      />,
    )
    expect(empty.container.querySelector('button[aria-haspopup="menu"]')).toBeNull()
    expect(empty.container.querySelector('.ui-ccc__menu')).toBeNull()
    empty.unmount()

    const populated = render(
      <ChatComposer
        approvalModes={[]}
        addSections={[{ rows: [{ id: 'artifact', label: 'Attach artifact', icon: <span /> }] }]}
        models={[]}
        folders={[]}
        apps={[]}
        voice={false}
        foot={null}
      />,
    )
    const trigger = populated.container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="menu"]',
    )
    expect(trigger).not.toBeNull()
    fireEvent.click(trigger!)
    expect(populated.getByText('Attach artifact')).toBeTruthy()
  })

  it('omits the empty + trigger in TaskPage StepActionComposer and isolates the flowchart below composer', async () => {
    const step: WorkflowStep = {
      id: 'review',
      name: 'Review hot paths',
      mode: 'collab',
      prompt: 'Review',
      by: 'agent',
      handIn: 'note',
      outcomes: [{ name: 'Done', to: [] }],
      youReview: false,
      hint: null,
      reviewOf: [],
      tools: {},
    } as unknown as WorkflowStep

    const view = {
      id: 'task-layer-1',
      projectPath: '/Users/me/code/app',
      title: 'Layer check',
      workflowId: 'wf-1',
      workflowName: 'Review flow',
      status: 'done',
      end: 'done',
      steps: [{ id: 'review', name: 'Review hot paths', state: 'done' }],
      rounds: [],
      waiting: [],
      needs: [],
      arrows: [],
      pins: {},
      deliverables: [],
      workflow: {
        name: 'Review flow',
        locales: {},
        sendBackLimit: 2,
        steps: [step],
      },
      createdAt: 1,
      updatedAt: 2,
      branch: 'main',
    } as unknown as TaskView

    useTasksStore.getState().receive(view, null)
    useTasksStore.setState({ loaded: true })

    const guard = mountGuard()
    const { container } = render(
      <TooltipProvider>
        <TaskPage taskId="task-layer-1" flow />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('TaskPage layering')
    guard.restore()

    const composerRegion = container.querySelector<HTMLElement>('[data-kettu-region="composer"]')
    expect(composerRegion).not.toBeNull()
    expect(composerRegion!.querySelector('button[aria-haspopup="menu"]')).toBeNull()
    expect(composerRegion!.querySelector('.ui-ccc__menu')).toBeNull()

    const composerWrapper = composerRegion!.closest('.z-10')
    expect(composerWrapper).not.toBeNull()
    const flowchartRegion = container.querySelector<HTMLElement>(
      '[role="group"][aria-label="Layer check"]',
    )
    expect(flowchartRegion?.classList.contains('isolate')).toBe(true)
    expect(flowchartRegion?.parentElement?.classList.contains('z-0')).toBe(true)
    expect(flowchartRegion?.parentElement?.classList.contains('isolate')).toBe(true)
  })
})

describe('Tier-2 GenUI HTML iframe wheel forwarding (#11444)', () => {
  function patchDesktopGenUi(openedDocs: string[]) {
    const genui = {
      openFrame: vi.fn(async (html: string) => {
        openedDocs.push(html)
        return `about:blank#${openedDocs.length}`
      }),
      closeFrame: vi.fn(async () => {}),
    }
    const patched = new Proxy(originalKettu, {
      get: (target, key) => {
        if (key === 'client') return 'desktop'
        if (key === 'genui') return genui
        return Reflect.get(target, key)
      },
    })
    Object.defineProperty(window, 'kettu', { value: patched, configurable: true })
    return genui
  }

  function extractToken(doc: string): string {
    const match = /var TOKEN = "([^"]+)";/.exec(doc)
    expect(match).not.toBeNull()
    return match![1]!
  }

  it('forwards prevented wheel deltas (including readOnly cards) and notifies the outer scroller', async () => {
    const openedDocs: string[] = []
    patchDesktopGenUi(openedDocs)

    const onScrollerWheel = vi.fn()
    const scrollBySpy = vi.fn()

    const { container } = render(
      <div
        data-testid="scroller"
        style={{ overflowY: 'auto', height: '400px' }}
        onWheel={onScrollerWheel}
      >
        <GenUiHtmlFrame
          title="Diagnostic Card"
          html="<div>Static non-scrollable card</div>"
          state={{}}
          readOnly
          onStateChange={() => {}}
          onSubmit={() => {}}
          onDismiss={() => {}}
        />
      </div>,
    )

    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const token = extractToken(openedDocs[0]!)
    const iframe = container.querySelector('iframe')!
    const scroller = container.firstElementChild as HTMLDivElement

    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 1600, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', { value: 500, writable: true, configurable: true })
    scroller.scrollBy = scrollBySpy

    const fakeSource = {} as Window
    Object.defineProperty(iframe, 'contentWindow', { value: fakeSource, configurable: true })

    // Valid prevented pixel wheel message scrolls immediately even when readOnly=true.
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeSource,
          data: {
            channel: 'kettu-genui',
            token,
            type: 'wheel',
            deltaX: 0,
            deltaY: 320,
            deltaMode: 0,
            prevented: true,
          },
        }),
      )
    })
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: 320, left: 0, behavior: 'instant' })
    expect(onScrollerWheel).toHaveBeenCalledTimes(1)

    // Line mode (deltaMode=1) and page mode (deltaMode=2) normalize cleanly.
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeSource,
          data: {
            channel: 'kettu-genui',
            token,
            type: 'wheel',
            deltaX: 0,
            deltaY: 3,
            deltaMode: 1,
            prevented: true,
          },
        }),
      )
    })
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: 48, left: 0, behavior: 'instant' })

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeSource,
          data: {
            channel: 'kettu-genui',
            token,
            type: 'wheel',
            deltaX: 0,
            deltaY: -1,
            deltaMode: 2,
            prevented: true,
          },
        }),
      )
    })
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: -400, left: 0, behavior: 'instant' })

    // Messages with mismatched token or source are ignored.
    scrollBySpy.mockClear()
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeSource,
          data: {
            channel: 'kettu-genui',
            token: 'wrong-token',
            type: 'wheel',
            deltaX: 0,
            deltaY: 100,
            deltaMode: 0,
            prevented: true,
          },
        }),
      )
      window.dispatchEvent(
        new MessageEvent('message', {
          source: {} as Window,
          data: {
            channel: 'kettu-genui',
            token,
            type: 'wheel',
            deltaX: 0,
            deltaY: 100,
            deltaMode: 0,
            prevented: true,
          },
        }),
      )
    })
    expect(scrollBySpy).not.toHaveBeenCalled()
  })

  it('applies unprevented wheel fallback only when native outer scrolling stalls', async () => {
    const openedDocs: string[] = []
    patchDesktopGenUi(openedDocs)

    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const scrollBySpy = vi.fn()
    const { container } = render(
      <div style={{ overflowY: 'auto', height: '400px' }}>
        <GenUiHtmlFrame
          title="Stall Fallback Card"
          html="<div>Card</div>"
          state={{}}
          readOnly={false}
          onStateChange={() => {}}
          onSubmit={() => {}}
          onDismiss={() => {}}
        />
      </div>,
    )

    await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const token = extractToken(openedDocs[0]!)
    const iframe = container.querySelector('iframe')!
    const scroller = container.firstElementChild as HTMLDivElement

    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 1600, configurable: true })
    Object.defineProperty(scroller, 'scrollTop', { value: 300, writable: true, configurable: true })
    scroller.scrollBy = scrollBySpy

    const fakeSource = {} as Window
    Object.defineProperty(iframe, 'contentWindow', { value: fakeSource, configurable: true })

    // 1. Stalled native scroll: accumulate two unprevented deltas and apply once on rAF.
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeSource,
          data: {
            channel: 'kettu-genui',
            token,
            type: 'wheel',
            deltaX: 0,
            deltaY: 120,
            deltaMode: 0,
            prevented: false,
          },
        }),
      )
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeSource,
          data: {
            channel: 'kettu-genui',
            token,
            type: 'wheel',
            deltaX: 0,
            deltaY: 200,
            deltaMode: 0,
            prevented: false,
          },
        }),
      )
    })
    expect(scrollBySpy).not.toHaveBeenCalled()
    expect(rafQueue).toHaveLength(1)
    act(() => {
      rafQueue.shift()!(16)
    })
    expect(scrollBySpy).toHaveBeenCalledTimes(1)
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: 320, left: 0, behavior: 'instant' })

    // 2. Working native scroll: native `scroll` event fires before rAF -> no double-scroll.
    scrollBySpy.mockClear()
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeSource,
          data: {
            channel: 'kettu-genui',
            token,
            type: 'wheel',
            deltaX: 0,
            deltaY: 120,
            deltaMode: 0,
            prevented: false,
          },
        }),
      )
      scroller.scrollTop = 420
      scroller.dispatchEvent(new Event('scroll'))
    })
    expect(rafQueue).toHaveLength(1)
    act(() => {
      rafQueue.shift()!(32)
    })
    expect(scrollBySpy).not.toHaveBeenCalled()
  })
})
