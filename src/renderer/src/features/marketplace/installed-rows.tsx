// One row for everything that is installed, on Installed as in a search: what it is and who made
// it, who uses it or what it does, how it is doing with the way to put it right, and its switch.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { InstalledCard } from '@shared/market-cards'
import type { InstalledAvatarPack } from '@shared/avatar-packs'
import type { InstalledBotTemplate } from '@shared/bot-templates'
import type { InstalledMarketRole } from '@shared/role-templates'
import { isForChosenBots, type BotToolKind } from '@shared/bot-tools'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { summarizeListDescription } from '@shared/marketplace-discover'
import { PROTOCOL_BRIDGE_PLUGIN_ID, type NativePluginRecord } from '@shared/native-plugins'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { BUILTIN_THEME_ID } from '@shared/themes'
import type { AgentId } from '@shared/thread'
import type { WireWorkflowEntry } from '@shared/workflow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { setCardEnabled } from '@renderer/stores/market-cards'
import { setMarketRoleEnabled } from '@renderer/stores/market-templates'
import { openNewBotFromTemplate, useBotsFromTemplate } from './template-get'
import { useThemesStore } from '@renderer/stores/themes'
import { setServerOn, setSkillOn } from './actions'
import { useBotsHere, useBotsOf, useWhoCanUse } from './bots-here'
import { HighlightedText } from './highlighted-text'
import { useAgentName, useChoosableAgents, useMcpState } from './hooks'
import type { HereThing } from './installed-things'
import { UseHereButton } from './installed-use-here'
import { signInState, type HereUpdate, type InstalledWork } from './installed-work'
import { SignInButton, UpdateButton } from './installed-work-buttons'
import { InstalledItemPart, type MarketCardKind } from './item-parts'
import { isLinked } from './service-site'
import { MadeBy } from './market-person'
import { flowSteps, useStepsLine } from './flow-steps'
import { MarketButton, MarketStatus } from './market-ui'
import { glideMarketRows, opens } from './market-rows'
import { usePluginItemOff } from './plugin-hooks'
import { TurnOnRecalledDialog } from './plugin-recall'
import { usePluginSwitch } from './plugin-recall-hooks'
import { setWorkflowEnabled } from './workflow-actions'
import { listingOrigin } from './workflow-model'
import { nameList, wearTheme, usePackUsers } from './installed-parts'

interface RowState {
  tone: 'ok' | 'off' | 'warn' | 'new'
  text: string
  /** More about it, shown on hover. */
  title?: string | null
}

const PART_KIND: Record<HereThing['is'], MarketCardKind> = {
  mcp: 'mcp',
  skill: 'skill',
  workflow: 'workflow',
  plugin: 'plugin',
  native: 'plugin',
  theme: 'theme',
  pack: 'avatarPack',
  card: 'card',
  botTemplate: 'botTemplate',
  role: 'role',
}

/** Keeps a press on a row's own controls from opening the row. */
const still = {
  onClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  onKeyDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
}

/** A list of rows in one frame, with the hover fill gliding between them. */
export function RowList({ children }: { children: ReactNode }) {
  return (
    <div ref={glideMarketRows} className="mkt-have">
      {children}
    </div>
  )
}

function Row({
  thing,
  query,
  tag,
  off = false,
  middle,
  state,
  fix,
  end,
  version,
}: {
  thing: HereThing
  query?: string
  /** A word beside its name, such as for a plugin added from a folder. */
  tag?: string | null
  off?: boolean
  middle: ReactNode
  state: RowState
  fix?: ReactNode
  end?: ReactNode
  version?: string | null
}) {
  const { t } = useTranslation('marketplace')
  const kind = PART_KIND[thing.is]
  const status = <MarketStatus tone={state.tone}>{state.text}</MarketStatus>
  return (
    <InstalledItemPart
      place="list"
      kind={kind}
      kindName={t(`market.one.${kind}`)}
      name={thing.name}
      publisher={thing.maker.name}
      verified={thing.maker.verified}
      description={thing.line}
      version={version}
      tag={tag}
      on={!off}
      status={state.text}
      tone={state.tone === 'new' ? 'update' : state.tone}
      parts={{ icon: thing.tile, about: middle, status, step: fix, switch: end }}
      onOpen={thing.open}
    >
      <div className="mkt-row" data-off={off ? '' : undefined} {...opens(thing.open)}>
        {thing.tile}
        <div>
          <b title={thing.name}>
            <HighlightedText text={thing.name} query={query} />
            {tag && <span className="mkt-row__tag">{tag}</span>}
          </b>
          <small>
            <MadeBy maker={thing.maker} tab="installed" />
          </small>
        </div>
        {middle}
        <span className="mkt-row__state" title={state.title ?? undefined}>
          {status}
        </span>
        <span className="mkt-row__a" {...still}>
          {fix}
        </span>
        <span {...still}>{end}</span>
      </div>
    </InstalledItemPart>
  )
}

