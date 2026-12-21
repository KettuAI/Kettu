// Settings › Permissions: the MCP tools each Bot on this computer was allowed to use always, the
// one place they are listed and revoked.

import { useState } from 'react'
import { Wrench01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { removeBotMcpToolGrant } from '@shared/bot-grants'
import type { BotMcpToolGrant } from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { ensureBotHostRoute, formatBotHostError } from '@renderer/lib/bot-ui-state'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton } from './controls'
import { EmptyRow, RowGroup } from './rows'

export function BotMcpToolGrants() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const update = useBotsStore((s) => s.update)
  const [busy, setBusy] = useState<string | null>(null)

  const rows = Object.values(byId)
    .filter((bot) => (homes[bot.id] ?? null) === scope.hostId)
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((bot) =>
      (bot.grants ?? [])
        .filter((grant): grant is BotMcpToolGrant => grant.kind === 'mcp_tool')
        .map((grant) => ({ bot, grant })),
    )

  const revoke = async (botId: string, server: string, tool: string) => {
    const key = `${botId}\0${server}\0${tool}`
    if (busy !== null) return
    setBusy(key)
    try {
      const latest = useBotsStore.getState().byId[botId]?.grants ?? []
      ensureBotHostRoute(botId)
      await update(botId, { grants: removeBotMcpToolGrant(latest, server, tool) })
    } catch (error) {
      toast(formatBotHostError(error).message, undefined, { tone: 'warning' })
    } finally {
      setBusy(null)
    }
  }

  return (
    <RowGroup>
      {rows.length === 0 ? (
        <div className="k-row">
          <EmptyRow title={t('botMcpTools.empty')} hint={t('botMcpTools.emptyHint')} />
        </div>
      ) : (
        rows.map(({ bot, grant }) => (
          <div key={`${bot.id}:${grant.server}:${grant.tool}`} className="k-row">
            <div className="ui-sg-row kbg-row">
              <span className="kbg-row__lead" aria-hidden>
                <Icon icon={Wrench01Icon} size={16} />
              </span>
              <span className="ui-sg-label">
                <b>{`${grant.server} · ${grant.tool}`}</b>
                <small className="inline-flex items-center gap-1.5">
                  <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={14} />
                  {t('botMcpTools.line', { name: bot.name })}
                </small>
              </span>
              <span className="ui-sg-control">
                <SetButton
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => void revoke(bot.id, grant.server, grant.tool)}
                >
                  {t('botMcpTools.revoke')}
                </SetButton>
              </span>
            </div>
          </div>
        ))
      )}
    </RowGroup>
  )
}
