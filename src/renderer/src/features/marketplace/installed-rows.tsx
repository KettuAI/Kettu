// The parts every list tab of Marketplace › Installed is drawn with: column titles, a row with its
// tile, name and author, the kind's middle column, its state and next step, and its switch.

import type { ReactElement, ReactNode } from 'react'
import { Alert02Icon, ArrowUp02Icon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { currentLocale } from '@renderer/lib/i18n'
import { pageGlide } from '@renderer/lib/row-glide'
import { useHostScope } from '@renderer/stores/host-scope'
import { useAgentName, useChoosableAgents } from './hooks'
import { formatSourceList } from './import-model'
import { cardKeyDown } from './installed-common'
import { InstalledItemPart } from './item-parts'

const glideRows = pageGlide('.mk5-row')

/** A list tab of Installed: column titles, then one row per item. */
export function InstalledTable({ middle, children }: { middle: string; children: ReactNode }) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mk5-table">
      <div className="mk5-table__head" aria-hidden="true">
        <span>{t('v5.installed.columns.name')}</span>
        <span>{middle}</span>
        <span>{t('v5.installed.columns.status')}</span>
        <span />
      </div>
      <div ref={glideRows} className="mk5-table__body">
        {children}
      </div>
    </div>
  )
}

interface RowStatusProps {
  tone: 'ok' | 'off' | 'update' | 'warn' | 'info'
  children: string
}

/** A row's state: a dot and words, an update arrow, or a warning. */
export function RowStatus({ tone, children }: RowStatusProps) {
  return (
    <span className="mk5-status" data-tone={tone}>
      {tone === 'warn' ? (
        <Icon icon={Alert02Icon} size={14} />
      ) : tone === 'update' ? (
        <Icon icon={ArrowUp02Icon} size={14} />
      ) : tone === 'info' ? (
        <Icon icon={InformationCircleIcon} size={14} />
      ) : (
        <i aria-hidden="true" />
      )}
      <span>{children}</span>
    </span>
  )
}

/** An installed item in plain words, beside the pieces Kettu's own row is made of. */
export interface InstalledItem {
  kind: 'plugin' | 'skill' | 'mcp' | 'workflow' | 'card'
  name: string
  publisher?: string | null
  verified?: boolean
  description?: string | null
  version?: string | null
  tag?: string | null
}

/**
 * One row of an Installed list: tile with name and author, the kind's middle column, the state
 * with its next step, and the switch. Clicking the row opens the item's page, where it is managed.
 */
export function InstalledRow({
  onOpen,
  off = false,
  tile,
  name,
  author,
  middle,
  status,
  step,
  end,
  item,
}: {
  onOpen: () => void
  off?: boolean
  tile: ReactNode
  name: ReactNode
  author?: ReactNode
  middle: ReactNode
  status: ReactElement<RowStatusProps>
  step?: ReactNode
  end?: ReactNode
  /** What it is, for a theme that draws the row itself. */
  item: InstalledItem
}) {
  const { t } = useTranslation('marketplace')
  const stop = {
    onClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    onKeyDown: (event: { stopPropagation: () => void }) => event.stopPropagation(),
  }
  return (
    <InstalledItemPart
      {...item}
      place="list"
      kindName={t(`kind.${item.kind}`)}
      on={!off}
      status={status.props.children}
      tone={status.props.tone}
      parts={{ icon: tile, about: middle, status, step, switch: end }}
      onOpen={onOpen}
    >
      <div
        className="mk5-row"
        data-off={off ? '' : undefined}
        role="link"
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={cardKeyDown(onOpen)}
      >
        <div className="mk5-row__name">
          {tile}
          <span className="mk5-row__id">
            <b>{name}</b>
            {author && <small>{author}</small>}
          </span>
        </div>
        <div className="mk5-row__mid">{middle}</div>
        <div className="mk5-row__status">
          {status}
          {step && <span {...stop}>{step}</span>}
        </div>
        <div className="mk5-row__end" {...stop}>
          {end}
        </div>
      </div>
    </InstalledItemPart>
  )
}

/** Who can use an MCP server or a skill: every agent, or the ones named. */
export function WhoCanUse({ agents }: { agents: 'all' | readonly AgentId[] }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const allAgents = useChoosableAgents()
  const agentName = useAgentName()
  const everyone =
    agents === 'all' || (allAgents.length > 0 && allAgents.every((a) => agents.includes(a.id)))
  const ids = everyone ? allAgents.map((a) => a.id) : [...agents]
  if (!everyone && ids.length === 0) {
    return <span className="mk5-who">{t('redesign.installed.noAgents')}</span>
  }
  const label = everyone
    ? t('v5.installed.allAgents')
    : ids.length <= 2
      ? formatSourceList(
          ids.map((id) => agentName(id)),
          currentLocale(),
        )
      : t('installedView.agentsCount', { count: ids.length })
  return (
    <span className="mk5-who">
      <span className="mk5-who__marks" aria-hidden="true">
        {ids.slice(0, 3).map((id) => (
          <AgentMark key={id} agent={id} size={14} hostId={hostId} dot={null} />
        ))}
      </span>
      <span>{label}</span>
    </span>
  )
}

/** The switch slot of a row that has none, so the columns line up. */
export function NoSwitch() {
  return <span className="mk5-row__noswitch" aria-hidden="true" />
}
