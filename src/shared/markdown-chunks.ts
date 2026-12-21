// DOM attribute synchronization for chunked Markdown replies (markdown-impl.tsx): keeps
// containment (`data-chunk-contain`) and trailing-chunk marking (`data-chunk-last`) updated
// directly on chunk elements without triggering React re-renders on settled chunks.

export const MARKDOWN_CHUNK_CONTAIN_ATTR = 'data-chunk-contain'
export const MARKDOWN_CHUNK_LAST_ATTR = 'data-chunk-last'
export const MARKDOWN_DISPLAY_MATH_ATTR = 'data-has-display-math'

/** Minimum chunks before streaming upper chunks opt into `content-visibility: auto`. */
export const MIN_STREAMING_CONTAINED_CHUNKS = 4

/** Trailing chunks kept `content-visibility: visible` while streaming so the live tail never flips. */
export const UNCONTAINED_STREAMING_TAIL_CHUNKS = 2

/** Minimum chunks before settled multi-chunk Markdown opts every chunk into `content-visibility: auto`. */
export const MIN_SETTLED_CONTAINED_CHUNKS = 2

/**
 * Resolves how many leading `.markdown-chunk` elements should opt into `content-visibility: auto`:
 * - While streaming (`live`), keeps the trailing tail uncontained once the message has at least
 *   `MIN_STREAMING_CONTAINED_CHUNKS` chunks so active growth never toggles containment.
 * - Once settled (`!live`), contains every chunk of any multi-chunk document so off-screen chunks
 *   (including trailing chunks of long thinking blocks) skip layout and paint.
 */
export function resolveMarkdownContainCutoff(chunkCount: number, live: boolean): number {
  if (!Number.isFinite(chunkCount) || chunkCount <= 0) return 0
  if (live) {
    return chunkCount >= MIN_STREAMING_CONTAINED_CHUNKS
      ? chunkCount - UNCONTAINED_STREAMING_TAIL_CHUNKS
      : 0
  }
  return chunkCount >= MIN_SETTLED_CONTAINED_CHUNKS ? chunkCount : 0
}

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
