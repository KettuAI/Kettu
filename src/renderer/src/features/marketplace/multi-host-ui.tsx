// Shared multi-host UI building blocks for Marketplace:
// - MultiHostInstallAction: the install control of an item while every computer is shown.

import {
  resolveComputerChoices,
  summarizePresence,
  type ItemFacts,
} from '@shared/marketplace-computers'
import type { MultiHostInstallSummary } from '@shared/marketplace-multi-host'
import { InstallPicker } from './install-picker'
import { useComputerFacts } from './multi-host'

/**
 * The install control of an item while the Marketplace shows every computer: a pill (or, on an
 * item page, a button) that opens a picker of computers. What it says follows how many of the
 * computers that can run the item have it. The picker hands back the ids it was confirmed with:
 * one id goes to `onInstallHost`, and several go to `onInstallAllOnline`, which an item that needs
 * a sheet of its own opens that sheet with.
 */
export function MultiHostInstallAction({
  itemName,
  summary,
  busy = false,
  size = 'sm',
  heroPrimary = false,
  item,
  hostReason,
  onInstallHost,
  onInstallAllOnline,
  onOpen,
}: {
  itemName: string
  summary: MultiHostInstallSummary
  busy?: boolean
  size?: 'sm' | 'md'
  heroPrimary?: boolean
  /** What decides which computers can take the item; absent means all of them. */
  item?: ItemFacts
  /** Words for a computer that cannot take the item, such as a name already used there. */
  hostReason?: (hostId: string | null) => string | null
  onInstallHost: (hostId: string | null) => void
  onInstallAllOnline?: (hostIds: (string | null)[]) => void
  /** Opens the item, for the plain "On all" pill of a row. */
  onOpen?: () => void
}) {
  const computers = useComputerFacts()
  const facts = item ?? {}
  const installedOn = new Set(summary.installedHostIds)
  const conflicts = new Map<string | null, string>()
  if (hostReason) {
    for (const computer of computers) {
      const text = hostReason(computer.id)
      if (text) conflicts.set(computer.id, text)
    }
  }
  const choices = resolveComputerChoices(computers, facts, installedOn, conflicts)
  const presence = summarizePresence(computers, facts, installedOn)

  const install = (ids: (string | null)[]) => {
    if (ids.length === 0) return
    if (ids.length > 1 && onInstallAllOnline) onInstallAllOnline(ids)
    else for (const id of ids) onInstallHost(id)
  }

  return (
    <InstallPicker
      itemName={itemName}
      computers={computers}
      choices={choices}
      presence={presence}
      size={size}
      heroPrimary={heroPrimary}
      busy={busy}
      single={facts.oneAtATime === true}
      onInstall={install}
      onOpen={onOpen}
    />
  )
}