/** Something that is here, as its row. */
export function HereRow({
  thing,
  work,
  query,
  said,
}: {
  thing: HereThing
  work: InstalledWork
  query?: string
  /** What the row says in place of "On" while nothing about it matters more. */
  said?: string | null
}) {
  switch (thing.is) {
    case 'mcp':
      return <ServerRow thing={thing} server={thing.server} work={work} query={query} />
    case 'skill':
      return <SkillRow thing={thing} skill={thing.skill} work={work} query={query} said={said} />
    case 'workflow':
      return <WorkflowRow thing={thing} entry={thing.entry} work={work} query={query} />
    case 'plugin':
      return <PluginRow thing={thing} plugin={thing.plugin} work={work} query={query} />
    case 'native':
      return <NativeRow thing={thing} native={thing.native} work={work} query={query} />
    case 'theme':
      return <ThemeRow thing={thing} work={work} query={query} />
    case 'pack':
      return <PackRow thing={thing} pack={thing.pack} query={query} />
    case 'card':
      return <CardRow thing={thing} card={thing.card} work={work} query={query} />
    case 'botTemplate':
      return <BotTemplateRow thing={thing} template={thing.template} work={work} query={query} />
    case 'role':
      return <MarketRoleRow thing={thing} role={thing.role} work={work} query={query} />
  }
}

interface RowOf {
  thing: HereThing
  work: InstalledWork
  query?: string
}

/** What an update says in a row: the version, or that there is a newer one. */
function useUpdateWord(): (update: HereUpdate) => string {
  const { t } = useTranslation('marketplace')
  return (update) =>
    update.act === 'sync'
      ? t('skills.source.changed')
      : update.to
        ? t('market.is.updateReady', { version: update.to })
        : t('market.is.newer')
}

/**
 * A pending action comes first, then Off for disabled items, then a newer version, or what the
 * kind itself has to say.
 */
function useRowState(
  { thing, work }: RowOf,
  off: boolean,
  fine: { state: RowState; fix?: ReactNode },
): { off: boolean; state: RowState; fix: ReactNode } {
  const { t } = useTranslation('marketplace')
  const updateWord = useUpdateWord()
  const waits = work.waiting.get(thing.key)
  if (waits) {
    return {
      off,
      state: { tone: 'warn', text: waits.line, title: waits.note },
      fix: waits.action,
    }
  }
  if (off) return { off, state: { tone: 'off', text: t('market.is.off') }, fix: null }
  const update = work.updates.get(thing.key)
  if (update) {
    return {
      off,
      state: { tone: 'new', text: updateWord(update) },
      fix: <UpdateButton update={update} work={work} />,
    }
  }
  return { off, state: fine.state, fix: fine.fix ?? null }
}

