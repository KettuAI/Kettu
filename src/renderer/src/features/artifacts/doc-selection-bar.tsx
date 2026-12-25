import { useLayoutEffect, useRef, useState } from 'react'
import {
  CodeIcon,
  Comment01Icon,
  Link01Icon,
  SparklesIcon,
  TextBoldIcon,
  TextItalicIcon,
  TextStrikethroughIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { DocAsk, DocReport } from '@shared/artifact-runtime/document-sheet'
import { Icon } from '@renderer/components/affect/app-shell'
import type { SheetAgent } from './page-sheet'
import { DockButton, DockRule } from './viewer-dock'

export type DocSelection = Extract<DocReport, { t: 'select' }> & { at: number }

export function SelectionBar({
  selection,
  width,
  scrollTop,
  viewportHeight,
  compact,
  agent,
  format,
  onFormat,
  onComment,
  onAsk,
}: {
  selection: DocSelection
  width: number
  scrollTop: number
  viewportHeight: number
  compact: boolean
  agent: SheetAgent | null
  /** The marks on the selected words while typing; null while reading. */
  format: readonly string[] | null
  onFormat: (ask: DocAsk) => void
  onComment: (() => void) | null
  onAsk: (() => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const bar = useRef<HTMLDivElement>(null)
  const [half, setHalf] = useState(0)
  const selTop = selection.box.y - scrollTop
  const selBottom = selTop + selection.box.height
  const visible = viewportHeight <= 0 || (selBottom > 0 && selTop < viewportHeight)
  useLayoutEffect(
    () => setHalf((bar.current?.offsetWidth ?? 0) / 2 + 8),
    [visible, format, compact, agent],
  )
  if (!visible) return null
  const center = selection.box.x + selection.box.width / 2
  const above = selTop - 44
  const top =
    above >= 8
      ? above
      : viewportHeight > 0
        ? Math.min(Math.max(8, selBottom + 8), Math.max(8, viewportHeight - 96))
        : Math.max(8, selBottom + 8)
  const marks = [
    ['bold', TextBoldIcon],
    ['italic', TextItalicIcon],
    ['strike', TextStrikethroughIcon],
    ['code', CodeIcon],
    ['link', Link01Icon],
  ] as const
  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label={t('doc.selection')}
      className="ads-selbar"
      style={{
        left: Math.max(half, Math.min(width - half, center)),
        top,
      }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {format && (
        <>
          {marks.map(([mark, icon]) => (
            <DockButton
              key={mark}
              label={t(`doc.marks.${mark}`)}
              icon={icon}
              pressed={format.includes(mark)}
              onClick={() => onFormat(mark)}
            />
          ))}
          {(onComment || onAsk) && <DockRule />}
        </>
      )}
      {onComment && (
        <button type="button" className="avs-dock__btn" data-text="" onClick={onComment}>
          <Icon icon={Comment01Icon} size={16} />
          {t('doc.comment')}
        </button>
      )}
      {onAsk && agent && (
        <button
          type="button"
          className="avs-dock__btn"
          data-text=""
          aria-label={t('sheet.ask', { agent: agent.name })}
          onClick={onAsk}
        >
          <Icon icon={SparklesIcon} size={16} />
          {compact ? t('doc.ask') : t('sheet.ask', { agent: agent.name })}
        </button>
      )}
    </div>
  )
}
