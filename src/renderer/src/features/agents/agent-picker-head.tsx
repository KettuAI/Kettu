// The head of the agent and model picker's card: whose models it lists and where one comes from.

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import type { ProviderBalance } from '@shared/providers'
import type { MenuGateway } from '@renderer/features/agents/menu-gateway'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { agentPickerRow, type AgentTag } from '@renderer/features/session/new-session/agent-tag'
import { agentNeed } from '@renderer/features/session/new-session/start-options'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'

/** Where a model row comes from, as the card head tells it: plan and account, or provider and balance. */
export interface RowSource {
  /** Groups rows of one source when the menu picks which to show directly. */
  key: string
  title: string
  detail: string | null
  /** Said when Kettu converts what the agent sends to it. */
  converted?: string | null
  /** The balance `detail` tells, whose age the head shows. */
  balance?: ProviderBalance | null
  /** The provider is not running or its key is rejected. */
  warn?: boolean
}

/**
 * Single-line 30px identity head: dot + name + tier + tag on the left; account (or strength columns
 * on hover) on the right. With model providers the list has no headings, so the head tells the
 * source of the pointed row (or the chosen one); while a row is pointed the agent name steps aside,
 * since the rail already marks the agent, so the source fits beside the strength columns.
 */
export function UnifiedHead({
  isRoles,
  roleCount = 0,
  onManageRoles,
  status,
  tag,
  showCols,
  source,
  aboutRow,
  gateway,
  hasProvider = false,
  officialDisabled = false,
  refresh,
}: {
  isRoles: boolean
  roleCount?: number
  onManageRoles?: () => void
  status: AgentStatus | undefined
  tag: AgentTag | null
  showCols: boolean
  source?: RowSource | undefined
  aboutRow: boolean
  /** The gateway the agent's own models come from, told in place of an account. */
  gateway?: MenuGateway | null
  hasProvider?: boolean
  officialDisabled?: boolean
  /** The button that reads the models again, at the far end. */
  refresh?: ReactNode
}) {
  const { t } = useTranslation('composer')
  const { t: tSession } = useTranslation('session')
  const now = useNow()

  if (isRoles) {
    return (
      <>
        <span className="kettu-agent-picker__head-id">
          <span className="kettu-agent-picker__head-name">{tSession('newSession.role.group')}</span>
          {roleCount > 0 && <span className="kettu-agent-picker__head-sub">{roleCount}</span>}
        </span>
        {onManageRoles && (
          <span className="kettu-agent-picker__head-end">
            <button type="button" className="kettu-agent-picker__head-link" onClick={onManageRoles}>
              {t('agentPicker.manageRoles')}
            </button>
          </span>
        )}
      </>
    )
  }
  if (!status) return null

  const row = agentPickerRow(status)
  const need = agentNeed(status)
  const isSignedOut = need === 'sign-in' && !hasProvider && !officialDisabled
  const subText = officialDisabled
    ? null
    : isSignedOut
      ? usesModelProviders(status)
        ? tSession('newSession.picker.tag.addProvider')
        : tSession('newSession.picker.notSignedIn')
      : row.tier
  const whoText = isSignedOut || officialDisabled ? null : (gateway?.title ?? row.account)
  const headTagText =
    tag && !isSignedOut && !(hasProvider && need === 'sign-in') ? (tag.compact ?? tag.text) : null

  if (source && !isSignedOut) {
    const age =
      source.balance &&
      t(source.balance.error ? 'providers.balanceStale' : 'providers.balanceReadAt', {
        ago: longAgo(source.balance.fetchedAt, now),
      })
    const detail = [source.detail, age, source.converted].filter(Boolean).join(' · ')
    return (
      <>
        <span className="kettu-agent-picker__head-id" data-source={aboutRow ? 'row' : 'chosen'}>
          {!aboutRow && status.color && (
            <span
              aria-hidden
              className="kettu-agent-picker__head-dot"
              style={{ backgroundColor: `var(--agent-${status.color})` }}
            />
          )}
          {!aboutRow && (
            <span className="kettu-agent-picker__head-name" title={status.name}>
              {status.name}
            </span>
          )}
          <span className="kettu-agent-picker__head-sub" title={source.title}>
            {source.title}
          </span>
          {detail && (
            <span
              className="kettu-agent-picker__head-detail"
              data-warn={source.warn ? '' : undefined}
              data-stale={source.balance?.error ? '' : undefined}
              title={detail}
            >
              {detail}
            </span>
          )}
          {!aboutRow && headTagText && tag && (
            <span
              className="kettu-agent-picker__tag"
              data-tone={tag.tone}
              title={tag.title ?? undefined}
            >
              {headTagText}
            </span>
          )}
        </span>
        <span className="kettu-agent-picker__head-end">
          {showCols && (
            <span className="ui-mdpc__cols kettu-agent-picker__cols">
              <span>{t('controls.speed')}</span>
              <span>{t('controls.quality')}</span>
              <span>{t('controls.cost')}</span>
            </span>
          )}
          {refresh}
        </span>
      </>
    )
  }

  return (
    <>
      <span className="kettu-agent-picker__head-id">
        {status.color && (
          <span
            aria-hidden
            className="kettu-agent-picker__head-dot"
            style={{ backgroundColor: `var(--agent-${status.color})` }}
          />
        )}
        <span className="kettu-agent-picker__head-name" title={status.name}>
          {status.name}
        </span>
        {subText && <span className="kettu-agent-picker__head-sub">{subText}</span>}
        {headTagText && tag && (
          <span
            className="kettu-agent-picker__tag"
            data-tone={tag.tone}
            title={tag.title ?? undefined}
          >
            {headTagText}
          </span>
        )}
      </span>
      <span className="kettu-agent-picker__head-end">
        {whoText && (
          <span className="kettu-agent-picker__head-who" title={row.tooltip ?? whoText}>
            {whoText}
            {gateway?.trouble && (
              <span className="kettu-agent-picker__head-detail" data-warn="">
                {gateway.trouble}
              </span>
            )}
          </span>
        )}
        {showCols && (
          <span className="ui-mdpc__cols kettu-agent-picker__cols">
            <span>{t('controls.speed')}</span>
            <span>{t('controls.quality')}</span>
            <span>{t('controls.cost')}</span>
          </span>
        )}
        {refresh}
      </span>
    </>
  )
}
