// What an update raised and now waits for the user: why it is on hold, and the ways to settle it.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { botGrantHoldPage } from '@shared/bot-settings-sections'
import type { BotGrantHold, BotView } from '@shared/bots'
import { pluginText } from '@shared/plugins'
import { toast } from '@renderer/components/ui/toast'
import { SetButton } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { useBotChannels, useSshServers } from './bot-page-model'
import { PlainRow, Section } from './channel-entries'

const holdKey = (hold: BotGrantHold) =>
  hold.kind === 'ssh'
    ? `ssh:${hold.serverId}`
    : hold.kind === 'channel'
      ? `channel:${hold.channelKey}`
      : `webhook:${hold.webhookId}`

/** The authorizations of one page on hold, before what the page lists; nothing when none is. */
export function HeldGrants({ bot, page }: { bot: BotView; page: 'ssh' | 'channels' | 'webhooks' }) {
  const { t } = useTranslation('bots')
  const holds = (bot.grantHolds ?? []).filter((hold) => botGrantHoldPage(hold) === page)
  if (holds.length === 0) return null
  return (
    <Section label={t('held.title')} count={holds.length}>
      {holds.map((hold) => (
        <HeldGrantRow key={holdKey(hold)} bot={bot} hold={hold} />
      ))}
    </Section>
  )
}

function HeldGrantRow({ bot, hold }: { bot: BotView; hold: BotGrantHold }) {
  const { t, i18n } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const servers = useSshServers(home)
  const channels = useBotChannels(bot.id)
  const confirmGrant = useBotsStore((s) => s.confirmGrant)
  const update = useBotsStore((s) => s.update)
  const bindChannel = useBotsStore((s) => s.bindChannel)
  const updateWebhook = useBotsStore((s) => s.updateWebhook)
  const [busy, setBusy] = useState(false)

  const run = (work: Promise<unknown>) => {
    setBusy(true)
    void work
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setBusy(false))
  }

  let name: string
  if (hold.kind === 'ssh') {
    const grant = bot.grants.find((g) => g.kind === 'ssh' && g.serverId === hold.serverId)
    name =
      servers.find((server) => server.id === hold.serverId)?.alias ??
      (grant?.kind === 'ssh' ? grant.name : undefined) ??
      hold.serverId
  } else if (hold.kind === 'channel') {
    const channel = channels.find((item) => item.channelKey === hold.channelKey)
    name = channel ? pluginText(channel.title, channel.pluginTitle, i18n.language) : hold.channelKey
  } else {
    name = bot.webhooks?.find((hook) => hook.id === hold.webhookId)?.name ?? hold.webhookId
  }

  const lower = () => {
    if (hold.kind === 'ssh') {
      const kept = bot.grants.filter((g) => g.kind !== 'ssh' || g.serverId !== hold.serverId)
      return update(bot.id, { grants: kept })
    }
    if (hold.kind === 'channel') return bindChannel(bot.id, hold.channelKey, { maxLevel: 'read' })
    return updateWebhook(bot.id, hold.webhookId, { maxLevel: 'read' })
  }
  const line =
    hold.kind === 'ssh'
      ? t(hold.was ? 'held.ssh' : 'held.sshUnknown', { name: bot.name })
      : t(hold.was ? 'held.entry' : 'held.entryUnknown', { name: bot.name })

  return (
    <PlainRow name={name} line={line}>
      <div className="kbs-space-acts">
        <SetButton disabled={busy} onClick={() => run(confirmGrant(bot.id, hold))}>
          {t(hold.kind === 'ssh' ? 'held.allowSsh' : 'held.allowEntry')}
        </SetButton>
        <SetButton variant="ghost" disabled={busy} onClick={() => run(lower())}>
          {t(hold.kind === 'ssh' ? 'held.remove' : 'held.keepRead')}
        </SetButton>
      </div>
    </PlainRow>
  )
}
