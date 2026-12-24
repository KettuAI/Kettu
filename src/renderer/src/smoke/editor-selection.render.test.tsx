import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { expect, it } from 'vitest'
import { editorTheme } from '@renderer/features/files/code-theme'
import { DEFAULT_CODE_THEMES } from '@renderer/features/session/markdown/code-themes'

it('tells an editor with text selected, whose edited line then has no color', async () => {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: 'const a = 1\nconst b = 2\n',
      extensions: [
        basicSetup,
        EditorState.allowMultipleSelections.of(true),
        await editorTheme(DEFAULT_CODE_THEMES.dark, true),
      ],
    }),
  })
  const selecting = () => view.dom.classList.contains('cm-selecting')
  try {
    expect(selecting()).toBe(false)
    view.dispatch({ selection: EditorSelection.range(6, 11) })
    expect(selecting()).toBe(true)
    // One of several carets selects.
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(3), EditorSelection.range(14, 18)]),
    })
    expect(selecting()).toBe(true)
    view.dispatch({ selection: EditorSelection.cursor(3) })
    expect(selecting()).toBe(false)
  } finally {
    view.destroy()
  }
})
