// Single sidebar warning card shown in the bottom-left footer whenever an active proxy is
// unreachable, replacing false agent sign-in prompts until the proxy recovers.

import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { sanitizeProxyDisplayUrl, type ProxyHealthStatus } from '@shared/proxy-health'
import { Glyph } from '@renderer/features/shell/glyph'
import { NoticeCard } from '@renderer/features/updates/update-notice'
import { dismissProxyHealthNotice } from '@renderer/stores/proxy-health'
import { openSettingsRow } from '@renderer/stores/view'

/** Warning notice for an unreachable proxy with sanitized address and quick jump to Settings. */
export function ProxyNoticeCard({ status }: { status: ProxyHealthStatus }) {
  const { t } = useTranslation('sidebar')
  const displayUrl = sanitizeProxyDisplayUrl(status.proxyUrl) ?? status.proxyUrl ?? ''
  const singleAgent =
    status.scope === 'agent' && status.affectedAgents.length === 1
      ? status.affectedAgents[0]!
      : null
  const label = t('footer.proxyUnreachableTitle')
  const detail = singleAgent
    ? t('footer.proxyUnreachableAgentDetail', { url: displayUrl })
    : t('footer.proxyUnreachableDetail', { url: displayUrl })
  const onOpen = () => {
    if (singleAgent) openSettingsRow('agents', singleAgent, 'proxy')
    else openSettingsRow('advanced', null, 'proxy')
  }

  return (
    <NoticeCard
      icon={<Glyph icon={Alert02Icon} size={14} className="text-warning" />}
      text={label}
      label={label}
      detail={detail}
      below={
        displayUrl ? (
          <span className="truncate font-mono text-small text-(--shell-faint)">{displayUrl}</span>
        ) : undefined
      }
      onOpen={onOpen}
      onDismiss={dismissProxyHealthNotice}
    />
  )
}
