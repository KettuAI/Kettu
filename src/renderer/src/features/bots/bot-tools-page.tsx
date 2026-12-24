// A Bot's skills and MCP page: what it has of its own, and the one switch for what the computer has.

import { useState, type ReactNode } from 'react'
import { Add01Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotToolItem } from '@shared/bot-tools'
import type { BotView } from '@shared/bots'
import { listingIdOf } from '@shared/market-community'
import { catalogSkillId } from '@shared/marketplace'
import { harnessOf } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { toast } from '@renderer/components/ui/toast'
import {
  bringBackSkill,
  editServers,
  keptServers,
  keptSkills,
  setServerOn,
  setSkillOn,
} from '@renderer/features/marketplace/actions'
import { useConnection } from '@renderer/features/marketplace/hooks'
import { McpSignIn } from '@renderer/features/marketplace/mcp-sign-in'
import { ItemTile } from '@renderer/features/marketplace/tiles'
import { IconAction, SetButton, SettingSwitch } from '@renderer/features/settings/controls'
import { EmptyRow, RowGroup } from '@renderer/features/settings/rows'
import { errorMessage } from '@renderer/lib/host'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { HostScopeContext, scopeOfHost, useHostScope } from '@renderer/stores/host-scope'
import {
  allTools,
  isForEveryone,
  keptTool,
  missingToolText,
  toolKey,
  toolOrigin,
  useBotMarket,
  useKeptToolText,
  useMarketVisit,
  useToolLibrary,
  type KeptTool,
} from './bot-tools-model'
import '@renderer/features/marketplace/marketplace.css'
import './bot-tools.css'

const BotToolsAddDialog = lazyPart(() =>
  import('./bot-tools-add-dialog').then((module) => ({ default: module.BotToolsAddDialog })),
)

const STACKED = 4

const warn = (text: string): void => void toast(text, undefined, { tone: 'warning' })

/** Add, at the right of the page's head. */
export function BotToolsAdd({ bot, home }: { bot: BotView; home: string | null }) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState(false)
  if (bot.ownTools === undefined) return null
  return (
    <>
      <SetButton icon={<Icon icon={Add01Icon} size={14} />} onClick={() => setOpen(true)}>
        {t('tools.add')}
      </SetButton>
      {open && <AddDialog bot={bot} home={home} onClose={() => setOpen(false)} />}
    </>
  )
}

function AddDialog(props: {
  bot: BotView
  home: string | null
  initialQuery?: string
  onClose: () => void
}) {
  const { home, ...rest } = props
  const market = useBotMarket(props.bot, home)
  return (
    <PartBoundary>
      <HostScopeContext.Provider value={market}>
        <BotToolsAddDialog {...rest} />
      </HostScopeContext.Provider>
    </PartBoundary>
  )
}

export function BotToolsPage({ bot, home }: { bot: BotView; home: string | null }) {
  const { t } = useTranslation('bots')
  if (bot.ownTools === undefined) {
    return (
      <RowGroup>
        <EmptyRow title={t('tools.oldKettu')} hint={t('tools.oldKettuHint', { name: bot.name })} />
      </RowGroup>
    )
  }
  return (
    <HostScopeContext.Provider value={scopeOfHost(home)}>
      <Tools bot={bot} home={home} items={bot.ownTools} />
    </HostScopeContext.Provider>
  )
}

function Tools({ bot, home, items }: { bot: BotView; home: string | null; items: BotToolItem[] }) {
  const { t } = useTranslation('bots')
  const scope = useHostScope()
  useMarketVisit(scope)
  const library = useToolLibrary()
  const [find, setFind] = useState<string | null>(null)
  return (
    <>
      <RowGroup>
        {items.length === 0 ? (
          <EmptyRow
            title={t('tools.emptyTitle')}
            hint={bot.installedTools === false ? t('tools.emptyOff') : t('tools.emptyOn')}
          />
        ) : (
          items.map((item) => (
            <ToolRow
              key={toolKey(item.kind, item.id)}
              bot={bot}
              item={item}
              tool={keptTool(item, library)}
              loaded={library.loaded}
              install={setFind}
            />
          ))
        )}
      </RowGroup>
      <div className="kbt-installed">
        <InstalledCard bot={bot} home={home} own={items.length} />
      </div>
      {find !== null && (
        <AddDialog bot={bot} home={home} initialQuery={find} onClose={() => setFind(null)} />
      )}
    </>
  )
}

/** Whether the Marketplace can bring an item back by itself. */
function fromMarket(item: BotToolItem): boolean {
  if (item.source === 'catalog') return catalogSkillId(item.id) !== null
  if (item.source === 'kettu') return listingIdOf(item.id) !== null
  return item.source === 'registry'
}

