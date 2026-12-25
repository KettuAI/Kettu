// The Marketplace's cards, rows and page heads as a theme may draw them.

import type { ReactNode } from 'react'
import { known } from '@renderer/features/theme-components/data'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { VerifiedBadge } from './verified-badge'

export type MarketCardKind =
  'plugin' | 'skill' | 'mcp' | 'workflow' | 'theme' | 'avatarPack' | 'card'

/** A card of something to add; `children` is Kettu's own drawing of it. */
export function MarketCardPart({
  place = 'card',
  kind,
  name,
  verified,
  kindName,
  publisher,
  description,
  fact,
  also,
  why,
  used = false,
  icon,
  picture,
  action,
  onOpen,
  children,
}: {
  place?: 'card' | 'row' | 'featured'
  kind: MarketCardKind
  name: string
  verified: boolean
  kindName: string | null
  publisher: string | null
  description: string | null
  fact?: string | null
  also?: string | null
  why?: string | null
  used?: boolean
  icon?: ReactNode
  picture?: ReactNode
  action: ReactNode
  onOpen?: () => void
  children: ReactNode
}) {
  return (
    <ThemePart
      id="market.card"
      draw={() => ({
        data: {
          place,
          kind,
          name,
          verified,
          used,
          ...known({ kindName, publisher, description, fact, also, why }),
        },
        parts: { icon, picture, action, verified: verified && <VerifiedBadge size={12} /> },
        root: {
          render: (
            <article
              data-kettu-slot="marketplace-card"
              {...(onOpen && opensOnPress(onOpen, 'link'))}
            />
          ),
        },
      })}
    >
      {children}
    </ThemePart>
  )
}

/** Something installed, as a row or at the top of its page; `children` is Kettu's own drawing. */
export function InstalledItemPart({
  place,
  kind,
  kindName,
  name,
  verified = false,
  on = true,
  tone = 'ok',
  parts,
  onOpen,
  onPublisher,
  children,
  ...said
}: {
  place: 'list' | 'page'
  kind: MarketCardKind
  kindName: string
  name: string
  verified?: boolean
  on?: boolean
  tone?: 'ok' | 'off' | 'update' | 'warn' | 'info'
  parts: {
    icon: ReactNode
    about?: ReactNode
    status?: ReactNode
    step?: ReactNode
    switch?: ReactNode
    actions?: ReactNode
  }
  onOpen?: () => void
  onPublisher?: () => void
  children: ReactNode
} & {
  [
    K in 'publisher' | 'description' | 'version' | 'installs' | 'note' | 'host' | 'status' | 'tag'
  ]?: string | null
}) {
  return (
    <ThemePart
      id="plugins.item"
      draw={() => ({
        data: { place, kind, kindName, name, verified, on, tone, ...known(said) },
        actions: { publisher: onPublisher },
        parts: {
          ...parts,
          verified: verified && <VerifiedBadge size={place === 'page' ? 14 : 11} />,
        },
        root: { render: onOpen ? <div {...opensOnPress(onOpen, 'link')} /> : <header /> },
      })}
    >
      {children}
    </ThemePart>
  )
}
