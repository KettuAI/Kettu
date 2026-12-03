// What the window's tools, the `/` menu and the keys do to the document, and where the caret is
// for the window's tools to show.

import type { Editor } from '@tiptap/core'
import type { DocBlock, DocCommand, DocMark } from '@shared/artifact-runtime/document-sheet'

/** What a command needs of the page beyond the editor: a field to type a link or a formula in. */
export interface CommandUi {
  link: () => void
  maths: (pos: number) => void
}

const DIAGRAM = 'flowchart LR\n  A[Start] --> B[Finish]'

export function runCommand(editor: Editor, command: DocCommand, ui: CommandUi): void {
  const chain = editor.chain().focus()
  switch (command) {
    case 'paragraph':
      chain.clearNodes().run()
      return
    case 'heading1':
    case 'heading2':
    case 'heading3':
      chain.setHeading({ level: Number(command.slice(-1)) as 1 | 2 | 3 }).run()
      return
    case 'quote':
      chain.toggleBlockquote().run()
      return
    case 'codeBlock':
      chain.toggleCodeBlock().run()
      return
    case 'bulletList':
      chain.toggleBulletList().run()
      return
    case 'orderedList':
      chain.toggleOrderedList().run()
      return
    case 'taskList':
      chain.toggleTaskList().run()
      return
    case 'table':
      chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
      return
    case 'rule':
      chain.setHorizontalRule().run()
      return
    case 'callout':
      chain.wrapIn('callout', { kind: 'note', title: '' }).run()
      return
    case 'math': {
      const at = editor.state.selection.from
      chain.insertBlockMath({ latex: 'x', pos: at }).run()
      // The formula lands at the caret's block; its field opens on it.
      let found = -1
      editor.state.doc.nodesBetween(
        Math.max(0, at - 1),
        editor.state.doc.content.size,
        (node, pos) => {
          if (found < 0 && node.type.name === 'blockMath') found = pos
          return found < 0
        },
      )
      if (found >= 0) ui.maths(found)
      return
    }
    case 'diagram':
      chain
        .insertContent({
          type: 'codeBlock',
          attrs: { language: 'mermaid' },
          content: [{ type: 'text', text: DIAGRAM }],
        })
        .run()
      return
    case 'bold':
      chain.toggleBold().run()
      return
    case 'italic':
      chain.toggleItalic().run()
      return
    case 'strike':
      chain.toggleStrike().run()
      return
    case 'code':
      chain.toggleCode().run()
      return
    case 'link':
      ui.link()
      return
  }
}

/** The kind of block the caret is in, as the window's Text menu names it. */
export function caretBlock(editor: Editor): DocBlock {
  if (editor.isActive('table')) return 'table'
  if (editor.isActive('taskList')) return 'taskList'
  if (editor.isActive('bulletList')) return 'bulletList'
  if (editor.isActive('orderedList')) return 'orderedList'
  if (editor.isActive('callout')) return 'callout'
  if (editor.isActive('blockquote')) return 'quote'
  if (editor.isActive('codeBlock')) return 'codeBlock'
  for (const level of [1, 2, 3] as const) {
    if (editor.isActive('heading', { level })) return `heading${level}`
  }
  if (editor.isActive('heading')) return 'heading'
  return editor.isActive('paragraph') ? 'paragraph' : 'other'
}

export function caretMarks(editor: Editor): DocMark[] {
  return (['bold', 'italic', 'strike', 'code', 'link'] as const).filter((mark) =>
    editor.isActive(mark),
  )
}