function ServerRow({ server, ...row }: RowOf & { server: MarketServer }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const check = useMcpState(server)
  const raw = scope.useMarketplaceStore((s) => s.mcpChecks[server.id])
  const connection = scope.useMarketplaceStore((s) => s.connections?.[server.id])
  const pluginOff = usePluginItemOff(server.id)
  const linked = isLinked(server.spec)
  const account = connection?.state === 'connected' ? connection.account : null
  const tools = check?.state === 'connected' ? check.tools : null
  const never = signInState(server, raw, connection) === 'never'
  const shown = useRowState(row, !server.on, {
    state: never
      ? { tone: 'off', text: t('market.is.notConnected') }
      : check?.state === 'checking'
        ? { tone: 'off', text: t('mcp.state.checking') }
        : {
            tone: 'ok',
            text: account
              ? t('market.is.connectedAs', { who: account })
              : t(linked ? 'market.is.connected' : 'market.is.on'),
            title: tools === null ? null : t('market.item.nTools', { count: tools, value: tools }),
          },
    fix: never ? <SignInButton server={server} never onOpen={row.thing.open} /> : null,
  })
  return (
    <Row
      {...row}
      {...shown}
      version={server.version}
      middle={<WhoUses kind="mcp" item={server} />}
      end={
        <SettingSwitch
          label={t('listing.switch', { name: row.thing.name })}
          checked={server.on}
          disabled={pluginOff || row.work.offline}
          onChange={(on) => void setServerOn(scope, server.id, on)}
        />
      }
    />
  )
}

function SkillRow({ skill, said, ...row }: RowOf & { skill: MarketSkill; said?: string | null }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const pluginOff = usePluginItemOff(skill.id)
  const source = scope.useMarketplaceStore((s) => s.localSkillSources[skill.id])
  const trouble =
    source?.state === 'missing' || source?.state === 'unreadable'
      ? source.state
      : source?.problem
        ? 'blocked'
        : null
  const shown = useRowState(row, !skill.on, {
    state: trouble
      ? {
          tone: 'warn',
          text: t(`skills.source.${trouble}`),
          title: t(`skills.source.${trouble}Note`, { reason: source?.problem ?? '' }),
        }
      : { tone: 'ok', text: said ?? t('market.is.on') },
  })
  return (
    <Row
      {...row}
      {...shown}
      version={skill.version}
      middle={<WhoUses kind="skill" item={skill} />}
      end={
        <SettingSwitch
          label={t('listing.switch', { name: row.thing.name })}
          checked={skill.on}
          disabled={pluginOff || row.work.offline}
          onChange={(on) => void setSkillOn(scope, skill.id, on)}
        />
      }
    />
  )
}

function WorkflowRow({ entry, ...row }: RowOf & { entry: WireWorkflowEntry }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const line = useStepsLine()
  const version = listingOrigin(entry)?.version ?? null
  const shown = useRowState(row, entry.enabled === false, {
    state: {
      tone: 'ok',
      text: version ? t('market.is.approved', { version }) : t('market.is.on'),
    },
  })
  const steps = flowSteps(entry.workflow?.steps ?? [])
  return (
    <Row
      {...row}
      {...shown}
      version={version}
      middle={<Middle text={steps.length > 0 ? line(steps) : row.thing.line} />}
      end={
        <SettingSwitch
          label={t('listing.switch', { name: row.thing.name })}
          checked={entry.enabled !== false}
          disabled={row.work.offline}
          onChange={(on) => void setWorkflowEnabled(scope, entry.id, on)}
        />
      }
    />
  )
}

function PluginRow({ plugin, ...row }: RowOf & { plugin: InstalledKettuPlugin }) {
  const { t } = useTranslation('marketplace')
  const { setOn, dialog } = usePluginSwitch(plugin)
  const shown = useRowState(row, !plugin.enabled, {
    state: { tone: 'ok', text: plugin.status || t('market.is.on') },
  })
  return (
    <Row
      {...row}
      {...shown}
      version={plugin.contents.version}
      tag={plugin.development ? t('plugin.install.dev') : null}
      middle={<Middle text={row.thing.line} />}
      end={
        <>
          <SettingSwitch
            label={t('listing.switch', { name: row.thing.name })}
            checked={plugin.enabled}
            disabled={row.work.offline}
            onChange={setOn}
          />
          {dialog}
        </>
      }
    />
  )
}

