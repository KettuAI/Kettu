import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onAppEvent, type AppEvent } from '@renderer/app/events'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { PassageActions } from '@renderer/features/files/passage-actions'
import { ReplyToSelection } from '@renderer/features/session/reply-selection'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import { mountGuard, seedStores, settle } from './fixtures'

const SESSION = 'focus-session'

// happy-dom has no custom highlights, which mark the words while the box is open.
const css = Object.assign(Object.create(CSS), { highlights: new Map() })
Object.defineProperty(globalThis, 'CSS', { value: css, configurable: true })
Object.assign(globalThis, { Highlight: class {} })

let guard: ReturnType<typeof mountGuard>
let heard: AppEvent[]
let stop: () => void

beforeEach(async () => {
  MotionGlobalConfig.skipAnimations = true
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
  heard = []
  stop = onAppEvent((event) => heard.push(event))
})

afterEach(() => {
  stop()
  document.getSelection()?.removeAllRanges()
  cleanup()
  document.body.replaceChildren()
  guard.restore()
  MotionGlobalConfig.skipAnimations = false
})

const composerFocus = () => heard.filter((event) => event.kind === 'focus-composer')

/** Selects a reply's words with the focus on `from`, and opens the comment box on them. */
async function writeComment(
  from: 'thread' | 'button',
  sendKey: 'enter' | 'mod-enter',
): Promise<HTMLElement> {
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, general: { ...s.settings.general, sendKey } },
  }))
  const thread = document.createElement('div')
  thread.tabIndex = 0
  thread.innerHTML = '<div data-agent-message data-entry-id="reply">The upload retries twice.</div>'
  const button = document.createElement('button')
  document.body.append(thread, button)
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
  ;(from === 'thread' ? thread : button).focus()
  const range = document.createRange()
  range.selectNodeContents(thread.firstElementChild!)
  document.getSelection()!.removeAllRanges()
  document.getSelection()!.addRange(range)
  fireEvent.pointerUp(document)
  fireEvent.click(await screen.findByRole('button', { name: 'Reply' }))
  const box = await screen.findByRole('textbox')
  act(() => box.focus())
  fireEvent.change(box, { target: { value: 'Why twice?' } })
  return button
}

describe('where the focus goes as a comment box closes', () => {
  it.each(['enter', 'mod-enter'] as const)(
    'goes to the composer from the thread, with %s to send',
    async (sendKey) => {
      await writeComment('thread', sendKey)
      fireEvent.keyDown(screen.getByRole('textbox'), {
        key: 'Enter',
        metaKey: sendKey === 'mod-enter' && window.kettu.platform === 'darwin',
        ctrlKey: sendKey === 'mod-enter' && window.kettu.platform !== 'darwin',
      })
      await waitFor(() =>
        expect(composerFocus()).toEqual([
          { kind: 'focus-composer', sessionId: SESSION, paneId: null },
        ]),
      )
    },
  )

  it('goes back to the button that had it', async () => {
    const button = await writeComment('button', 'enter')
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    await waitFor(() => expect(document.activeElement).toBe(button))
    expect(composerFocus()).toEqual([])
  })

  it('goes to the composer from a previewed file, and back to a button', () => {
    const outside = document.createElement('button')
    document.body.append(outside)
    const onClose = vi.fn()
    const card = (
      <div tabIndex={0} data-testid="page">
        <PassageActions
          path="notes/plan.md"
          passage={{ lines: null, text: 'Ship on Friday' }}
          at={{ x: 0, y: 40, width: 80, height: 20, range: null }}
          width={400}
          agent={null}
          canComment
          queued={false}
          onComment={async () => undefined}
          onAsk={() => undefined}
          onWriting={() => undefined}
          onClose={onClose}
        />
      </div>
    )
    const first = render(card)
    first.getByTestId('page').focus()
    fireEvent.click(first.getByRole('button', { name: 'Comment' }))
    fireEvent.click(first.getByRole('button', { name: 'Cancel' }))
    expect(composerFocus()).toHaveLength(1)
    first.unmount()

    const second = render(card)
    outside.focus()
    fireEvent.click(second.getByRole('button', { name: 'Comment' }))
    fireEvent.click(second.getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(outside)
    expect(composerFocus()).toHaveLength(1)
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
