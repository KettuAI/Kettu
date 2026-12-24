// An opened run of hundreds of steps draws those near the view, and those the reader gets to by
// other ways than scrolling.
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { RunGroup } from '@renderer/features/session/entries/run-group'
import { BLOCK_STEPS } from '@renderer/features/session/entries/step-window'
import { applyLanguage } from '@renderer/lib/i18n'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores } from './fixtures'

const SESSION = 'long'
const STEPS = 10 * BLOCK_STEPS
const ROW_PX = 30

const observer = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver')!
let guard: ReturnType<typeof mountGuard>

const step = (index: number): ThreadEntry => ({
  kind: 'tool',
  id: `t${index}`,
  title: `Run t${index}`,
  toolKind: 'execute',
  status: 'completed',
  content: [],
  locations: [],
  permission: null,
  permissionResult: null,
  rawInput: `pnpm t${index}`,
})

/** The blocks of the run, `#` for one that is drawn. */
const blocks = (): string =>
  [...document.querySelectorAll('.ks-step-block')]
    .map((block) => (block.childElementCount > 0 ? '#' : '.'))
    .join('')

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  guard = mountGuard()
  // Tells of nothing, so what is drawn comes from the first look and from the reader.
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    configurable: true,
    writable: true,
  })
  // The simulated DOM lays nothing out: each block stands below the one before it, a row for each step.
  const box = Element.prototype.getBoundingClientRect
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (!this.classList.contains('ks-step-block')) return box.call(this)
    const place = [...document.querySelectorAll('.ks-step-block')].indexOf(this)
    const height = BLOCK_STEPS * ROW_PX
    return new DOMRect(0, place * height, 100, height)
  })
})

afterEach(() => {
  cleanup()
  useThreadsStore.setState({ replicas: {} })
  vi.restoreAllMocks()
  Object.defineProperty(globalThis, 'IntersectionObserver', observer)
  guard.restore()
})

function openRun(): void {
  const entries = Array.from({ length: STEPS }, (_, index) => step(index))
  useThreadsStore.setState({
    replicas: {
      [SESSION]: {
        state: {
          order: entries.map((entry) => entry.id),
          byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
        },
      },
    },
  } as never)
  render(
    <TooltipProvider>
      <RunGroup
        sessionId={SESSION}
        entryIds={entries.map((entry) => entry.id)}
        signature={'t'.repeat(STEPS)}
        projectPath="/project"
        agentName="Agent"
        latest={false}
      />
    </TooltipProvider>,
    guard.rootOptions,
  )
  fireEvent.click(document.querySelector('.ui-tcc-group__head')!)
}

describe('a long opened run', () => {
  it('draws the steps near the view and both ends', () => {
    openRun()
    // A window of 768 px and half of it again reach into the third block.
    expect(blocks()).toBe('###......#')
  })

  it('draws the steps beside the focus before the next key', () => {
    openRun()
    const last = document.querySelector<HTMLElement>(`[data-entry-id="t${STEPS - 1}"] button`)
    act(() => last!.focus())
    expect(blocks()).toBe('###.....##')
  })

  it('draws the steps a selection runs over', () => {
    openRun()
    act(() => {
      document.getSelection()!.selectAllChildren(document.body)
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(blocks()).toBe('#'.repeat(10))
  })
})