/** One of Kettu's plugins with a program of its own, which only this computer runs. */
function NativeRow({ native, ...row }: RowOf & { native: NativePluginRecord }) {
  const { t } = useTranslation('marketplace')
  const [busy, setBusy] = useState(false)
  const [asking, setAsking] = useState(false)
  const here = native.installState === 'installed'
  const recalled = native.recall?.stopped ? native.recall : null
  const { name } = row.thing
  const toggle = async (next: boolean, acceptRecall?: string) => {
    setBusy(true)
    try {
      await window.kettu.nativePlugins.setEnabled(native.id, next, acceptRecall)
    } catch (error) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(false)
    }
  }
  const { installProgress: progress } = native
  const shown = useRowState(row, here && !native.enabled, {
    state: !here
      ? {
          tone: 'new',
          text:
            progress?.stage === 'verifying'
              ? t('nativePlugins.verifying')
              : `${t('market.is.installing')} ${progress?.percent ?? 0}%`,
        }
      : native.updateAvailable && native.updateDeferred
        ? { tone: 'new', text: t('updates.afterDisconnectShort') }
        : { tone: 'ok', text: native.runDetail || t('market.is.on') },
  })
  return (
    <Row
      {...row}
      {...shown}
      version={native.installedVersion ?? native.manifest.version}
      middle={<Middle text={row.thing.line} />}
      end={
        // The bridge other computers connect through is turned off on its own page.
        native.id !== PROTOCOL_BRIDGE_PLUGIN_ID && (
          <>
            <SettingSwitch
              label={t('listing.switch', { name })}
              checked={native.enabled}
              disabled={busy || !here}
              onChange={(next) => {
                if (next && recalled) setAsking(true)
                else void toggle(next)
              }}
            />
            {recalled && (
              <TurnOnRecalledDialog
                name={name}
                recall={recalled}
                open={asking}
                onOpenChange={setAsking}
                action={() => toggle(true, recalled.id)}
              />
            )}
          </>
        )
      }
    />
  )
}

function ThemeRow(row: RowOf) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const { thing } = row
  const theme = thing.is === 'theme' ? thing.theme : null
  const id = theme?.id ?? BUILTIN_THEME_ID
  const chosen = useThemesStore((s) => s.state.chosen)
  const inUse = hostId === null && chosen === id
  const shown = useRowState(row, false, {
    state: inUse
      ? { tone: 'ok', text: t('market.is.inUse') }
      : { tone: 'off', text: t(theme ? 'market.is.installed' : 'market.installed.builtIn') },
  })
  return (
    <Row
      {...row}
      {...shown}
      version={theme?.marketplace?.version}
      middle={<Middle text={t('market.one.theme')} />}
      end={
        inUse ? null : hostId === null ? (
          <MarketButton
            deed="own"
            className="mkt-wide"
            aria-label={t('row.action', { action: t('market.do.use'), name: thing.name })}
            onClick={() => wearTheme(id)}
          >
            {t('market.do.use')}
          </MarketButton>
        ) : (
          theme?.marketplace && <UseHereButton theme={theme} name={thing.name} />
        )
      }
    />
  )
}

function PackRow({ pack, ...row }: Omit<RowOf, 'work'> & { pack: InstalledAvatarPack }) {
  const { t } = useTranslation('marketplace')
  const bots = usePackUsers(pack)
  return (
    <Row
      {...row}
      version={pack.version}
      state={
        bots > 0
          ? { tone: 'ok', text: t('market.is.inUseByBot', { count: bots, value: bots }) }
          : { tone: 'off', text: t('market.is.unused') }
      }
      middle={<Middle text={t('market.one.avatarPack')} />}
    />
  )
}

function CardRow({ card, ...row }: RowOf & { card: InstalledCard }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const shown = useRowState(row, !card.enabled, {
    state: { tone: 'ok', text: t('market.is.on') },
  })
  return (
    <Row
      {...row}
      {...shown}
      version={card.version}
      middle={<Middle text={row.thing.line} />}
      end={
        <SettingSwitch
          label={t('listing.switch', { name: row.thing.name })}
          checked={card.enabled}
          disabled={row.work.offline}
          onChange={(on) =>
            void setCardEnabled(hostId, card.ref, on).catch((error: unknown) =>
              toast(errorMessage(error), undefined, { tone: 'warning' }),
            )
          }
        />
      }
    />
  )
}

