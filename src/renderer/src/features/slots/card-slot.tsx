// Cards plugins add to Overview and to the Usage page, after Kettu's own: one size, side by side
// where there is room, each its plugin's view with its own scroll and its own error.

import { useMemo } from 'react'
import type { PluginViewPlace } from '@shared/plugin-views'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { useHostName } from '@renderer/stores/window-host'
import type { PluginEntry } from './entry'
import { EntryOwner, SlotView } from './slot-view'
import { useShownHostEntries, useShownWindowEntries } from './use-entries'

function Card({
  entry,
  className,
  computer,
}: {
  entry: PluginEntry
  className: string
  /** The computer it is on, where another card shows the same of another one. */
  computer?: string
}) {
  const { id } = entry
  const place = useMemo<PluginViewPlace>(() => ({ about: { kind: 'card', entry: id } }), [id])
  return (
    <section
      className={cn('k-slot-card', className)}
      aria-label={computer === undefined ? entry.label : `${entry.label}, ${computer}`}
    >
      <header className="k-slot-card__head">
        <Glyph icon={entry.icon} size={15} />
        <h3>{entry.label}</h3>
        {computer !== undefined && (
          <span className="k-slot-card__computer" title={computer}>
            {computer}
          </span>
        )}
        <EntryOwner entry={entry} />
      </header>
      <SlotView entry={entry} place={place} />
    </section>
  )
}

/** The cards of the window's computers, each on the first that has it. */
export function CardSlot({
  slot,
  card,
}: {
  slot: 'usage.card'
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

/** The cards of the computers a page shows, one for each of them that has it. */
export function HostCardSlot({
  slot,
  hosts,
  card,
}: {
  slot: 'overview.card'
  hosts: readonly (string | null)[]
  /** The class of the page's own cards. */
  card: string
}) {
  const entries = useShownHostEntries(slot, hosts)
  const hostName = useHostName()
  if (entries.length === 0) return null
  return (
    <div className="k-slot-cards">
      {entries.map(({ entry, shared }) => {
        const { hostId } = entry.plugin
        return (
          <Card
            key={`${hostId ?? ''}|${entry.key}`}
            entry={entry}
            className={card}
            {...(shared ? { computer: hostName(hostId) } : {})}
          />
        )
      })}
    </div>
  )
}
