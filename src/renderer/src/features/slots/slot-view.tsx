// A plugin's view where an entry of a slot holds one: a card, a file, a code block, a call of a tool.
// It is as tall as what it shows up to a limit, and what it opens goes forward and back in its place.

import { useCallback, type CSSProperties } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PluginViewPlace } from '@shared/plugin-views'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { cn } from '@renderer/lib/utils'
import type { PluginEntry } from './entry'
import { EntryMenuItems } from './slot-menu'
import { SlotSpot } from './slot-spot'
import './slots.css'

const SlotBody = lazyPart(() => import('./slot-body'))

/** Holds the view's room until its code is there, as the view does until it is read. */
const WAITING = <div className="kpv" data-state="loading" />

/**
 * How tall a view was when it last left the page, by what it is about: a thread drops its rows as
 * they scroll away, and one that comes back holds its room while it is read again.
 */
const heights = new BoundedMap<string, number>(500)

export function SlotView({
  entry,
  place,
  revision,
  fit = true,
  className,
}: {
  entry: PluginEntry
  place: PluginViewPlace
  /** Changes when what the view is about does, which reads the view again in place. */
  revision?: string
  /** As tall as what it shows, rather than all of the space it is in. */
  fit?: boolean
  className?: string
}) {
  const { hostId, surface } = entry.plugin
  const about = JSON.stringify(place)
  const key = `${hostId ?? ''}|${entry.key}|${about.length}|${about.slice(0, 2_000)}`
  const measured = useCallback(
    (root: HTMLDivElement | null) => {
      if (!root) return
      return () => {
        if (root.offsetHeight > 0) heights.set(key, root.offsetHeight)
      }
    },
    [key],
  )
  const viewId = entry.source.decl.view
  if (viewId === undefined) return null
  const height = heights.get(key)
  return (
    <div
      ref={measured}
      className={cn('k-slot-view', className)}
      style={height ? ({ '--k-slot-height': `${height}px` } as CSSProperties) : undefined}
    >
      <SlotSpot entry={entry} wide>
        <PartBoundary fallback={WAITING}>
          <SlotBody
            plugin={entry.plugin}
            viewId={viewId}
            place={place}
            revision={`${surface.revision}:${revision ?? ''}`}
            fit={fit}
          />
        </PartBoundary>
      </SlotSpot>
    </div>
  )
}

/** Whose view it is, which opens the entry's own menu. */
export function EntryOwner({ entry }: { entry: PluginEntry }) {
  const { t } = useTranslation('plugin-views')
  const { title } = entry.plugin
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="k-slot-owner focus-ring"
            aria-label={t('slots.drawnBy', { plugin: title })}
          />
        }
      >
        <span>{title}</span>
        <Glyph icon={ArrowDown01Icon} size={11} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <EntryMenuItems entry={entry} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
