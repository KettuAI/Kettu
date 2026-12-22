// Compact OS mark tile with an online/offline status dot, shared by the Marketplace rail
// computer picker, page subtitles, Compare view, Set up like, and the item page's ComputerRail.

import { Fragment } from 'react'
import type { ComputerFacts } from '@shared/marketplace-computers'
import { platformFamily } from '@shared/platform'
import { HostIcon } from '@renderer/features/settings/remote-parts'

const OS_ATTR = { apple: 'apple', windows: 'windows', linux: 'linux', android: 'linux' } as const
const NAME_TOKEN = '\u0001HOST_NAME\u0001'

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

/** Inline computer badge (OS tile with dot + name) used inside Marketplace page subtitles. */
export function HostInline({
  facts,
}: {
  facts: Pick<ComputerFacts, 'name' | 'platform' | 'online' | 'thisComputer'>
}) {
  return (
    <b className="mk4-who">
      <span className="mk4-who__tile">
        <HostTile facts={facts} size="xs" showDot />
      </span>
      <span>{facts.name}</span>
    </b>
  )
}

/** Replaces a translated string's `{{name}}` token with an inline `<HostInline />` badge. */
export function HostSentence({
  render,
  facts,
}: {
  render: (nameToken: string) => string
  facts: Pick<ComputerFacts, 'name' | 'platform' | 'online' | 'thisComputer'>
}) {
  const text = render(NAME_TOKEN)
  const parts = text.split(NAME_TOKEN)
  if (parts.length === 1) return <>{text}</>
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 && <HostInline facts={facts} />}
          {part}
        </Fragment>
      ))}
    </>
  )
}
