// Local mode catalog card shown at the top of Discover and on catalog-only kind pages
// (Workflows, Bot avatars, and empty Plugins) when Kettu cloud is off and the anonymous
// public Marketplace catalog toggle is off.

import { useState } from 'react'
import { Shield01Icon, Store01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'

/**
 * Explains why Kettu's public catalog is absent in Local mode and offers a single Turn on button
 * that flips `cloud.marketplaceCatalog` on this computer.
 */
export function LocalCatalogOffCard({
  className,
  discover = false,
}: {
  className?: string
  /** Set on Discover, where GitHub skills and MCP Registry servers are listed below the card. */
  discover?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const [busy, setBusy] = useState(false)
  const canToggleHere = hostId === null && !isWeb

  const handleTurnOn = async () => {
    if (busy) return
    setBusy(true)
    try {
      await useSettingsStore.getState().update({ cloud: { marketplaceCatalog: true } })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={className ? `mk4-catalog-wrap ${className}` : 'mk4-catalog-wrap'}>
      <div className="mk4-catalog">
        <span className="mk4-catalog__ic" aria-hidden="true">
          <Icon icon={Store01Icon} size={18} />
        </span>
        <div className="mk4-catalog__b">
          <b>{t('localCatalog.title')}</b>
          <p>{t(discover ? 'localCatalog.bodyDiscover' : 'localCatalog.body')}</p>
          <small>
            <Icon icon={Shield01Icon} size={13} />
            <span>{t('localCatalog.privacy')}</span>
          </small>
        </div>
        {canToggleHere && (
          <span className="mk4-catalog__end">
            <Button size="md" variant="primary" loading={busy} onClick={() => void handleTurnOn()}>
              {t('localCatalog.turnOn')}
            </Button>
          </span>
        )}
      </div>
    </div>
  )
}
