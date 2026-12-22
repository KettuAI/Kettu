// Plugins' rows on a session's board, after Kettu's own under Status and drawn as those are.

import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BoardStatusTone } from '@shared/board'
import type { PluginViewTone } from '@shared/plugin-views'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { StatusRow } from '@renderer/features/board/status-row'
import { Glyph } from '@renderer/features/shell/glyph'
import { lineIcon, type PluginLine } from './slot-items'
import { EntryMenuItems } from './slot-menu'
import { SlotSpot } from './slot-spot'
import { LineProgress } from './status-slot'
import './slots.css'

const TONE: Partial<Record<PluginViewTone, BoardStatusTone>> = {
  info: 'info',
  success: 'success',
  warning: 'warn',
  danger: 'danger',
}

function Row({ line }: { line: PluginLine }) {
  const { t } = useTranslation('plugin-views')
  const { entry, item, error, open } = line
  const plugin = entry.plugin.title
  const title = item?.text ?? t('slots.failed', { plugin })
  const tone = item ? item.tone && TONE[item.tone] : 'warn'
  return (
    <ContextMenu>
      <ContextMenuTrigger render={<div className="kb-item" />}>
        <StatusRow
          icon={<Glyph icon={item ? lineIcon(line) : Alert02Icon} size={13} />}
          {...(tone ? { iconTone: tone, labelTone: tone } : {})}
          title={title}
          {...(tone ? { label: item?.value } : { metric: item?.value })}
          subtitle={
            <>
              <span className="kb-sub-seg k-slot-row__detail">
                {item ? (item.detail ?? plugin) : (error?.detail ?? entry.label)}
              </span>
              <LineProgress item={item} />
            </>
          }
          hitTarget={<button type="button" className="kb-hit" aria-label={title} onClick={open} />}
        />
      </ContextMenuTrigger>
      <ContextMenuContent>
        <EntryMenuItems entry={entry} />
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function BoardLines({ lines }: { lines: readonly PluginLine[] }) {
  return lines.map((line) => (
    <SlotSpot key={line.key} entry={line.entry}>
      <Row line={line} />
    </SlotSpot>
  ))
}
