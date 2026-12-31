import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ReplyToSelection } from '@renderer/features/session/reply-selection'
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
})
