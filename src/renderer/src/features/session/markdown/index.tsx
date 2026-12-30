import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { DiffHunk } from '@shared/thread'
import { cn } from '@renderer/lib/utils'
import { loadedMarkdown, loadMarkdown } from './preload'
import { DiffMount } from './diff-mount'

const MarkdownImpl = lazyPart(loadMarkdown)
const DiffImpl = lazyPart(() => import('./diff-impl'))

export interface MarkdownProps {
  markdown: string
  streaming?: boolean
  /** Stable lineage token from the thread store across pure `entry.appendText` updates. */
  textLineage?: symbol
  className?: string
  components?: import('streamdown').Components
  remarkPlugins?: import('streamdown').StreamdownProps['remarkPlugins']
  /** Whether single newlines render as hard breaks; defaults to true for session prose. */
  hardBreaks?: boolean
  /** Whether inline `<svg>` fencing and raw HTML tags are parsed; set false for untrusted Markdown. */
  rawHtml?: boolean
  /** Shows a finished text that is nothing but multi-line JSON as a `json` code block. */
  bareJson?: boolean
  /** Mounts long settled multi-chunk content progressively across frames (`'paused'` holds while hidden). */
  progressive?: boolean | 'paused'
  /** Draws only the parts of a long text near the view, as for an agent's reply. */
  windowed?: boolean
}

/** Streamdown, loaded the first time a session shows prose; until then the plain text. */
export function Markdown(props: MarkdownProps) {
  const Loaded = loadedMarkdown()
  // The loaded module's component is a singleton, so its identity never changes between renders.
  // eslint-disable-next-line react-hooks/static-components
  if (Loaded) return <Loaded {...props} />
  return (
    <PartBoundary
      fallback={
        <div
          className={cn(
            'markdown',
            props.hardBreaks !== false && 'whitespace-pre-wrap',
            props.className,
          )}
        >
          {props.markdown}
        </div>
      }
    >
      <MarkdownImpl {...props} />
    </PartBoundary>
  )
}

export interface DiffProps {
  path: string
  oldPath?: string | null
  oldText: string | null
  newText: string
  /** Precomputed git unified patch to render directly with faithful line numbers. */
  patch?: string
  /** 单 Hunk 内联时的 1-based 修改前起始行号（与 `newStart` 成对出现，与 `hunks` 互斥）。 */
  oldStart?: number
  /** 单 Hunk 内联时的 1-based 修改后起始行号（与 `oldStart` 成对出现，与 `hunks` 互斥）。 */
  newStart?: number
  /** 单 Hunk 内联时是否紧贴文件首行。 */
  atStart?: boolean
  /** 单 Hunk 内联时是否紧贴文件尾行。 */
  atEnd?: boolean
  /** 多 Hunk 结构化列表（`length >= 2`）；存在时优先按结构化 unified patch 渲染。 */
  hunks?: DiffHunk[]
  /** 归一化前修改前文件的总行数（可选）。 */
  oldLineCount?: number
  /** 归一化前修改后文件的总行数（可选）。 */
  newLineCount?: number
  /** How long lines behave; defaults to wrapping, as in a session reply. */
  overflow?: 'wrap' | 'scroll'
  /** Keeps the diff in a single unified column even inside a wide container. */
  layout?: 'auto' | 'unified'
  className?: string
}

/**
 * One file's change, highlighted off the main thread: unified, or side by side when that was chosen
 * and there is room.
 */
export function Diff(props: DiffProps) {
  return (
    <DiffMount {...props}>
      <PartBoundary fallback={<div className="h-16" />}>
        <DiffImpl {...props} />
      </PartBoundary>
    </DiffMount>
  )
}
