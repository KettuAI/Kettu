// Plugins' lines in the row under the composer: a few beside Kettu's own readings, and all of them
// in one menu once there are more or the row runs out of room.

import { Alert02Icon, PuzzleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Bar } from '@renderer/components/ui/bar'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { toneFill } from '@renderer/features/plugin-views/tones'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { lineIcon, usePluginLines, type PluginLine } from './slot-items'
import { EntryMenuItems } from './slot-menu'
import { SlotSpot } from './slot-spot'
import './slots.css'

/** The lines that stand in the row side by side. */
const FITS = 2

/** A thin bar for how far a line is. */
export function LineProgress({ item }: { item: PluginLine['item'] }) {
  if (item?.progress === undefined) return null
  return <Bar className="k-slot-bar" value={item.progress} style={toneFill(item.tone)} />
}

function Line({ line }: { line: PluginLine }) {
  const { t } = useTranslation('plugin-views')
  const { entry, item, error, open } = line
  const { title } = entry.plugin
  if (!item) {
    const label = t('slots.failed', { plugin: title })
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="ui-as-tray-link k-slot-line"
              data-tone="warning"
              aria-label={label}
              onClick={open}
            />
          }
        >
          <Glyph icon={Alert02Icon} size={13} />
        </TooltipTrigger>
        <TooltipContent>
          <span className="block">{label}</span>
          {error?.detail && <span className="block opacity-60">{error.detail}</span>}
        </TooltipContent>
      </Tooltip>
    )
  }
  const { text, detail, value, tone } = item
  return (
    <ContextMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <ContextMenuTrigger
              render={
                <button
                  type="button"
                  className="ui-as-tray-link k-slot-line"
                  data-tone={tone}
                  aria-label={[text, value].filter(Boolean).join(' ')}
                  onClick={open}
                />
              }
            />
          }
        >
          <Glyph icon={lineIcon(line)} size={13} />
          <span className="k-slot-line__text">{text}</span>
          {value && <span className="k-slot-line__value">{value}</span>}
          <LineProgress item={item} />
        </TooltipTrigger>
        <TooltipContent>
          <span className="block">{detail ?? text}</span>
          <span className="block opacity-60">{title}</span>
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent>
        <EntryMenuItems entry={entry} />
      </ContextMenuContent>
    </ContextMenu>
  )
}

function AllLines({ lines }: { lines: readonly PluginLine[] }) {
  const { t } = useTranslation('plugin-views')
  const label = t('slots.lines', { count: lines.length })
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  className="ui-as-tray-link k-slot-lines__all"
                  aria-label={label}
                />
              }
            />
          }
        >
          <Glyph icon={PuzzleIcon} size={13} />
          <span>{lines.length}</span>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" side="top" className="k-slot-menu">
        {lines.map((line) => (
          <DropdownMenuItem key={line.key} onClick={line.open}>
            <MenuGlyph icon={line.item ? lineIcon(line) : Alert02Icon} />
            <span className="k-slot-menu__label">
              {line.item?.text ?? t('slots.failed', { plugin: line.entry.plugin.title })}
            </span>
            <span className="k-slot-menu__from" data-tone={line.item?.tone}>
              {line.item ? (line.item.value ?? line.entry.plugin.title) : null}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** What plugins say about a session, in the row under its composer. */
export function StatusSlot({ hostId, sessionId }: { hostId: string | null; sessionId: string }) {
  const { lines, readers } = usePluginLines('statusbar.item', hostId, sessionId)
  return (
    <>
      {readers}
      {lines.length > 0 && (
        <span className="k-slot-lines" data-more={lines.length > FITS || undefined}>
          {lines.slice(0, FITS).map((line) => (
            <SlotSpot key={line.key} entry={line.entry}>
              <Line line={line} />
            </SlotSpot>
          ))}
          <AllLines lines={lines} />
        </span>
      )}
    </>
  )
}
