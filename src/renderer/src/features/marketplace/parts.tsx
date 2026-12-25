// The parts every listing shares: its frame with Back/breadcrumb, links, and loading/missing states.

import type { ReactNode } from 'react'
import { LinkSquare02Icon, WifiDisconnected01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { EmptyNote } from '@renderer/components/ui/empty'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { HostAwayAction } from '@renderer/features/shell/host-away-action'
import { mediumAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'

/**
 * Notice shown at the top of a Marketplace page when the chosen computer is offline. The computer
 * stays chosen and pages remain readable while install and write actions are disabled.
 */
export function MarketAway({ children }: { children: ReactNode }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const host = useHostAway(hostId)
  const now = useNow()
  return (
    <>
      {host && (
        <div role="status" className="mk4-offline-bar">
          <Icon icon={WifiDisconnected01Icon} size={15} />
          <span className="mk4-offline-bar__text">
            {host.lastOnlineAt !== null
              ? t('computers.offline.barSince', {
                  name: host.name,
                  time: mediumAgo(host.lastOnlineAt, now),
                })
              : t('computers.offline.bar', { name: host.name })}
          </span>
          <HostAwayAction
            connection={host.connection}
            hostId={host.id}
            isWsl={host.wsl !== undefined}
            className="shrink-0"
          />
        </div>
      )}
      {children}
    </>
  )
}

/** A link shown by its address without the scheme, which opens as links elsewhere do. */
export function ExternalLink({ href, label }: { href: string; label?: string }) {
  const shown = href.replace(/^https?:\/\//, '').replace(/\/$/, '')
  return (
    <a className="k-mkt-link" {...sessionLinkProps(href, null)} title={href}>
      <span>{label ?? shown}</span>
      <Icon icon={LinkSquare02Icon} size={12} />
    </a>
  )
}

export function Missing({ back }: { back: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <EmptyNote title={t('listing.missingTitle')} text={t('listing.missingText')}>
      <Button size="md" variant="secondary" onClick={back}>
        {t('listing.backToDirectory')}
      </Button>
    </EmptyNote>
  )
}
