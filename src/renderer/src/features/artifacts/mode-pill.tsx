import type { IconSvgElement } from '@hugeicons/react'
import {
  ArrowDown01Icon,
  Comment01Icon,
  PencilEdit02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import type { ArtifactKind } from './model'
import { modesOf, shownMode } from './viewer-modes'

const ICONS: Record<ViewerMode, IconSvgElement> = {
  view: ViewIcon,
  comment: Comment01Icon,
  edit: PencilEdit02Icon,
}
const KEYS: Record<ViewerMode, string> = { view: 'V', comment: 'C', edit: 'E' }

/**
 * The mode as words on a pill, whose menu says what each mode does. Edits save new versions, so
 * the pill keeps its words at every width.
 */
export function ModePill({
  kind,
  mode,
  onMode,
  comments,
  off,
  editOff,
  size = 'md',
}: {
  kind: ArtifactKind | null
  mode: ViewerMode
  onMode: (mode: ViewerMode) => void
  /** Open threads, beside Commenting. */
  comments: number
  /** Why Comment and Edit are off, such as an earlier version on screen; null when they are on. */
  off: string | null
  /** Why Edit alone is paused, as while the artifact's computer is offline. */
  editOff: string | null
  /** `sm`: 24 px tall for the side panel's context bar; `md`: 28 px for the main area. */
  size?: 'md' | 'sm'
}) {
  const { t } = useTranslation('artifacts')
  const current = shownMode(kind, mode)
  const compact = size === 'sm'
  const note = (value: ViewerMode) => t(`viewer.pill.notes.${kind ?? 'canvas'}.${value}`)
  const items: MenuItem[] = modesOf(kind).map((value) => {
    const why = value === 'view' ? null : (off ?? (value === 'edit' ? editOff : null))
    return {
      label: t(`viewer.pill.${value}`),
      description: why ?? note(value),
      icon: ICONS[value],
      checked: value === current,
      disabled: why !== null,
      shortcut:
        value === 'comment' && comments > 0
          ? t('viewer.pill.open', { count: comments })
          : KEYS[value],
      onSelect: () => onMode(value),
    }
  })
  return (
    <Dropdown
      align="end"
      className="avs-modes"
      items={items}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="avs-mode"
          data-size={compact ? 'sm' : undefined}
          data-mode={current}
          data-open={open || undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`${t('viewer.modes.label')}: ${t(`viewer.pill.${current}`)}`}
          onClick={toggle}
        >
          <Icon icon={ICONS[current]} size={compact ? 13 : 14} />
          <span>{t(`viewer.pill.${current}`)}</span>
          {compact && current === 'comment' && comments > 0 && (
            <span className="avs-mode__n">{comments}</span>
          )}
          <Icon icon={ArrowDown01Icon} size={compact ? 11 : 12} />
        </button>
      )}
    />
  )
}
