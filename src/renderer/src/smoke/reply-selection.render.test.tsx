import { useRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ReplyToSelection } from '@renderer/features/session/reply-selection'
import { useSelectedText } from '@renderer/features/session/use-selected-text'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

const SESSION = 'selection-session'

const css = Object.assign(Object.create(CSS), { highlights: new Map() })
Object.defineProperty(globalThis, 'CSS', { value: css, configurable: true })
Object.assign(globalThis, { Highlight: class {} })

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  MotionGlobalConfig.skipAnimations = true
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
})

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  cleanup()
  document.body.replaceChildren()
  guard.restore()
  MotionGlobalConfig.skipAnimations = false
})

function mountSelection(): { thread: HTMLDivElement; message: HTMLElement; blank: HTMLDivElement } {
  const thread = document.createElement('div')
  thread.tabIndex = 0
  thread.innerHTML =
    '<div data-agent-message data-entry-id="reply">The upload retries twice before stopping.</div>'
  const blank = document.createElement('div')
  blank.style.userSelect = 'none'
  document.body.append(thread, blank)
  render(
    <TooltipProvider>
      <ReplyToSelection
        sessionId={SESSION}
        agentName="Agent"
        content={{ current: thread }}
        viewport={{ current: thread }}
        commenting
      />
    </TooltipProvider>,
  )
  vi.spyOn(thread, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -10, 400, 400))
  return { thread, message: thread.firstElementChild as HTMLElement, blank }
}

function selectMessage(message: HTMLElement): void {
  const range = document.createRange()
  range.selectNodeContents(message)
  const selection = document.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

function selectWord(message: HTMLElement): void {
  const text = message.firstChild!
  document.getSelection()!.setBaseAndExtent(text, 4, text, 10)
  document.dispatchEvent(new Event('selectionchange'))
}

async function nextFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  })
}

