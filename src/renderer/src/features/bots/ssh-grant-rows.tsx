// A Bot's SSH servers, drawn with the rows of Settings › SSH servers, and the way to what it ran
// on them: the one SSH audit log, opened on the Bot's records.

import { useEffect, useState } from 'react'
import { Cancel01Icon, File02Icon, ServerStack01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotGrant } from '@shared/bots'
import type { ManagedSshServer } from '@shared/ssh-vault'
import { Icon } from '@renderer/components/affect/app-shell'
import { SystemLogo } from '@renderer/components/system-logo'
import { IconAction, Pill } from '@renderer/features/settings/controls'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { ItemLine, ItemRow } from '@renderer/features/settings/rows'
import { openSshAuditFor } from '@renderer/features/settings/ssh-servers/ssh-audit-query'
import {
  effectiveServerStatus,
  formatServerAddress,
  serverOsLogo,
} from '@renderer/features/settings/ssh-servers/ssh-format'
import { StatusMark } from '@renderer/features/settings/ssh-servers/ssh-servers-workbench'
import { LOCAL_SCOPE, hostScope } from '@renderer/stores/host-scope'
import '@renderer/features/settings/ssh-servers/ssh-servers.css'

const NOT_CHECKING: ReadonlySet<string> = new Set()

/** One server granted to the Bot: as Settings › SSH servers draws it, with remove at its end. */
export function SshGrantRow({
  botName,
  grant,
  server,
  held,
  onRemove,
}: {
  botName: string
  grant: Extract<BotGrant, { kind: 'ssh' }>
  server: ManagedSshServer | undefined
  /** Waits for the user to confirm it, so the Bot cannot use it yet. */
  held: boolean
  onRemove: () => void
}) {
  const { t } = useTranslation('bots')
  // When the row opened, for how long ago a server was last checked.
  const [now] = useState(() => Date.now())
  const name = server?.alias ?? grant.name ?? grant.serverId
  const logo = server ? serverOsLogo(server.remoteOs) : null
  return (
    <div className="k-row ss-server">
      <div className="ui-sg-row">
        <span className="k-thing">
          <span className="k-mark ss-os" aria-hidden>
            {logo ? (
              <SystemLogo name={logo} className="size-5" />
            ) : (
              <Icon icon={ServerStack01Icon} size={20} />
            )}
          </span>
          <span className="ui-sg-label k-lines">
            <b className="k-row-title">
              <span className="k-host-title">
                <span className="k-name">{name}</span>
                {server?.tier === 'production' && (
                  <span className="ss-prod">{t('grants.production')}</span>
                )}
              </span>
            </b>
            <small>
              {server ? (
                <span className="ss-addr">{formatServerAddress(server)}</span>
              ) : (
                t('grants.sshGone')
              )}
            </small>
          </span>
        </span>
        <span className="k-end">
          {held && <Pill tone="warning">{t('held.short')}</Pill>}
          {server && (
            <StatusMark
              server={server}
              status={effectiveServerStatus(server, NOT_CHECKING)}
              now={now}
            />
          )}
          <span className="ss-tools">
            <IconAction
              label={t('grants.sshRemove', { name, bot: botName })}
              icon={Cancel01Icon}
              danger
              onClick={onRemove}
            />
          </span>
        </span>
      </div>
    </div>
  )
}

/**
 * The way to what the Bot ran on its servers: Settings › SSH servers › Audit log of its home
 * computer, opened on the Bot's records, with today's count at the row's end.
 */
export function SshAuditRow({ home, botName }: { home: string | null; botName: string }) {
  const { t } = useTranslation('bots')
  const [today, setToday] = useState(0)

  useEffect(() => {
    let live = true
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const cutoff = start.getTime()
    const api = home === null ? LOCAL_SCOPE.api : hostScope(home).api
    void api.sshVault
      .queryAudit({ query: botName, limit: 200 })
      .then((records) => {
        if (live) setToday(records.filter((r) => r.timestamp >= cutoff).length)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [home, botName])

  return (
    <div className="k-row">
      <ItemRow
        item="ssh-audit"
        label={t('manage.sshAudit')}
        tile={<Icon icon={File02Icon} size={20} />}
        name={t('manage.sshAudit')}
        right={
          today > 0 ? (
            <span className="ss-end-note">{t('manage.sshAuditToday', { count: today })}</span>
          ) : null
        }
        onOpen={() => {
          openSshAuditFor(botName)
          openHostSettingsItem(home, 'ssh-servers', 'audit')
        }}
      >
        <ItemLine>{t('manage.sshAuditHint', { name: botName })}</ItemLine>
      </ItemRow>
    </div>
  )
}
