// Footer inside the composer usage popover showing what happens when the session's home agent runs out of quota.

import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { hostOfPath } from '@renderer/lib/host-paths'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { useAtLimitNext } from '../at-limit-next'
import { useLevelName } from './level-name'

function spaceAfterLatin(name: string, locale: string): string {
  return locale.startsWith('zh') && /[A-Za-z0-9]$/.test(name) ? `${name} ` : name
}

/**
 * Displays the session's home-agent quota exhaustion behavior inside the composer usage popover,
 * with a "Change" button that jumps straight to that agent's `#at-limit` settings row.
 */
export function UsageAtLimitFooter({
  sessionId,
  agentId,
  standalone = false,
  onLeave,
}: {
  sessionId: string
  agentId: AgentId
  standalone?: boolean
  onLeave: () => void
}) {
  const { t, i18n } = useTranslation('composer')
  const levelName = useLevelName()
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en'

  const projectPath = useSessionsStore((s) => s.byId[sessionId]?.projectPath)
  const origin = useSessionsStore((s) => s.byId[sessionId]?.origin)
  const sessionView = useThreadsStore((s) => s.replicas[sessionId]?.state?.session)

  const hostId = projectPath !== undefined ? hostOfPath(projectPath) : null
  const useScopedSettingsStore = scopeOfHost(hostId).useSettingsStore
  const atLimit = useScopedSettingsStore((s) => s.settings.atLimit)
  const next = useAtLimitNext(sessionId, hostId, agentId, sessionView?.config)

  // Hidden on hosts without `atLimit`, and where a session never follows the rule as a whole.
  if (atLimit === undefined || !next) return null
  if (origin === 'subagent' || origin === 'bot_work') return null
  if (sessionView?.provider || sessionView?.pendingProvider?.provider) return null

  const { homeAgentId, rule, target: nextTarget } = next
  const nextModelLabel = nextTarget?.modelName ?? nextTarget?.modelValue ?? null
  const nextEffortLabel = nextTarget?.effortValue ? levelName(nextTarget.effortValue) : null
  const nextSub = [nextModelLabel, nextEffortLabel].filter(Boolean).join(' · ')

  const fallbackText =
    rule.mode === 'wait'
      ? t('usage.atLimit.wait')
      : rule.mode === 'stop'
        ? t('usage.atLimit.stop')
        : t('usage.atLimit.allUsedUp')

  return (
    <div
      className={
        standalone ? 'kettu-ctx__at-limit kettu-ctx__at-limit--standalone' : 'kettu-ctx__at-limit'
      }
      data-usage-at-limit=""
    >
      {nextTarget ? (
        <>
          <AgentMark agent={nextTarget.agentId} size={16} hostId={hostId} className="shrink-0" />
          <span className="kettu-ctx__at-limit-copy">
            <span className="kettu-ctx__at-limit-title">
              {t('usage.atLimit.swapTo', {
                agent: spaceAfterLatin(nextTarget.name, locale),
              })}
            </span>
            {nextSub && <span className="kettu-ctx__at-limit-sub">{nextSub}</span>}
          </span>
        </>
      ) : (
        <span className="kettu-ctx__at-limit-copy">
          <span className="kettu-ctx__at-limit-title">{fallbackText}</span>
        </span>
      )}
      <button
        type="button"
        className="kettu-ctx__at-limit-btn"
        data-usage-at-limit-change=""
        onClick={() => {
          onLeave()
          openHostSettingsRow(hostId, 'agents', homeAgentId, 'at-limit')
        }}
      >
        {t('usage.atLimit.change')}
      </button>
    </div>
  )
}
