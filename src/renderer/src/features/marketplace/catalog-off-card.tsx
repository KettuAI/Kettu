// What stands in for Kettu's catalog in Local mode, where nothing is read from Kettu's service
// until the user turns the public catalog on.

import { useState } from 'react'
import { Store01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import { MarketButton } from './market-ui'

export function CatalogOffCard() {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const [busy, setBusy] = useState(false)
  const turnOn = () => {
    setBusy(true)
    useSettingsStore
      .getState()
      .update({ cloud: { marketplaceCatalog: true } })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setBusy(false))
  }
  return (
    <div className="mkt-callout">
      <span
        aria-hidden
        className="ui-as-int-logo k-mkt-tile"
        data-filled=""
        style={{ background: 'var(--tile-sky)', color: 'var(--tile-ink)' }}
      >
        <Icon icon={Store01Icon} />
      </span>
      <div>
        <b>{t('market.off.title')}</b>
        <p>{t('market.off.line')}</p>
      </div>
      {hostId === null && !isWeb && (
        <MarketButton look="main" busy={busy} onClick={turnOn}>
          {t('market.off.turnOn')}
        </MarketButton>
      )}
    </div>
  )
}
