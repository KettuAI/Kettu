import { memo, useMemo, type ReactNode } from 'react'
import type {
  DiffLineAnnotation,
  FileDiffMetadata,
  PostRenderPhase,
  SelectedLineRange,
} from '@pierre/diffs'
import { FileDiff, WorkerPoolContext } from '@pierre/diffs/react'
import { useCodeThemes } from '@renderer/features/session/markdown/code-themes'
import { useDiffLabels } from '@renderer/features/session/markdown/diff-labels'
import { useDiffsPool } from '@renderer/features/session/markdown/diff-pool'
import { useDark } from '@renderer/hooks/use-dark'
import { cn } from '@renderer/lib/utils'
import type { DiffStyle } from '@renderer/stores/diff-style'
import { applyUnifiedWordHighlights, computeUnifiedWordHighlights } from './unified-word-diff'

// @pierre/diffs mixes a changed row's tint into the background once more, which leaves a
// translucent tint all but invisible, so the tints are laid on as they are.
const TINTS_AS_GIVEN =
  '[data-line],[data-no-newline],[data-gutter-buffer],[data-column-number]{--mix-light:0%;--mix-dark:0%}'

// The folded lines between hunks as a flat strip across the diff, both columns of it side by side,
// rather than the library's rounded, inset bar, whose height, gaps and corners no variable sets. The
// label fills the strip, so a click anywhere on it unfolds the lines.
const FLAT_SEPARATOR = [
  '[data-separator=line-info]{height:26px;margin-block:0;background-color:var(--diffs-bg-separator)}',
  '[data-separator=line-info] [data-separator-wrapper]{padding-inline:12px 0;column-gap:8px;grid-template-columns:auto 1fr;background-color:var(--diffs-bg-separator);border-radius:0}',
  '[data-separator=line-info] :is([data-expand-button],[data-separator-content]){border-radius:0}',
  '[data-separator=line-info] [data-expand-button]{min-width:16px;height:100%;border:0}',
  '[data-separator=line-info] [data-separator-content]{height:100%;padding:0}',
  '[data-separator=line-info] [data-unmodified-lines]{flex:1;line-height:26px}',
].join('')

const FIND_HIGHLIGHTS = [
  '::highlight(file-find-match){background-color:var(--mark)}',
  '::highlight(file-find-current){background-color:color-mix(in srgb,var(--attention-dot) 45%,transparent)}',
].join('')

const CODE_SPACING =
  '[data-code]{padding-block:6px}[data-diff-span]{padding:1px 0;border-radius:2px}'
const LINE_ANNOTATIONS =
  '[data-line-annotation]{white-space:normal;font-family:var(--font-sans);line-height:normal}'

// A line above and one below the change gone to.
const CURRENT_CHANGE = [
  '[data-current-top]{box-shadow:inset 0 1px 0 var(--focus)}',
  '[data-current-bottom]{box-shadow:inset 0 -1px 0 var(--focus)}',
  '[data-current-top][data-current-bottom]{box-shadow:inset 0 1px 0 var(--focus),inset 0 -1px 0 var(--focus)}',
].join('')

// One column has the library's one number per line. The old file's goes before it: beside the new one
// for a line that stayed, alone for one taken out.
const TWO_NUMBERS = [
  '[data-column-number]{padding-left:1ch}',
  '[data-column-number]::before{content:attr(data-old-number);display:inline-block;min-width:var(--diffs-min-number-column-width,var(--diffs-min-number-column-width-default,3ch));margin-right:2ch}',
  '[data-column-number][data-line-type=change-deletion] [data-line-number-content]{visibility:hidden}',
].join('')

function numberOldLines(root: ShadowRoot): void {
  const old = new Map<string, string>()
  for (const { dataset } of root.querySelectorAll<HTMLElement>('[data-line]')) {
    const { lineIndex, lineType, line, altLine } = dataset
    const number = lineType === 'change-deletion' ? line : altLine
    if (lineIndex && number) old.set(lineIndex, number)
  }
  for (const cell of root.querySelectorAll<HTMLElement>('[data-column-number]')) {
    const number = old.get(cell.dataset.lineIndex ?? '')
    if (number) cell.dataset.oldNumber = number
  }
}