function BotTemplateRow({ template, ...row }: RowOf & { template: InstalledBotTemplate }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const agentsById = scope.useAgentsStore((s) => s.byId)
  const listingId = template.source.kind === 'marketplace' ? template.source.listingId : null
  const createdBots = useBotsFromTemplate(template.id, listingId)
  const fallbackAgent = (Object.values(agentsById).find(
    (a) => a !== undefined && a.registered !== false && a.uninstalled !== true,
  )?.id ?? 'claude-code') as AgentId
  const shown = useRowState(row, false, {
    state:
      createdBots.length > 0
        ? { tone: 'ok', text: t('templates.usedByBots', { count: createdBots.length }) }
        : { tone: 'off', text: t('templates.downloaded') },
  })
  return (
    <Row
      {...row}
      {...shown}
      version={template.version}
      middle={<Middle text={row.thing.line ?? t('market.one.botTemplate')} />}
      end={
        <MarketButton
          deed="own"
          disabled={row.work.offline}
          onClick={() => void openNewBotFromTemplate(template, hostId, fallbackAgent)}
        >
          {t('templates.createBotShort')}
        </MarketButton>
      }
    />
  )
}

function MarketRoleRow({ role, ...row }: RowOf & { role: InstalledMarketRole }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const shown = useRowState(row, !role.enabled, {
    state: { tone: 'ok', text: t('market.is.on') },
  })
  return (
    <Row
      {...row}
      {...shown}
      version={role.version}
      middle={<Middle text={row.thing.line ?? t('market.one.role')} />}
      end={
        <SettingSwitch
          label={t('listing.switch', { name: row.thing.name })}
          checked={role.enabled}
          disabled={row.work.offline}
          onChange={(on) =>
            void setMarketRoleEnabled(hostId, role.id, on).catch((error: unknown) =>
              toast(errorMessage(error), undefined, { tone: 'warning' }),
            )
          }
        />
      }
    />
  )
}

function Middle({ text }: { text: string | null }) {
  const line = summarizeListDescription(text)
  return (
    <span className="mkt-who">
      <span title={line ?? undefined}>{line}</span>
    </span>
  )
}

/** Who can use a server or a skill: every agent, the ones named, or only chosen Bots. */
function WhoUses(props: { kind: BotToolKind; item: MarketServer | MarketSkill }) {
  return isForChosenBots(props.item) ? (
    <BotsUse {...props} />
  ) : (
    <AgentsUse agents={props.item.agents} />
  )
}

function BotsUse({ kind, item }: { kind: BotToolKind; item: MarketServer | MarketSkill }) {
  const having = useBotsOf(kind, item)
  const all = useBotsHere()
  const words = useWhoCanUse(kind, item)
  const names = nameList(having.map((bot) => bot.name))
  return (
    <span className="mkt-who" title={all.length > 0 ? names : undefined}>
      {having.slice(0, 3).map((bot) => (
        <BotAvatar key={bot.id} avatar={bot.avatar} name={bot.name} botId={bot.id} size={16} />
      ))}
      <span>{words}</span>
    </span>
  )
}

export function AgentsUse({
  agents,
  named = false,
}: {
  agents: 'all' | readonly AgentId[]
  /** Says which, even where they are all there is: the thing is kept by them, not given to them. */
  named?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const choosable = useChoosableAgents()
  const agentName = useAgentName()
  const everyone =
    agents === 'all' ||
    (!named && choosable.length > 0 && choosable.every((agent) => agents.includes(agent.id)))
  const ids = everyone ? choosable.map((agent) => agent.id) : [...agents]
  const names = nameList(ids.map((id) => agentName(id)))
  return (
    <span className="mkt-who" title={names || undefined}>
      {ids.slice(0, 3).map((id) => (
        <AgentMark key={id} agent={id} size={14} hostId={hostId} dot={null} />
      ))}
      <span>
        {everyone
          ? t('market.item.allAgents')
          : ids.length === 0
            ? t('redesign.installed.noAgents')
            : ids.length <= 2
              ? names
              : t('installedView.agentsCount', { count: ids.length })}
      </span>
    </span>
  )
}
