// Undo belongs to the draft it was typed in: another project's, host's or Bot's draft in the same box
// must not take in what the last one held, since the box saves what it shows.
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { isolateHistory } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearDraft,
  newSessionDraftId,
  readDraft,
  writeDraft,
} from '@renderer/features/session/composer/drafts'
import { ComposerEditor } from '@renderer/features/session/composer/editor'
import { usePromptBox } from '@renderer/features/session/composer/use-prompt-box'
import { transferNewSessionDraft } from '@renderer/features/session/new-session/draft-transfer'

// As in the other composer tests: the editor must not hear of its own update.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())

const HOST = 'b'.repeat(32)
const A = newSessionDraftId({ projectPath: '/code/a' })
const B = newSessionDraftId({ projectPath: '/code/b' })
const ON_HOST = newSessionDraftId({ noProject: true, hostId: HOST })
const OF_BOT = newSessionDraftId({ botId: 'release-bot' })

const noop = (): void => {}
const no = (): boolean => false
const CHIPS = {} as never
const SIZE = { minHeight: '40px', padding: '0' }

function Box({ draft }: { draft: string }) {
  const { editor, source, changed } = usePromptBox({
    draft,
    sessionId: null,
    projectPath: null,
    hostId: null,
    disabled: false,
  })
  return (
    <ComposerEditor
      ref={editor}
      initialText={source.text}
      label="Message"
      placeholder=""
      disabled={false}
      chipContext={CHIPS}
      size={SIZE}
      popover={null}
      onChange={changed}
      onCaret={noop}
      onKeyDown={no}
      onUndo={no}
      onPaste={no}
      onFocus={noop}
      onBlur={noop}
      onCompositionStart={noop}
      onCompositionEnd={noop}
    />
  )
}

const view = (): EditorView =>
  EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
const text = (): string => view().state.doc.toString()

function type(typed: string): void {
  act(() => {
    const at = view().state.selection.main.head
    view().dispatch({
      changes: { from: at, insert: typed },
      selection: { anchor: at + typed.length },
      userEvent: 'input.type',
    })
  })
}

// CodeMirror reads the platform's modifier from the page's own `navigator`.
const MAC = /Mac/.test(navigator.platform)
const undo = () =>
  fireEvent.keyDown(view().contentDOM, {
    key: 'z',
    keyCode: 90,
    ...(MAC ? { metaKey: true } : { ctrlKey: true }),
  })
const redo = () =>
  fireEvent.keyDown(
    view().contentDOM,
    MAC
      ? { key: 'Z', keyCode: 90, metaKey: true, shiftKey: true }
      : { key: 'y', keyCode: 89, ctrlKey: true },
  )

beforeEach(() => {
  const api = window.kettu as unknown as Record<string, unknown>
  api.agents = { request: () => new Promise(() => {}) }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  for (const draft of [A, B, ON_HOST, OF_BOT]) clearDraft(draft)
})

describe('undo after the box shows another draft (#10627)', () => {
  it.each([
    ['project', B],
    ['host', ON_HOST],
    ['Bot', OF_BOT],
  ])('leaves the draft of another %s as it is', (_name, other) => {
    for (const own of ['', 'its own text', 'written in A']) {
      writeDraft(other, own)
      const box = render(<Box draft={A} />)
      type('written in A')
      box.rerender(<Box draft={other} />)
      expect(text()).toBe(own)
      undo()
      redo()
      expect(text()).toBe(own)
      expect(readDraft(other)).toBe(own)
      expect(readDraft(A)).toBe('written in A')

      type('!')
      for (let i = 0; i < 3; i++) undo()
      expect(text()).toBe(own)
      expect(readDraft(other)).toBe(own)
      cleanup()
      clearDraft(A)
    }
  })

  it('does not bring back what was deleted before two empty drafts changed places', () => {
    const box = render(<Box draft={A} />)
    type('written in A')
    act(() =>
      view().dispatch({
        changes: { from: 0, to: view().state.doc.length },
        annotations: isolateHistory.of('full'),
      }),
    )
    box.rerender(<Box draft={B} />)
    undo()
    expect(text()).toBe('')
    expect(readDraft(B)).toBe('')
  })

  it('goes on when the text is taken along to the new target', () => {
    const box = render(<Box draft={A} />)
    type('taken along')
    transferNewSessionDraft({
      fromDraftKey: A,
      fromHostId: null,
      toDraftKey: B,
      toHostId: null,
      liveText: text(),
    })
    box.rerender(<Box draft={B} />)
    expect(text()).toBe('taken along')
    undo()
    expect(text()).toBe('')
    redo()
    expect(text()).toBe('taken along')
    expect(readDraft(B)).toBe('taken along')
  })
})