/**
 * The Files pane's diff of a parsed change, a bar along each changed line, unchanged runs folded,
 * lines selectable by their numbers to mention them.
 */
function FilesDiffImpl<LAnnotation = undefined>({
  fileDiff,
  diffStyle,
  selected = null,
  onSelect,
  onDrawn,
  selectable = true,
  twoNumbers: showTwoNumbersOption = true,
  lineAnnotations,
  renderAnnotation,
  expandUnchanged = false,
  className,
}: {
  fileDiff: FileDiffMetadata
  diffStyle: DiffStyle
  selected?: SelectedLineRange | null
  onSelect?: (range: SelectedLineRange | null) => void
  /** After each time the rows were drawn, which can replace them. */
  onDrawn?: () => void
  /** Whether clicking line numbers selects lines for mentioning. */
  selectable?: boolean
  /** Shows both old and new line numbers in unified mode; false keeps a compact single column. */
  twoNumbers?: boolean
  lineAnnotations?: DiffLineAnnotation<LAnnotation>[]
  renderAnnotation?: (annotation: DiffLineAnnotation<LAnnotation>) => ReactNode
  expandUnchanged?: boolean
  className?: string
}) {
  const dark = useDark()
  const theme = useCodeThemes()
  const translate = useDiffLabels()
  const oneSided = fileDiff.type === 'new' || fileDiff.type === 'deleted'
  const unified = !oneSided && diffStyle === 'unified'
  const twoNumbers = unified && showTwoNumbersOption
  const wordHighlights = useMemo(
    () => (unified ? computeUnifiedWordHighlights(fileDiff) : null),
    [fileDiff, unified],
  )
  // A file with one side is one color all over, which needs no bar along it.
  const indicators = oneSided
    ? ('none' as const)
    : unified
      ? ('classic' as const)
      : ('bars' as const)
  const options = useMemo(
    () => ({
      theme,
      themeType: dark ? ('dark' as const) : ('light' as const),
      diffStyle,
      overflow: 'scroll' as const,
      diffIndicators: indicators,
      hunkSeparators: 'line-info' as const,
      expandUnchanged,
      // One click unfolds all the lines of a strip.
      expansionLineCount: Number.MAX_SAFE_INTEGER,
      lineDiffType: unified ? ('none' as const) : ('word' as const),
      disableFileHeader: true,
      preferredHighlighter: 'shiki-js' as const,
      enableLineSelection: selectable,
      ...(selectable && onSelect ? { onLineSelected: onSelect } : {}),
      onPostRender: (container: HTMLElement, _: unknown, phase: PostRenderPhase) => {
        if (phase === 'unmount') return
        translate(container)
        if (container.shadowRoot) {
          if (twoNumbers) numberOldLines(container.shadowRoot)
          if (wordHighlights) applyUnifiedWordHighlights(container.shadowRoot, wordHighlights)
        }
        onDrawn?.()
      },
      unsafeCSS:
        TINTS_AS_GIVEN +
        FLAT_SEPARATOR +
        CODE_SPACING +
        LINE_ANNOTATIONS +
        CURRENT_CHANGE +
        FIND_HIGHLIGHTS +
        (twoNumbers ? TWO_NUMBERS : ''),
    }),
    [
      dark,
      theme,
      diffStyle,
      indicators,
      expandUnchanged,
      unified,
      selectable,
      twoNumbers,
      wordHighlights,
      onSelect,
      translate,
      onDrawn,
    ],
  )
  const { pool, generation } = useDiffsPool()
  return (
    <WorkerPoolContext.Provider value={pool}>
      <FileDiff
        key={generation}
        fileDiff={fileDiff}
        options={options}
        lineAnnotations={lineAnnotations}
        renderAnnotation={renderAnnotation}
        selectedLines={selectable ? selected : undefined}
        className={cn(
          'files-diff',
          fileDiff.type === 'deleted' && 'files-diff--deleted',
          className,
        )}
      />
    </WorkerPoolContext.Provider>
  )
}

export const FilesDiff = memo(FilesDiffImpl) as typeof FilesDiffImpl
