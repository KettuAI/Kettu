import { act, cleanup, render } from '@testing-library/react'
import { MotionGlobalConfig, PresenceContext } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotView } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { BotFoldAvatars, HostFoldAvatars } from '@renderer/features/sidebar/bot-head'
import { applyLanguage } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { seedStores } from './fixtures'

function makeBot(id: string, name: string, createdAt: number): BotView {
  return {
    id,
    name,
    handle: id,
    description: '',
    avatar: { kind: 'preset', preset: 'fox' },
    agentId: 'codex' as AgentId,
    model: null,
    effort: null,
    paused: false,
    status: 'idle',
    needsYouCount: 0,
    activeCount: 0,
    unread: false,
    createdAt,
    updatedAt: createdAt,
    chats: [],
  } as unknown as BotView
}

class ControllableResizeObserver {
  static instances: ControllableResizeObserver[] = []
  observed = new Set<Element>()
  disconnected = false
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    ControllableResizeObserver.instances.push(this)
  }

  observe(target: Element) {
    this.observed.add(target)
  }

  unobserve(target: Element) {
    this.observed.delete(target)
  }

  disconnect() {
    this.disconnected = true
    this.observed.clear()
  }

  trigger(target: Element) {
    this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver)
  }
}

const originalResizeObserver = globalThis.ResizeObserver

beforeEach(() => {
  MotionGlobalConfig.skipAnimations = true
})

afterEach(() => {
  cleanup()
  MotionGlobalConfig.skipAnimations = false
  globalThis.ResizeObserver = originalResizeObserver
  ControllableResizeObserver.instances = []
  vi.restoreAllMocks()
})

function presence(isPresent: boolean) {
  return {
    id: 'bot-fold-test',
    isPresent,
    register: () => () => {},
    onExitComplete: () => {},
  }
}

describe('BotFoldAvatars exit stability (#11433)', () => {
  it('stops observing width and does not mount +N when squeezed during exit', () => {
    applyLanguage('en')
    seedStores()
    globalThis.ResizeObserver = ControllableResizeObserver as unknown as typeof ResizeObserver

    let mockWidth = 96
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => mockWidth)

    const entries = [
      { bot: makeBot('bot-1', 'Ops Bot', 1), away: false },
      { bot: makeBot('bot-2', 'GH Helper', 2), away: false },
      { bot: makeBot('bot-3', 'QA Bot', 3), away: false },
    ]

    function Harness({ present }: { present: boolean }) {
      return (
        <PresenceContext.Provider value={presence(present)}>
          <BotFoldAvatars entries={entries} size={24} interactive />
        </PresenceContext.Provider>
      )
    }

    const view = render(<Harness present />)
    const foldEl = view.container.querySelector('.kettu-bot-fold')!
    expect(foldEl).not.toBeNull()
    // At 96px (room = 3), all 3 avatars fit and no +N badge is mounted.
    expect(view.container.querySelectorAll('.kettu-bot-fold__av')).toHaveLength(3)
    expect(view.container.querySelector('.kettu-bot-fold__more')).toBeNull()

    const observer = ControllableResizeObserver.instances.at(-1)!
    expect(observer.disconnected).toBe(false)

    // Begin exit (isPresent: true -> false).
    act(() => {
      view.rerender(<Harness present={false} />)
    })

    // ResizeObserver must disconnect on exit so squeezing the row cannot shrink room and mount +2.
    expect(observer.disconnected).toBe(true)

    // Even if a queued resize callback fires after width shrinks from 96px to 72px (room = 2),
    // the exiting element must keep its 3 avatars and must NOT mount a fresh "+2" badge.
    mockWidth = 72
    act(() => {
      observer.trigger(foldEl)
    })
    expect(view.container.querySelectorAll('.kettu-bot-fold__av')).toHaveLength(3)
    expect(view.container.querySelector('.kettu-bot-fold__more')).toBeNull()

    // Re-entering mid-exit resumes width observation and updates overflow normally.
    act(() => {
      view.rerender(<Harness present />)
    })
    expect(view.container.querySelectorAll('.kettu-bot-fold__av')).toHaveLength(1)
    expect(view.container.querySelector('.kettu-bot-fold__more')?.textContent).toBe('+2')
  })

  it('freezes displayed HostFoldAvatars entries while exiting even if Bots change in store', () => {
    applyLanguage('en')
    seedStores()
    globalThis.ResizeObserver = ControllableResizeObserver as unknown as typeof ResizeObserver

    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => 76)

    const b1 = makeBot('bot-1', 'Ops Bot', 1)
    const b2 = makeBot('bot-2', 'GH Helper', 2)
    const b3 = makeBot('bot-3', 'QA Bot', 3)
    useBotsStore.setState({
      byId: { [b1.id]: b1, [b2.id]: b2, [b3.id]: b3 },
      homes: { [b1.id]: null, [b2.id]: null, [b3.id]: null },
      loaded: true,
    })

    function HostHarness({ present }: { present: boolean }) {
      return (
        <PresenceContext.Provider value={presence(present)}>
          <HostFoldAvatars hostId={null} away={false} />
        </PresenceContext.Provider>
      )
    }

    const view = render(<HostHarness present />)
    expect(view.container.querySelectorAll('.kettu-bot-fold__av')).toHaveLength(3)
    expect(view.container.querySelector('.kettu-bot-fold__more')).toBeNull()

    // Start exiting, then add a 4th Bot to the store before exit finishes.
    act(() => {
      view.rerender(<HostHarness present={false} />)
    })
    const b4 = makeBot('bot-4', 'Release Bot', 4)
    act(() => {
      useBotsStore.setState((s) => ({
        byId: { ...s.byId, [b4.id]: b4 },
        homes: { ...s.homes, [b4.id]: null },
      }))
    })

    expect(view.container.querySelectorAll('.kettu-bot-fold__av')).toHaveLength(3)
    expect(view.container.querySelector('.kettu-bot-fold__more')).toBeNull()
  })
})
