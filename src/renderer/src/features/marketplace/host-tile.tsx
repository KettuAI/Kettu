// The mark of a computer's system with a dot that says whether it is online, on an item's page.

import type { ComputerFacts } from '@shared/marketplace-computers'
import { platformFamily } from '@shared/platform'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import './host-tile.css'

const OS_ATTR = { apple: 'apple', windows: 'windows', linux: 'linux', android: 'linux' } as const

/** A computer's system mark in a small tile, with an online or offline status dot. */
export function HostTile({
  facts,
  size,
  showDot,
}: {
  facts: Pick<ComputerFacts, 'platform' | 'online' | 'thisComputer'>
  size?: 'sm' | 'xs'
  /** Always renders a status dot (green when online/local, muted when offline). */
  showDot?: boolean
}) {
  const family = platformFamily(facts.platform)
  const online = facts.thisComputer || facts.online
  const dot = showDot ? true : !facts.thisComputer && facts.online
  return (
    <span
      className="mx-htile"
      data-os={family ? OS_ATTR[family] : undefined}
      data-size={size}
      data-off={!online ? '' : undefined}
      aria-hidden="true"
    >
      <HostIcon platform={facts.platform} />
      {dot && <i />}
    </span>
  )
}
