// Who can use a skill or an MCP server: every session, or only the Bots picked here.

import { useTranslation } from 'react-i18next'
import { botToolOf, isForChosenBots } from '@shared/bot-tools'
import type { BotView } from '@shared/bots'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { SelectFace } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostAway } from '@renderer/stores/window-host'
import { setServerAgents, setSkillAgents } from './actions'
import { useBotsHere, useBotsOf, useWhoCanUse } from './bots-here'

type Kept = { kind: 'skill'; item: MarketSkill } | { kind: 'mcp'; item: MarketServer }

/** The choice on an item's page. Absent where the computer's Kettu gives Bots no tools of their own. */
export function WhoCanUseMenu({ kind, item }: Kept) {
  const { t } = useTranslation('bots')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const bots = useBotsHere()
  const having = useBotsOf(kind, item)
  const value = useWhoCanUse(kind, item)
  const chosen = isForChosenBots(item)
  if (bots.length === 0 && !chosen) return null

  const setAgents = (agents: 'all' | []) =>
    kind === 'skill'
      ? setSkillAgents(scope, item.id, agents)
      : setServerAgents(scope, item.id, agents)
  const toggle = async (bot: BotView, on: boolean) => {
    const own = botToolOf(kind, item, chosen ? undefined : 'computer')
    try {
      await useBotsStore
        .getState()
        .update(bot.id, { toolsEdit: on ? { put: [own] } : { remove: [own] } })
      // The Bot has it before everyone else loses it.
      if (!chosen) await setAgents([])
    } catch (error) {
      toast(t('tools.failed', { error: errorMessage(error) }), undefined, { tone: 'warning' })
    }
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={offline}
        aria-label={`${t(kind === 'mcp' ? 'tools.who.scope' : 'tools.who.label')}: ${value}`}
        className="ui-ss-select k-select mx-who-select"
      >
        <SelectFace value={value} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-(--anchor-width) min-w-55">
        <DropdownMenuCheckboxItem
          checked={!chosen}
          onCheckedChange={() => {
            if (chosen) void setAgents('all')
          }}
        >
          {t('tools.who.all')}
        </DropdownMenuCheckboxItem>
        {bots.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('tools.who.chosen')}</DropdownMenuLabel>
              {bots.map((bot) => {
                const on = chosen && having.some((other) => other.id === bot.id)
                return (
                  <DropdownMenuCheckboxItem
                    key={bot.id}
                    checked={on}
                    closeOnClick={false}
                    onCheckedChange={(next) => void toggle(bot, next)}
                  >
                    <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={20} />
                    <span className="truncate">{bot.name}</span>
                  </DropdownMenuCheckboxItem>
                )
              })}
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The Bots an item is only for, in the list of what is installed. */
export function BotsWhoUse({ kind, item }: Kept) {
  const { t } = useTranslation('bots')
  const bots = useBotsOf(kind, item)
  if (bots.length === 0) return <span className="mk5-who">{t('tools.who.none')}</span>
  const names = bots.map((bot) => bot.name).join(t('delete.sep'))
  return (
    <span className="mk5-who" title={names}>
      <span className="mk5-who__marks" aria-hidden="true">
        {bots.slice(0, 3).map((bot) => (
          <BotAvatar key={bot.id} avatar={bot.avatar} name={bot.name} botId={bot.id} size={16} />
        ))}
      </span>
      <span className="truncate">
        {bots.length <= 2 ? names : t('tools.who.many', { count: bots.length })}
      </span>
    </span>
  )
}

/** The choice as a row of a server's page. */
export function WhoCanUseRow({ server }: { server: MarketServer }) {
  const { t } = useTranslation('bots')
  const bots = useBotsHere()
  if (bots.length === 0 && !isForChosenBots(server)) return null
  return (
    <div className="mx-row" data-plain="">
      <div className="mx-row__text">
        <b>{t('tools.who.scope')}</b>
      </div>
      <div className="mx-row__end">
        <WhoCanUseMenu kind="mcp" item={server} />
      </div>
    </div>
  )
}
