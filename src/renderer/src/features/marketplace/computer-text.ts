// The words a list of computers uses: why one cannot be picked, and how one is reached.

import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import type { ComputerFacts, ComputerWhy } from '@shared/marketplace-computers'
import { platformName } from '@shared/platform'
import { connectionText, routeName } from '@renderer/features/settings/host-text'
import { mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { useNow } from '@renderer/lib/use-now'
import { isWeb } from '@renderer/lib/platform'
import { useHostsStore, useOtherHosts } from '@renderer/stores/hosts'

/** Turns a computer's reasons into one short line, in the language shown. */
export function useWhyText(): (why: readonly ComputerWhy[]) => string | null {
  const { t } = useTranslation('marketplace')
  return useCallback(
    (why) => {
      const first = why[0]
      if (!first) return null
      const reasonLine = (reason: ComputerWhy): string => {
        switch (reason.kind) {
          case 'not-yours':
            return t('computers.why.notYours')
          case 'connecting':
            return t('computers.why.connecting')
          case 'offline':
            return reason.lastOnlineAt
              ? t('computers.why.offlineAgo', { time: mediumAgo(reason.lastOnlineAt) })
              : t('computers.why.offline')
          case 'needs-desktop':
            return t('computers.why.needsDesktop')
          case 'platform':
            return t('computers.why.platform', {
              systems: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
                reason.platforms.map((platform) => platformName(platform)),
              ),
            })
          case 'from-there':
            return t('computers.why.fromThere')
          case 'installed':
            return t('computers.why.installed')
          case 'conflict':
            return reason.text
        }
      }
      if (first.kind === 'offline') {
        const next = why.find(
          (reason) => reason.kind === 'needs-desktop' || reason.kind === 'platform',
        )
        if (next) return t('computers.why.offlineThen', { reason: reasonLine(next) })
      }
      return reasonLine(first)
    },
    [t],
  )
}

/**
 * State line matching Settings' host picker:
 * "This computer" for the local machine, "Online · <route>" for an online paired computer,
 * or "Offline · <last seen>" / "Connecting…" when away.
 */
export function useComputerStateLine(): (facts: ComputerFacts) => string {
  const { t: ts } = useTranslation('settings')
  const others = useOtherHosts()
  const relayNodes = useHostsStore((s) => s.status?.relayNodes ?? null)
  const now = useNow()
  return useCallback(
    (facts) => {
      if (facts.thisComputer && !isWeb) return ts('hostPicker.selfUnnamed')
      const host = others.find((other) => other.id === facts.id)
      if (!host) {
        return facts.online
          ? ts('hosts.state.online')
          : facts.lastOnlineAt !== null
            ? ts('hosts.state.offlineSince', { ago: mediumAgo(facts.lastOnlineAt, now) })
            : ts('hosts.state.offline')
      }
      return host.connection.state === 'online'
        ? `${connectionText(ts, host, now)} · ${routeName(ts, host, relayNodes)}`
        : connectionText(ts, host, now)
    },
    [others, relayNodes, ts, now],
  )
}
