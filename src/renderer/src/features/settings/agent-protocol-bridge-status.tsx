// The protocol converter's download under a converted provider's row on the agent page: its
// progress, or the red alert with the reason and Retry when it failed.

import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Progress } from '@renderer/components/ui/progress'
import { ensureProtocolBridge, useProtocolBridgeStatus } from '@renderer/stores/protocol-bridge'
import { SetButton } from './controls'
import './providers/providers.css'

export function ProtocolBridgeRowStatus({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('settings')
  const status = useProtocolBridgeStatus(hostId)

  if (status.state === 'downloading') {
    const label =
      status.percent >= 100
        ? t('agents.modelProviders.bridge.verifying')
        : t('agents.modelProviders.bridge.downloading', { percent: status.percent })
    return (
      <div className="kmp-bridge kmp-bridge--progress" role="status" aria-live="polite">
        <span>{label}</span>
        <Progress value={status.percent} aria-label={label} />
      </div>
    )
  }

  if (status.state === 'failed') {
    return (
      <div className="kmp-bridge">
        <div className="k-alert kmp-alert" data-tone="red" role="alert">
          <Icon icon={Alert02Icon} size={18} />
          <span className="k-alert__body">
            <b>{t('agents.modelProviders.bridge.failedTitle')}</b>
            <small>{t(`agents.modelProviders.bridge.reason.${status.code}`)}</small>
          </span>
          <span className="kmp-alert__act">
            <SetButton size="sm" onClick={() => ensureProtocolBridge(hostId)}>
              {t('agents.modelProviders.bridge.retry')}
            </SetButton>
          </span>
        </div>
      </div>
    )
  }

  return null
}
