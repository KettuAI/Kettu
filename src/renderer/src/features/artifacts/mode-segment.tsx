import type { IconSvgElement } from '@hugeicons/react'
import { Comment02Icon, PencilEdit01Icon, ViewIcon } from '@hugeicons/core-free-icons'
import { useRef, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Kbd } from '@renderer/components/ui/kbd'
import { SegmentedControl, type Segment } from '@renderer/components/segmented-control'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import type { ArtifactKind } from './model'
import { VIEWER_MODES } from './viewer-modes'

const ICONS: Record<ViewerMode, IconSvgElement> = {
  view: ViewIcon,
  comment: Comment02Icon,
  edit: PencilEdit01Icon,
}
const KEYS: Record<ViewerMode, string> = { view: 'V', comment: 'C', edit: 'E' }

/** The open comments, and whether one of them waits for the user. */
export interface OpenComments {
  count: number
  waiting: boolean
}

/**
 * View, Comment and Edit in the middle of the bar, one press each. With room every part has its
 * word; beside a conversation only the chosen one does. Comment keeps the room of its count while
 * there is none, so a count that comes or goes moves nothing.
 */
export function ModeSegment({
  kind,
  mode,
  onMode,
  comments,
  list,
  off,
  editOff,
  words,
  word,
}: {
  kind: ArtifactKind | null
  mode: ViewerMode
  onMode: (mode: ViewerMode) => void
  comments: OpenComments
  /** The list of comments, which Comment pressed again opens and closes. */
  list: { open: boolean; toggle: () => void } | null
  /** Why Comment and Edit are off, such as an earlier version on screen; null when they are on. */
  off: string | null
  /** Why Edit alone is paused, as while the artifact's computer is offline. */
  editOff: string | null
  /** Whether every part keeps its word. */
  words: boolean
  /** Whether the chosen one does. */
  word: boolean
}) {
  const { t } = useTranslation('artifacts')
  const why = (value: ViewerMode) =>
    value === 'view' ? null : (off ?? (value === 'edit' ? editOff : null))
  // Whether the press began on Comment while it was already chosen.
  const again = useRef(false)
  const onComment = (event: MouseEvent<HTMLElement>): boolean => {
    const part = event.currentTarget
      .querySelector('[data-mode="comment"]')
      ?.closest('button, [role="radio"]')
      ?.getBoundingClientRect()
    return !!part && event.clientX >= part.left && event.clientX <= part.right
  }
  const segments = VIEWER_MODES.map((value): Segment<ViewerMode> => {
    const paused = why(value)
    const name = t(`viewer.modes.${value}`)
    const counted = value === 'comment' && comments.count > 0
    return {
      value,
      disabled: paused !== null,
      label: (active) => (
        <span
          className="avs-seg__in"
          data-mode={value}
          data-word={words || (word && active) || undefined}
          data-counted={counted || undefined}
        >
          <Icon icon={ICONS[value]} size={16} stroke={1.9} />
          <span className="sr-only">
            {counted ? t('viewer.modes.commentOpen', { count: comments.count }) : name}
          </span>
          {(words || (word && active)) && <span aria-hidden>{name}</span>}
          {counted && (
            <span aria-hidden className="avs-seg__n" data-waiting={comments.waiting || undefined}>
              {comments.count > 99 ? '99+' : comments.count}
            </span>
          )}
        </span>
      ),
      tooltip: (
        <>
          <span>
            {name}
            {' · '}
            {paused ??
              (value === mode && value === 'comment' && list
                ? list.open
                  ? t('viewer.modes.hideList')
                  : t('viewer.modes.showList')
                : null) ??
              t(`viewer.pill.notes.${kind ?? 'canvas'}.${value}`)}
          </span>
          <Kbd>{KEYS[value]}</Kbd>
        </>
      ),
    }
  })
  return (
    <div
      className="avs-seg"
      data-bar="modes"
      onPointerDownCapture={(event) => {
        again.current = event.button === 0 && mode === 'comment' && onComment(event)
      }}
      onPointerUpCapture={(event) => {
        if (again.current && onComment(event)) list?.toggle()
        again.current = false
      }}
    >
      <SegmentedControl
        aria-label={t('viewer.modes.label')}
        value={mode}
        segments={segments}
        onChange={onMode}
        tooltipSide="bottom"
        className="avs-seg__track"
        itemClassName="avs-seg__part"
      />
    </div>
  )
}
