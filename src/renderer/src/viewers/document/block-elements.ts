// The elements of the editor's top-level nodes. The page also holds elements that are no node, such
// as a diagram drawn under its source, so a node is found by its position and never by counting.

import type { EditorView } from '@tiptap/pm/view'

/** The element of the top-level node at `index`. */
export function blockElement(view: EditorView, index: number): HTMLElement | null {
  const { doc } = view.state
  if (index >= doc.childCount) return null
  let pos = 0
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize
  return elementAt(view, pos)
}

/** What is seen of each top-level node: a hidden source gives way to the picture drawn after it. */
export function shownBlockElements(view: EditorView): (HTMLElement | null)[] {
  const elements: (HTMLElement | null)[] = []
  view.state.doc.forEach((_node, pos) => {
    const element = elementAt(view, pos)
    const drawn = element?.hasAttribute('data-source-hidden') ? element.nextElementSibling : null
    elements.push(drawn instanceof HTMLElement ? drawn : element)
  })
  return elements
}

function elementAt(view: EditorView, pos: number): HTMLElement | null {
  const dom = view.nodeDOM(pos)
  return dom instanceof HTMLElement ? dom : null
}