describe('ReplyToSelection quote and reply popover timing', () => {
  it('opens when a double-click selects a word just after pointerup (#13648)', async () => {
    const { message } = mountSelection()
    fireEvent.pointerUp(message)
    act(() => selectWord(message))
    await nextFrame()

    expect(screen.getByRole('button', { name: 'Quote' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }))
    expect(screen.getByLabelText('Quoted text').textContent).toBe('upload')
  })

  it('re-opens when dblclick settles after the pointerup frame (#13648)', async () => {
    const { message } = mountSelection()
    fireEvent.pointerUp(message)
    await nextFrame()
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()

    act(() => {
      selectWord(message)
      message.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    await nextFrame()

    expect(screen.getByRole('button', { name: 'Quote' })).toBeTruthy()
  })

  it('keeps the popover open as a word expands to the whole message (#13648)', async () => {
    const { message } = mountSelection()
    selectWord(message)
    fireEvent.pointerUp(message)
    const reply = screen.getByRole('button', { name: 'Reply' })

    act(() => {
      document.getSelection()!.selectAllChildren(message)
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(reply.closest('[data-slot="popover-content"][data-open]')).toBeTruthy()
    await nextFrame()
    expect(screen.getByRole('button', { name: 'Reply' })).toBe(reply)
    fireEvent.click(reply)
    expect(screen.getByLabelText('Quoted text').textContent).toBe(message.textContent)
  })

  it('honors Escape between a late selection change and the pending frame', async () => {
    const { message } = mountSelection()
    fireEvent.pointerUp(message)
    act(() => selectWord(message))
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.keyUp(document, { key: 'Escape' })
    await nextFrame()
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
  })

  it('stays closed when a click collapses the selection after pointerup', async () => {
    const { message } = mountSelection()
    selectWord(message)
    fireEvent.pointerUp(message)
    act(() => {
      document.getSelection()!.collapse(message.firstChild, 4)
      document.dispatchEvent(new Event('selectionchange'))
    })
    await nextFrame()
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
  })

  it('stays open on a late same-text selectionchange after pointerup (#10985)', async () => {
    const { message } = mountSelection()
    selectMessage(message)

    // Capture any rAF scheduled on pointerup and fire a late selectionchange with the exact same
    // text right after the frame callback runs (before passive effects flush passageRef).
    const queued: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queued.push(cb)
      return queued.length
    })
    try {
      act(() => {
        document.dispatchEvent(new Event('pointerup', { bubbles: true }))
        for (const cb of queued.splice(0)) cb(performance.now())
        document.dispatchEvent(new Event('selectionchange'))
      })
    } finally {
      rafSpy.mockRestore()
    }

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Quote' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Reply' })).toBeTruthy()
    })
  })

  it('closes on Escape and stays closed until the selection changes', async () => {
    const { message } = mountSelection()
    selectMessage(message)
    fireEvent.pointerUp(document)
    await screen.findByRole('button', { name: 'Reply' })

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull())

    // Same selection remains dismissed on a subsequent pointerup or selectionchange.
    fireEvent.pointerUp(document)
    act(() => {
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()

    // Clearing the selection resets dismissed state so selecting again opens it.
    act(() => {
      document.getSelection()?.removeAllRanges()
      document.dispatchEvent(new Event('selectionchange'))
    })
    selectMessage(message)
    fireEvent.pointerUp(document)
    await screen.findByRole('button', { name: 'Reply' })
  })

  it('closes when the selection is cleared', async () => {
    const { message } = mountSelection()
    selectMessage(message)
    fireEvent.pointerUp(document)
    await screen.findByRole('button', { name: 'Reply' })

    act(() => {
      document.getSelection()?.removeAllRanges()
      document.dispatchEvent(new Event('selectionchange'))
    })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull())
  })

  it('closes and clears selection when clicking non-selectable blank space', async () => {
    const { message, blank } = mountSelection()
    selectMessage(message)
    fireEvent.pointerUp(document)
    await screen.findByRole('button', { name: 'Reply' })

    fireEvent.pointerDown(blank, { button: 0, pointerType: 'mouse' })
    fireEvent.mouseDown(blank, { button: 0 })
    fireEvent.pointerUp(blank, { button: 0, pointerType: 'mouse' })
    fireEvent.mouseUp(blank, { button: 0 })
    fireEvent.click(blank)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull())
    expect(document.getSelection()?.toString().trim() ?? '').toBe('')
  })

  it('skips selection scans and rAF scheduling when typing with a collapsed selection outside the thread', () => {
    mountSelection()
    const input = document.createElement('textarea')
    document.body.append(input)
    input.focus()

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    try {
      act(() => {
        fireEvent.keyUp(input, { key: 'a' })
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(rafSpy).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull()
    } finally {
      rafSpy.mockRestore()
    }
  })

  it('useSelectedText skips selection reads when idle and stays accurate through direct collapse and DOM mutation', () => {
    function Probe({ tick }: { tick: number }) {
      const ref = useRef<HTMLDivElement>(null)
      const selected = useSelectedText(ref)
      return (
        <div>
          <div ref={ref} data-testid="vp" data-selected={selected ? 'yes' : 'no'} data-tick={tick}>
            <span data-testid="head">Prefix text </span>
            <span data-testid="tail">Streaming block</span>
          </div>
          <div data-testid="out">Outside thread text</div>
        </div>
      )
    }

    const { rerender, unmount } = render(<Probe tick={0} />)
    const vp = screen.getByTestId('vp')
    const head = screen.getByTestId('head')
    const tail = screen.getByTestId('tail')
    const out = screen.getByTestId('out')
    expect(vp.dataset.selected).toBe('no')

    // Repeated rerenders with no selection must not touch document.getSelection().
    const getSelectionSpy = vi.spyOn(document, 'getSelection')
    try {
      rerender(<Probe tick={1} />)
      rerender(<Probe tick={2} />)
      rerender(<Probe tick={3} />)
      expect(getSelectionSpy).not.toHaveBeenCalled()
      expect(vp.dataset.selected).toBe('no')

      // Repeated collapsed caret events do not wake snapshots or cause extra reads.
      const collapsed = document.createRange()
      collapsed.setStart(out.firstChild!, 2)
      collapsed.collapse(true)
      act(() => {
        const sel = document.getSelection()!
        sel.removeAllRanges()
        sel.addRange(collapsed)
        getSelectionSpy.mockClear()
        document.dispatchEvent(new Event('selectionchange'))
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(getSelectionSpy).toHaveBeenCalledTimes(2)
      expect(vp.dataset.selected).toBe('no')

      // Selecting text inside viewport updates snapshot to yes, then direct collapse flips yes -> no.
      const insideRange = document.createRange()
      insideRange.setStart(head.firstChild!, 0)
      insideRange.setEnd(head.firstChild!, 6)
      act(() => {
        const sel = document.getSelection()!
        sel.removeAllRanges()
        sel.addRange(insideRange)
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(vp.dataset.selected).toBe('yes')

      act(() => {
        document.getSelection()?.removeAllRanges()
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(vp.dataset.selected).toBe('no')

      // After collapsing, rerenders return to zero document.getSelection() queries.
      getSelectionSpy.mockClear()
      rerender(<Probe tick={4} />)
      rerender(<Probe tick={5} />)
      expect(getSelectionSpy).not.toHaveBeenCalled()

      // Active selection revalidates against live selection when DOM mutation collapses or retargets without selectionchange.
      const liveRange = document.createRange()
      liveRange.setStart(tail.firstChild!, 0)
      liveRange.setEnd(tail.firstChild!, 9)
      act(() => {
        const sel = document.getSelection()!
        sel.removeAllRanges()
        sel.addRange(liveRange)
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(vp.dataset.selected).toBe('yes')

      // Simulate Chromium detaching the anchor subtree and retargeting the live anchor inside vp without selectionchange.
      tail.remove()
      const retargeted = { isCollapsed: false, anchorNode: head.firstChild } as unknown as Selection
      getSelectionSpy.mockReturnValue(retargeted)
      rerender(<Probe tick={6} />)
      expect(vp.dataset.selected).toBe('yes')

      // Simulate DOM mutation collapsing the live selection without firing selectionchange.
      const silentlyCollapsed = {
        isCollapsed: true,
        anchorNode: head.firstChild,
      } as unknown as Selection
      getSelectionSpy.mockReturnValue(silentlyCollapsed)
      rerender(<Probe tick={7} />)
      expect(vp.dataset.selected).toBe('no')

      // Unmounting the last subscriber removes the document listener and clears cached state.
      getSelectionSpy.mockRestore()
      unmount()
      const afterUnmountSpy = vi.spyOn(document, 'getSelection')
      try {
        document.dispatchEvent(new Event('selectionchange'))
        expect(afterUnmountSpy).not.toHaveBeenCalled()
      } finally {
        afterUnmountSpy.mockRestore()
      }
    } finally {
      getSelectionSpy.mockRestore()
    }
  })

  it('useSelectedText coordinates multiple viewports, partial unmounts, and pre-existing selections', () => {
    function Pane({ id }: { id: string }) {
      const ref = useRef<HTMLDivElement>(null)
      const selected = useSelectedText(ref)
      return (
        <div ref={ref} data-testid={id} data-selected={selected ? 'yes' : 'no'}>
          Text in {id}
        </div>
      )
    }

    const { rerender, unmount } = render(
      <div>
        <Pane key="pane-a" id="pane-a" />
        <Pane key="pane-b" id="pane-b" />
      </div>,
    )
    const paneA = screen.getByTestId('pane-a')
    const paneB = screen.getByTestId('pane-b')
    expect(paneA.dataset.selected).toBe('no')
    expect(paneB.dataset.selected).toBe('no')

    // Selecting in pane A activates only pane A.
    const rangeA = document.createRange()
    rangeA.setStart(paneA.firstChild!, 0)
    rangeA.setEnd(paneA.firstChild!, 4)
    act(() => {
      const sel = document.getSelection()!
      sel.removeAllRanges()
      sel.addRange(rangeA)
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(paneA.dataset.selected).toBe('yes')
    expect(paneB.dataset.selected).toBe('no')

    // Moving selection directly from pane A to pane B without an intermediate collapse updates both panes.
    act(() => {
      const node = paneB.firstChild!
      document.getSelection()!.setBaseAndExtent(node, 0, node, 4)
    })
    expect(paneA.dataset.selected).toBe('no')
    expect(paneB.dataset.selected).toBe('yes')

    // Unmounting pane A while pane B stays mounted keeps pane B subscribed through collapse.
    rerender(
      <div>
        <Pane key="pane-b" id="pane-b" />
      </div>,
    )
    expect(screen.getByTestId('pane-b').dataset.selected).toBe('yes')
    act(() => {
      document.getSelection()?.removeAllRanges()
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(screen.getByTestId('pane-b').dataset.selected).toBe('no')
    unmount()

    // Mounting fresh when a selection already exists syncs it on initial subscription.
    const existing = document.createElement('div')
    existing.textContent = 'Pre-selected text'
    document.body.append(existing)
    const range = document.createRange()
    range.setStart(existing.firstChild!, 0)
    range.setEnd(existing.firstChild!, 12)
    const sel = document.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)

    function ExistingProbe() {
      const ref = useRef<HTMLDivElement | null>(existing)
      const selected = useSelectedText(ref)
      return <span data-testid="state">{selected ? 'yes' : 'no'}</span>
    }

    const existingRender = render(<ExistingProbe />)
    try {
      expect(screen.getByTestId('state').textContent).toBe('yes')
    } finally {
      existingRender.unmount()
      document.getSelection()?.removeAllRanges()
      existing.remove()
    }
  })
})
