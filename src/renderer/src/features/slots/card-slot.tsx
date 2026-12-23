// Cards plugins add to Overview and to the Usage page, after Kettu's own: one size, side by side
// where there is room, each its plugin's view with its own scroll and its own error.

import { useMemo } from 'react'
import type { PluginViewPlace } from '@shared/plugin-views'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import type { PluginEntry } from './entry'
import { EntryOwner, SlotView } from './slot-view'
import { useShownWindowEntries } from './use-entries'

function Card({ entry, className }: { entry: PluginEntry; className: string }) {
  const { id } = entry
  const place = useMemo<PluginViewPlace>(() => ({ about: { kind: 'card', entry: id } }), [id])
  return (
    <section className={cn('k-slot-card', className)} aria-label={entry.label}>
      <header className="k-slot-card__head">
        <Glyph icon={entry.icon} size={15} />
        <h3>{entry.label}</h3>
        <EntryOwner entry={entry} />
      </header>
      <SlotView entry={entry} place={place} />
    </section>
  )
}

export function CardSlot({
  slot,
  card,
}: {
  slot: 'overview.card' | 'usage.card'
  /** The class of the page's own cards. */
  card: string
}) {
  const entries = useShownWindowEntries(slot)
  if (entries.length === 0) return null
  return (
    <div className="k-slot-cards">
      {entries.map((entry) => (
        <Card key={entry.key} entry={entry} className={card} />
      ))}
    </div>
  )
}
