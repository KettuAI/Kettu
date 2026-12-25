import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentId, SideChatEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import SideChatPane from '@renderer/features/side-chat/side-chat-rail'
import { clearSideChatSession } from '@renderer/stores/side-chat'
import { useThreadsStore } from '@renderer/stores/threads'
import { seedStores, settle } from './fixtures'

document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

const AGENT = 'codex' as AgentId
const MAX_ENTRIES = 50

function makeEntry(index: number, overrides: Partial<SideChatEntry> = {}): SideChatEntry {
  return {
    id: `side-${index}`,
    question: `Question ${index}`,
    quote: null,
    agentId: AGENT,
    route: 'codex',
    status: 'answered',
    answer: `Answer ${index}`,
    steps: [],
    saw: null,
    error: null,
    askedAt: 1_770_000_000_000 + index * 1000,
    answeredAt: 1_770_000_000_500 + index * 1000,
    ...overrides,
  }
}

function setEntries(sessionId: string, entries: SideChatEntry[]): void {
  useThreadsStore.setState({
    replicas: {
      [sessionId]: {
        status: 'ready',
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        state: {
          order: [],
          byId: {},
          session: {
            id: sessionId,
            agentId: AGENT,
            projectPath: '/Users/me/code/app',
            status: 'ready',
            origin: 'user',
            parentId: null,
            title: sessionId,
            commands: [],
            config: [],
            queue: [],
            sideChat: { route: 'codex', answerAgent: null, entries },
          },
        },
      },
    } as never,
  })
}

function setScrollerGeometry(
  el: HTMLElement,
  dims: { scrollHeight: number; clientHeight: number },
) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => dims.scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => dims.clientHeight })
}

const agentRequests = vi.fn<(method: string, params?: unknown) => Promise<unknown>>()

beforeEach(() => {
  seedStores()
  clearSideChatSession('pinned')
  agentRequests.mockReset()
  Object.assign(window.kettu as unknown as Record<string, unknown>, {
    agents: {
      ...(window.kettu.agents ?? {}),
      request: agentRequests,
    },
  })
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  clearSideChatSession('pinned')
})

it('scrolls to a newly sent question at the 50-entry retention cap without jumping on streamed updates while scrolled up (#11485)', async () => {
  let entries = Array.from({ length: MAX_ENTRIES }, (_, i) => makeEntry(i + 1))
  setEntries('pinned', entries)

  const dims = { scrollHeight: 3000, clientHeight: 400 }
  let nextNum = MAX_ENTRIES + 1

  agentRequests.mockImplementation(async (method, params) => {
    if (method === 'sessions.sideAsk') {
      const { question } = params as { question: string }
      const added = makeEntry(nextNum++, {
        question,
        status: 'answering',
        answer: '',
        answeredAt: null,
      })
      // Retention cap keeps 50 entries by evicting the oldest.
      entries = [...entries, added].slice(-MAX_ENTRIES)
      dims.scrollHeight += 240
      setEntries('pinned', entries)
      return { outcome: 'started' }
    }
    return { agents: [] }
  })

  render(
    <TooltipProvider>
      <SideChatPane sessionId="pinned" />
    </TooltipProvider>,
  )
  await settle()

  const scroller = document.querySelector<HTMLElement>('.kc-scroll')!
  setScrollerGeometry(scroller, dims)

  // 1. User scrolls up to read older replies and sends question #51 (count stays 50).
  scroller.scrollTop = 120
  const input = document.querySelector<HTMLTextAreaElement>('[data-side-chat-input="pinned"]')!
  fireEvent.change(input, { target: { value: 'New question 51' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await settle()

  expect(entries).toHaveLength(MAX_ENTRIES)
  expect(entries.at(-1)?.id).toBe('side-51')
  expect(scroller.scrollTop).toBe(dims.scrollHeight)

  // 2. User scrolls back up while entry #51 streams its reply: must NOT jump to bottom.
  scroller.scrollTop = 200
  dims.scrollHeight += 180
  entries = entries.map((e, idx) =>
    idx === entries.length - 1 ? { ...e, answer: 'Streaming delta chunk 1...' } : e,
  )
  act(() => setEntries('pinned', entries))
  await settle()
  expect(scroller.scrollTop).toBe(200)

  // Completing the streamed reply while scrolled up also keeps the user's scroll position.
  dims.scrollHeight += 120
  entries = entries.map((e, idx) =>
    idx === entries.length - 1
      ? { ...e, status: 'answered', answer: 'Streaming delta chunk 1... done.', answeredAt: 9_999 }
      : e,
  )
  act(() => setEntries('pinned', entries))
  await settle()
  expect(scroller.scrollTop).toBe(200)

  // 3. Even starting at the bottom, sending a tall multiline question (>80px) at 50 entries scrolls to bottom.
  scroller.scrollTop = dims.scrollHeight - dims.clientHeight
  fireEvent.change(input, { target: { value: 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await settle()

  expect(entries).toHaveLength(MAX_ENTRIES)
  expect(entries.at(-1)?.id).toBe('side-52')
  expect(scroller.scrollTop).toBe(dims.scrollHeight)

  // 4. An unsolicited new entry while the reader is scrolled up does NOT yank them to bottom.
  scroller.scrollTop = 180
  dims.scrollHeight += 240
  entries = [...entries, makeEntry(nextNum++)].slice(-MAX_ENTRIES)
  act(() => setEntries('pinned', entries))
  await settle()
  expect(scroller.scrollTop).toBe(180)
})

it('shows an inline notice when oversized side-chat draft images cannot be saved across restarts (#11499)', async () => {
  setEntries('pinned', [])
  agentRequests.mockResolvedValue({ agents: [] })

  const { setSideDraft, flushSideDrafts, removeSideImage } =
    await import('@renderer/stores/side-chat')
  setSideDraft('pinned', {
    text: 'Check this screenshot',
    images: [
      {
        key: 'si-huge',
        name: 'huge.png',
        status: 'ready',
        mimeType: 'image/png',
        size: 225_000,
        thumb: 'data:image/png;base64,AA==',
        pixels: { width: 1200, height: 900 },
        scaled: null,
        data: 'X'.repeat(300_000),
        blob: null,
        error: null,
      },
    ],
  })
  flushSideDrafts()

  render(
    <TooltipProvider>
      <SideChatPane sessionId="pinned" />
    </TooltipProvider>,
  )
  await settle()

  const notice = document.querySelector<HTMLElement>('.kc-notice')
  expect(notice).not.toBeNull()
  expect(notice?.textContent).toContain("wasn't saved")

  act(() => {
    removeSideImage('pinned', 'si-huge')
    flushSideDrafts()
  })
  await settle()
  expect(document.querySelector('.kc-notice')).toBeNull()
})
