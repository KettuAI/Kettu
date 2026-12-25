// The tools of an installed MCP server, each with its switch for every agent. A server with many
// shows them by what they are about, one switch each, and opens to the tools themselves.

import { useState } from 'react'
import { ArrowDown01Icon, PlugSocketIcon, SquareLock02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MarketServer } from '@shared/marketplace'
import type { McpToolInfo } from '@shared/mcp-insight'
import { Icon } from '@renderer/components/affect/app-shell'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useHostScope } from '@renderer/stores/host-scope'
import { changeServer } from './actions'
import { MarketButton, Shelf, Tray, TrayLine } from './market-ui'
import { opens } from './market-rows'
import { groupTools, type ToolGroup } from './tool-groups'

/** What servers' tools are most often about, each with a word of the interface's language. */
const TOPICS = [
  'account',
  'branch',
  'calendar',
  'channel',
  'code',
  'comment',
  'commit',
  'customer',
  'database',
  'doc',
  'document',
  'event',
  'file',
  'image',
  'invoice',
  'issue',
  'label',
  'log',
  'message',
  'page',
  'payment',
  'product',
  'project',
  'release',
  'repo',
  'repository',
  'table',
  'task',
  'team',
  'user',
  'workflow',
] as const

export function ToolsShelf({
  server,
  tools,
  checking,
  check,
  unknown,
}: {
  server: MarketServer
  /** Null until a session or a check has listed them. */
  tools: McpToolInfo[] | null
  checking: boolean
  check: () => void
  /** Whether to say so while they are not known, for a server that could list them. */
  unknown: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [open, setOpen] = useState<readonly string[]>([])
  const set = (some: readonly McpToolInfo[], on: boolean) =>
    void changeServer(scope, server.id, (current) => {
      const off = new Set(current.toolsOff ?? [])
      for (const tool of some) {
        if (on) off.delete(tool.name)
        else off.add(tool.name)
      }
      const rest = { ...current }
      delete rest.toolsOff
      return off.size > 0 ? { ...rest, toolsOff: [...off] } : rest
    })

  if (!tools) {
    if (!unknown) return null
    return (
      <Shelf title={t('market.item.tools')}>
        <Tray>
          <TrayLine
            icon={PlugSocketIcon}
            title={t('redesign.mcpPage.toolsNotLoaded')}
            line={t('mcp.page.toolsUnknown')}
          >
            <MarketButton busy={checking} onClick={check}>
              {t('mcp.check')}
            </MarketButton>
          </TrayLine>
        </Tray>
      </Shelf>
    )
  }
  if (tools.length === 0) return null

  const one = (tool: McpToolInfo) => (
    <TrayLine
      key={tool.name}
      icon={
        tool.held ? (
          <Icon icon={SquareLock02Icon} size={17} aria-label={t('mcp.page.heldLock')} />
        ) : (
          PlugSocketIcon
        )
      }
      title={<code>{tool.name}</code>}
      line={tool.held ? t('mcp.page.heldLock') : tool.summary || undefined}
    >
      {!tool.held && (
        <SettingSwitch
          label={t('mcp.page.toolSwitch', { name: tool.name })}
          checked={!tool.off}
          onChange={(on) => set([tool], on)}
        />
      )}
    </TrayLine>
  )

  const topic = (word: string) => {
    const known = TOPICS.find((one) => one === word)
    return known ? t(`market.topic.${known}`) : word[0]!.toUpperCase() + word.slice(1)
  }
  const groups = groupTools(tools)
  if (groups.length === 1) {
    return (
      <Shelf title={t('market.item.tools')}>
        <Tray>{tools.map(one)}</Tray>
      </Shelf>
    )
  }
  const group = ({ about, tools: some }: ToolGroup<McpToolInfo>) => {
    const key = about ?? ''
    const shown = open.includes(key)
    const free = some.filter((tool) => !tool.held)
    const off = free.filter((tool) => tool.off).length
    const name = about ? topic(about) : t('market.item.otherTools')
    const count = t('market.item.nTools', { count: some.length, value: some.length })
    return (
      <div key={key} className="mkt-toolset" data-open={shown || undefined}>
        <TrayLine
          icon={PlugSocketIcon}
          title={name}
          line={
            off > 0 && off < free.length
              ? t('market.item.toolsSomeOff', { tools: count, count: off, value: off })
              : count
          }
          {...opens(() => setOpen(shown ? open.filter((other) => other !== key) : [...open, key]))}
          aria-expanded={shown}
        >
          <i className="mkt-toolset__more">
            <Icon icon={ArrowDown01Icon} size={13} />
          </i>
          <SettingSwitch
            alone
            label={t('mcp.page.toolSwitch', { name })}
            checked={off < free.length}
            onChange={(on) => set(free, on)}
          />
        </TrayLine>
        {shown && <div className="mkt-toolset__in">{some.map(one)}</div>}
      </div>
    )
  }
  return (
    <Shelf title={t('market.item.tools')}>
      <Tray>{groups.map(group)}</Tray>
    </Shelf>
  )
}
