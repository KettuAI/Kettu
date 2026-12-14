// DOM attribute synchronization for chunked Markdown replies (markdown-impl.tsx): keeps
// containment (`data-chunk-contain`) and trailing-chunk marking (`data-chunk-last`) updated
// directly on chunk elements without triggering React re-renders on settled chunks.

export const MARKDOWN_CHUNK_CONTAIN_ATTR = 'data-chunk-contain'
export const MARKDOWN_CHUNK_LAST_ATTR = 'data-chunk-last'
export const MARKDOWN_DISPLAY_MATH_ATTR = 'data-has-display-math'

/** Minimal DOM-element surface used to synchronize Markdown chunk attributes. */
export interface MarkdownChunkElement {
  hasAttribute(name: string): boolean
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
}

/**
 * Updates `data-chunk-contain` and `data-chunk-last` across the ordered `.markdown-chunk` elements:
 * - Chunks before `containCutoff` without `data-has-display-math` opt into `content-visibility: auto`.
 * - Only the trailing chunk carries `data-chunk-last`, replacing structural `:last-child` and
 *   `@container style(--markdown-last-block: 1)` queries so settled chunks never retain container
 *   query evaluators or restyle when new chunks append.
 */
export function syncMarkdownChunkAttributes(
  chunks: ArrayLike<MarkdownChunkElement>,
  containCutoff: number,
): void {
  const lastIndex = chunks.length - 1
  for (let i = 0; i < chunks.length; i++) {
    const el = chunks[i]!
    const shouldContain = i < containCutoff && !el.hasAttribute(MARKDOWN_DISPLAY_MATH_ATTR)
    if (shouldContain) {
      if (!el.hasAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR)) {
        el.setAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR, '')
      }
    } else if (el.hasAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR)) {
      el.removeAttribute(MARKDOWN_CHUNK_CONTAIN_ATTR)
    }

    const isLast = i === lastIndex
    if (isLast) {
      if (!el.hasAttribute(MARKDOWN_CHUNK_LAST_ATTR)) {
        el.setAttribute(MARKDOWN_CHUNK_LAST_ATTR, '')
      }
    } else if (el.hasAttribute(MARKDOWN_CHUNK_LAST_ATTR)) {
      el.removeAttribute(MARKDOWN_CHUNK_LAST_ATTR)
    }
  }
}
