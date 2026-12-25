// Shared comment-surface context passed from ArtifactViewer to all six viewer kinds so every
// surface renders unified 7-state pins, Resolved-tab pins, hover sync, drag-to-repin, and
// area/frame comment drafts without verbose prop threading.

import { createContext, useContext } from 'react'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import type { CanvasDoc } from '@shared/canvas-doc'
import type { ActiveThreadAgent } from './use-agent-work'
import type { ArtifactEditor } from './editor'
import {
  canInlineBookThread,
  canInlineDeckThread,
  canInlineDiagramThread,
  canInlineDocThread,
} from './comment-threads'
import type { ShownVersion } from './use-artifact'
import type { ToolContent } from './viewer-tools'
import { canvasContent } from './viewer-tools'

export interface ViewportBox {
  left: number
  top: number
  right: number
  bottom: number
}

export interface CommentSurfaceValue {
  /** Thread ids currently being edited by an agent (for spinning orange ring). */
  activeThreadIds: ReadonlySet<string>
  /** Agent currently working on a thread id (for the orange name flag beside its pin). */
  activeThreadAgents: ReadonlyMap<string, ActiveThreadAgent>
  /** Draft thread ids currently excluded ("held back") in the send popover. */
  heldIds: ReadonlySet<string>
  /** True when the Comments card is on the Resolved tab (surfaces show resolved pins). */
  showResolved: boolean
  /** True when the batch send popover is open (suppresses hover peeks on pins). */
  sendOpen: boolean
  /** True when dragging pins to repin is allowed on this host & version. */
  canRepin: boolean
  /** Repins a thread to a new anchor; returns true if accepted. */
  repin: (threadId: string, anchor: CommentAnchor) => Promise<boolean>
  /** Shows the brief bounce-back toast when a dragged pin is dropped off any valid target. */
  warnNowhereToPin: () => void
  /** Thread id currently hovered in the right card or send popover. */
  hoveredThreadId: string | null
  /** Reports pointer hover over a pin on the surface. */
  onHoverThread: (threadId: string | null) => void
  /** All threads on this artifact. */
  threads: readonly CommentThread[] | null
  /** Currently open / selected thread id. */
  activeThreadId: string | null
  /** Active unsent comment draft anchor (keeps area outline visible while writing). */
  draftAnchor: CommentAnchor | null
  /** Whether comment pins should be visible on content right now. */
  pinsVisible: boolean
  /** Opens a thread popover (or reveals it inline). */
  focusThread: (thread: CommentThread) => void
  /** Opens a new comment draft anchored at `anchor` beside `at`. */
  openDraft: (anchor: CommentAnchor, at: ViewportBox | null) => void
  /** Registers the canvas overview reveal handler so clicking or walking never opens a frame. */
  registerCanvasReveal: (
    fn: ((thread: CommentThread) => Promise<ViewportBox | null>) | null,
  ) => void
  /** Registers a viewer's home-position capture/restore pair for returning after a review walk. */
  registerWalkHome: (
    handler: { capture: () => unknown; restore: (snapshot: unknown) => void } | null,
  ) => void
  /** Cancels returning to the pre-walk position once the user manually moves the view. */
  cancelWalkHome: () => void
}

const NO_COMMENT_SURFACE: CommentSurfaceValue = {
  activeThreadIds: new Set(),
  activeThreadAgents: new Map(),
  heldIds: new Set(),
  showResolved: false,
  sendOpen: false,
  canRepin: false,
  repin: async () => false,
  warnNowhereToPin: () => {},
  hoveredThreadId: null,
  onHoverThread: () => {},
  threads: null,
  activeThreadId: null,
  draftAnchor: null,
  pinsVisible: false,
  focusThread: () => {},
  openDraft: () => {},
  registerCanvasReveal: () => {},
  registerWalkHome: () => {},
  cancelWalkHome: () => {},
}

export const CommentSurfaceContext = createContext<CommentSurfaceValue>(NO_COMMENT_SURFACE)

export function useCommentSurface(): CommentSurfaceValue {
  return useContext(CommentSurfaceContext)
}

/** Builds the `ToolContent` reveal adapter for any of the six artifact viewer kinds. */
export function viewerToolContent(input: {
  id: string
  doc: CanvasDoc | null
  shown: ShownVersion | null
  panel: string
  editor: ArtifactEditor | null
  focusLegacy: (index: number) => void
  revealCanvasThread?: (thread: CommentThread) => Promise<ViewportBox | null>
  isDocument: boolean
  isDeck: boolean
  isBook: boolean
  isDiagram: boolean
  latest: boolean
  commentsShown: boolean
  deckSlides: number
  isResolvedTab: () => boolean
  focusInline: (threadId: string) => void
}): ToolContent {
  if (input.shown?.canvas) {
    return canvasContent({
      id: input.id,
      doc: input.doc,
      shown: input.shown,
      panel: input.panel,
      editor: input.editor,
      focusLegacy: input.focusLegacy,
      revealCanvasThread: input.revealCanvasThread,
    })
  }
  if (input.isDocument) {
    return {
      reveal: (thread) => {
        if (
          !canInlineDocThread(thread, {
            latest: input.latest,
            commentsOpen: input.commentsShown,
            showResolved: input.isResolvedTab(),
          })
        ) {
          return null
        }
        input.focusInline(thread.id)
        return 'inline'
      },
    }
  }
  if (input.isDeck) {
    return {
      reveal: (thread) => {
        if (
          !canInlineDeckThread(thread, {
            latest: input.latest,
            commentsOpen: input.commentsShown,
            slideCount: input.deckSlides,
            showResolved: input.isResolvedTab(),
          })
        ) {
          return null
        }
        input.focusInline(thread.id)
        return 'inline'
      },
    }
  }
  if (input.isBook) {
    return {
      reveal: (thread) => {
        if (
          !canInlineBookThread(thread, {
            latest: input.latest,
            commentsOpen: input.commentsShown,
            showResolved: input.isResolvedTab(),
          })
        ) {
          return null
        }
        input.focusInline(thread.id)
        return 'inline'
      },
    }
  }
  if (input.isDiagram) {
    return {
      reveal: (thread) => {
        if (
          !canInlineDiagramThread(thread, {
            latest: input.latest,
            commentsOpen: input.commentsShown,
            showResolved: input.isResolvedTab(),
          })
        ) {
          return null
        }
        input.focusInline(thread.id)
        return 'inline'
      },
    }
  }
  return {
    reveal: (thread) =>
      !thread.anchor.missing && thread.anchor.offset !== null && input.editor
        ? input.editor.revealPin(null, thread.anchor.offset)
        : null,
  }
}