function ToolRow({
  bot,
  item,
  tool,
  loaded,
  install,
}: {
  bot: BotView
  item: BotToolItem
  tool: KeptTool | null
  loaded: boolean
  install: (query: string) => void
}) {
  const { t } = useTranslation('bots')
  const scope = useHostScope()
  const keptText = useKeptToolText()
  const text = tool ? keptText(tool) : { ...missingToolText(item), line: '' }
  const connection = useConnection(tool?.kind === 'mcp' ? tool.kept.id : '')
  const check = scope.useMarketplaceStore((s) =>
    tool?.kind === 'mcp' ? s.mcpChecks[tool.kept.id] : undefined,
  )
  const { t: tm } = useTranslation('marketplace')

  let problem: string | null = null
  let fix: ReactNode = null
  if (!tool) {
    if (loaded) {
      problem = t('tools.missing')
      if (fromMarket(item)) {
        fix = (
          // The Marketplace finds a skill by the name in its file, not the title shown.
          <SetButton
            size="sm"
            onClick={() => install(item.kind === 'skill' ? item.name : text.title)}
          >
            {t('tools.install')}
          </SetButton>
        )
      }
    }
  } else if (!tool.kept.on) {
    problem = t('tools.off')
    const { kind, kept } = tool
    fix = (
      <SetButton
        size="sm"
        onClick={() =>
          void (kind === 'skill'
            ? setSkillOn(scope, kept.id, true)
            : setServerOn(scope, kept.id, true))
        }
      >
        {t('tools.turnOn')}
      </SetButton>
    )
  } else if (tool.kind === 'mcp' && connection && connection.state !== 'connected') {
    problem =
      connection.state === 'needs-reconnect'
        ? tm('connection.needsReconnect')
        : connection.state === 'error'
          ? tm('connection.error', { message: connection.message })
          : tm('connection.disconnected')
    fix = <McpSignIn server={tool.kept} label={t('tools.signIn')} />
  } else if (tool.kind === 'mcp' && check?.state === 'needs-sign-in' && !connection) {
    problem = tm('connection.disconnected')
    fix = <McpSignIn server={tool.kept} label={t('tools.signIn')} />
  } else if (tool.kind === 'mcp' && check?.state === 'error') {
    const serverId = tool.kept.id
    problem = tm('redesign.installed.connError')
    fix = (
      <SetButton
        size="sm"
        onClick={() =>
          void scope
            .request('market.checkMcp', { serverId })
            .catch(() => warn(tm('mcp.checkFailed')))
        }
      >
        {tm('mcp.retry')}
      </SetButton>
    )
  }

  return (
    <div className="ui-sg-row kbt-row">
      <ItemTile subject={text.subject} size="compact" />
      <span className="ui-sg-label">
        <b title={text.title}>{text.title}</b>
        <small data-problem={problem ? '' : undefined} title={problem ?? text.line}>
          {problem ?? text.line}
        </small>
      </span>
      <span className="ui-sg-control">
        {fix}
        {(tool || !loaded) && (
          <span className="kbt-row__origin">{t(`tools.origin.${toolOrigin(item)}`)}</span>
        )}
        <IconAction
          label={t('tools.remove', { name: text.title })}
          icon={Cancel01Icon}
          onClick={() => void removeTool(bot, item, tool, text.title)}
        />
      </span>
    </div>
  )

  async function removeTool(
    { id }: BotView,
    gone: BotToolItem,
    kept: KeptTool | null,
    name: string,
  ): Promise<void> {
    const { update } = useBotsStore.getState()
    try {
      await update(id, { toolsEdit: { remove: [gone], uninstall: true } })
    } catch (error) {
      warn(t('tools.failed', { error: errorMessage(error) }))
      return
    }
    const undo = async () => {
      try {
        if (kept?.kind === 'mcp' && !keptServers(scope).some((s) => s.id === kept.kept.id)) {
          await editServers(scope, { put: [kept.kept] })
        }
        if (kept?.kind === 'skill' && !keptSkills(scope).some((s) => s.id === kept.kept.id)) {
          await bringBackSkill(scope, kept.kept)
        }
        await update(id, { toolsEdit: { put: [gone] } })
      } catch (error) {
        warn(t('tools.failed', { error: errorMessage(error) }))
      }
    }
    toast(
      t('tools.removed', { name }),
      { label: t('tools.undo'), onClick: () => void undo() },
      { tone: 'success' },
    )
  }
}

/** The switch for what is installed on the computer, with what that is. */
function InstalledCard({ bot, home, own }: { bot: BotView; home: string | null; own: number }) {
  const { t } = useTranslation('bots')
  const { useMarketplaceStore } = useHostScope()
  const library = useToolLibrary()
  const keptText = useKeptToolText()
  const update = useBotsStore((s) => s.update)
  const on = bot.installedTools !== false
  const everyones = allTools(library).filter((tool) => isForEveryone(tool, bot))
  const agentSkills = useMarketplaceStore(
    (s) =>
      s.skills?.own.filter((skill) => skill.agentId === bot.agentId && skill.enabled).length ?? 0,
  )
  const agentServers = useMarketplaceStore(
    (s) =>
      s.discovery?.servers.filter(
        (row) =>
          row.existing.length === 0 && row.sources.some((from) => from.agentId === bot.agentId),
      ).length ?? 0,
  )
  const agent = agentName(bot.agentId, home)
  const harness = harnessOf(bot.agentId)
  const stays =
    harness === 'claude-code' || harness === 'codex'
      ? null
      : harness === 'opencode'
        ? t('tools.opencodeSkills')
        : t('tools.agentStays', { agent })
  const line = on
    ? t('tools.alsoOn', { agent, count: everyones.length + agentSkills + agentServers })
    : own > 0
      ? t('tools.alsoOff', { count: own })
      : t('tools.alsoOffNone')
  return (
    <RowGroup>
      <div className="ui-sg-row kbt-row">
        <span className="ui-sg-label">
          <b>{t('tools.also')}</b>
          <small>{line}</small>
          {stays && <small>{stays}</small>}
        </span>
        <span className="ui-sg-control">
          {on && everyones.length > 0 && (
            <span className="kbt-stack" aria-hidden>
              {everyones.slice(0, STACKED).map((tool) => (
                <ItemTile
                  key={toolKey(tool.kind, tool.kept.id)}
                  subject={keptText(tool).subject}
                  size="small"
                />
              ))}
            </span>
          )}
          <SettingSwitch
            label={t('tools.also')}
            checked={on}
            onChange={(next) =>
              void update(bot.id, { installedTools: next }).catch((error: unknown) =>
                warn(t('tools.failed', { error: errorMessage(error) })),
              )
            }
          />
        </span>
      </div>
    </RowGroup>
  )
}
