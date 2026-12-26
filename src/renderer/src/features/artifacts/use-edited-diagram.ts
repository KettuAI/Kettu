import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import type { Diagram } from '@shared/diagram/format'
import { nextPageId } from '@shared/diagram/ops'
import { setViewerState } from '@renderer/stores/artifact-viewer'
import { pageIndexOf, type ReadDiagram } from './use-diagram'
import { useDiagramEditor, type DiagramEditorState } from './use-diagram-editor'

export interface EditedDiagram {
  editor: DiagramEditorState | null
  /** The diagram with the edits no version has yet; null until it is read. */
  diagram: Diagram | null
  /** The place of the page shown, from 0. */
  page: number
  pages: number
  pageId: string | null
  /** Adds an empty page after the last one and goes to it. */
  addPage: () => void
}

/** The diagram a viewer shows, its page `shownPage`, and what edits it while `editable`. */
export function useEditedDiagram(
  id: string,
  read: ReadDiagram | null,
  shownPage: string | null,
  editable: boolean,
): EditedDiagram {
  const { t } = useTranslation('artifacts')
  const editor = useDiagramEditor(id, read, editable)
  const diagram = editor?.diagram ?? null
  const page = diagram ? pageIndexOf(diagram, shownPage) : 0
  const addPage = useCallback(() => {
    if (!editor) return
    const before = editor.getLatest()
    const pageId = nextPageId(before)
    const name = t('diagram.edit.newPageName', { number: before.pages.length + 1 })
    const pages = [...before.pages, { id: pageId, name, nodes: [], edges: [] }]
    editor.commit({ ...before, pages }, { pageId, before })
    setViewerState(id, { page: pageId })
  }, [editor, id, t])
  return {
    editor,
    diagram,
    page,
    pages: diagram?.pages.length ?? 0,
    pageId: diagram?.pages[page]?.id ?? null,
    addPage,
  }
}
