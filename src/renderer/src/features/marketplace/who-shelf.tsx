// Who has a skill or an MCP server: the agents, and the sessions of every project, of some, or of
// the Bots picked here alone. Each is a line whose end is the choice in effect.

import { useState, type ReactNode } from 'react'
import { BotIcon, Folder01Icon, UserMultipleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { botToolOf, isForChosenBots } from '@shared/bot-tools'
import type { BotView } from '@shared/bots'
import { DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { errorMessage } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { setServerAgents, setSkillAgents, type AgentChoice } from './actions'
import { useBotsHere, useBotsOf } from './bots-here'
import { useAgentName, useChoosableAgents } from './hooks'
import { nameList } from './installed-parts'
import { MarketChoice, MarketPick, Shelf, Tray, TrayLine } from './market-ui'
import { ProjectsDialog, type ProjectsOf } from './projects-choice'

/** The agents of a choice in a word: all of them, their names, or how many. */
function useAgentsWord(): (agents: AgentChoice) => string {
  const { t } = useTranslation('marketplace')
  const agentName = useAgentName()
  return (agents) => {
    if (agents === 'all') return t('market.item.allAgents')
    if (agents.length > 3) {
      return t('market.item.nAgents', { count: agents.length, value: agents.length })
    }
    return nameList(agents.map((agent) => agentName(agent)))
  }
}

/** The agents that have it: all, those added later too, or the ones picked. */
export function AgentsPick({
  value,
  forSkills = false,
  disabled = false,
  onChange,
}: {
  value: AgentChoice
  forSkills?: boolean
  disabled?: boolean
  onChange: (agents: AgentChoice) => void
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const word = useAgentsWord()
  const agents = useChoosableAgents().filter((agent) => !(forSkills && agent.skills === false))
  const picked = value === 'all' ? [] : value
  return (
    <MarketPick
      label={word(value)}
      menuLabel={t('market.item.agents')}
      className={disabled ? 'pointer-events-none opacity-60' : undefined}
    >
      {(close) => (
        <>
          <MarketChoice
            on={value === 'all'}
            label={t('market.item.allAgents')}
            onSelect={() => {
              close()
              onChange('all')
            }}
          />
          {agents.length > 0 && <DropdownMenuSeparator />}
          {agents.map((agent) => {
            const on = picked.includes(agent.id)
            return (
              <MarketChoice
                key={agent.id}
                on={on}
                mark={<AgentMark agent={agent.id} size={15} hostId={hostId} dot={null} />}
                label={agent.name}
                onSelect={() => {
                  const next = on ? picked.filter((id) => id !== agent.id) : [...picked, agent.id]
                  // Nobody at all is what a thing only for some Bots says, so the last one leaves
                  // it with everyone.
                  onChange(next.length > 0 ? next : 'all')
                }}
              />
            )
          })}
        </>
      )}
    </MarketPick>
  )
}

/** The agents something new goes to, as a line of a dialog. */
export function AgentsLine(props: Parameters<typeof AgentsPick>[0]) {
  const { t } = useTranslation('marketplace')
  return (
    <TrayLine icon={UserMultipleIcon} title={t('market.item.agents')}>
      <AgentsPick {...props} />
    </TrayLine>
  )
}

/** The sessions that have it: every one, those of some projects, or the Bots picked. */
function SessionsPick({ onProjects, ...of }: ProjectsOf & { onProjects: () => void }) {
  const { t } = useTranslation(['marketplace', 'bots'])
  const scope = useHostScope()
  const bots = useBotsHere()
  const having = useBotsOf(of.kind, of.item)
  const chosen = isForChosenBots(of.item)
  const projects = of.item.projects
  const setAgents = (agents: 'all' | []) =>
    of.kind === 'skill'
      ? setSkillAgents(scope, of.item.id, agents)
      : setServerAgents(scope, of.item.id, agents)
  const toggle = async (bot: BotView, on: boolean) => {
    const own = botToolOf(of.kind, of.item, chosen ? undefined : 'computer')
    try {
      await useBotsStore
        .getState()
        .update(bot.id, { toolsEdit: on ? { put: [own] } : { remove: [own] } })
      // The Bot has it before everyone else loses it.
      if (!chosen) await setAgents([])
    } catch (error) {
      toast(t('bots:tools.failed', { error: errorMessage(error) }), undefined, { tone: 'warning' })
    }
  }
  const word = chosen
    ? having.length === 0
      ? t('bots:tools.who.none')
      : having.length === 1
        ? t('marketplace:market.item.only', { name: having[0]!.name })
        : t('marketplace:market.item.nBots', { count: having.length, value: having.length })
    : projects
      ? t(
          projects.mode === 'only'
            ? 'marketplace:market.item.onlyProjects'
            : 'marketplace:market.item.exceptProjects',
          { count: projects.paths.length, value: projects.paths.length },
        )
      : t('marketplace:market.item.everySession')
  return (
    <MarketPick label={word} menuLabel={t('marketplace:market.item.sessions')}>
      {(close) => (
        <>
          <MarketChoice
            on={!chosen && !projects}
            label={t('marketplace:market.item.everySession')}
            onSelect={() => {
              close()
              if (chosen) void setAgents('all')
              if (projects) onProjects()
            }}
          />
          {!chosen && (
            <MarketChoice
              icon={Folder01Icon}
              label={t('marketplace:market.item.someProjects')}
              onSelect={() => {
                close()
                onProjects()
              }}
            />
          )}
          {bots.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <div className="mkt-menu-head">{t('marketplace:market.item.onlyBots')}</div>
              {bots.map((bot) => {
                const on = chosen && having.some((other) => other.id === bot.id)
                return (
                  <MarketChoice
                    key={bot.id}
                    on={on}
                    mark={
                      <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={18} />
                    }
                    label={bot.name}
                    onSelect={() => void toggle(bot, !on)}
                  />
                )
              })}
            </>
          )}
        </>
      )}
    </MarketPick>
  )
}

/** The part of an installed thing's page that says who has it; `children` are lines of its own. */
export function WhoShelf({
  name,
  children,
  ...of
}: ProjectsOf & { name: string; children?: ReactNode }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [projects, setProjects] = useState(false)
  const chosen = isForChosenBots(of.item)
  return (
    <Shelf title={t('market.item.whoCanUse')}>
      <Tray>
        {!chosen && (
          <TrayLine icon={UserMultipleIcon} title={t('market.item.agents')}>
            <AgentsPick
              value={of.item.agents}
              forSkills={of.kind === 'skill'}
              onChange={(agents) =>
                void (of.kind === 'skill'
                  ? setSkillAgents(scope, of.item.id, agents)
                  : setServerAgents(scope, of.item.id, agents))
              }
            />
          </TrayLine>
        )}
        <TrayLine icon={BotIcon} title={t('market.item.sessions')}>
          <SessionsPick {...of} onProjects={() => setProjects(true)} />
        </TrayLine>
        {children}
      </Tray>
      <ProjectsDialog {...of} name={name} open={projects} onOpenChange={setProjects} />
    </Shelf>
  )
}
