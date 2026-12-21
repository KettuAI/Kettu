// Local mode catalog card shown at the top of Discover and on catalog-only kind pages
// (Workflows, Bot avatars, and empty Plugins) when Kettu cloud is off and the anonymous
// public Marketplace catalog toggle is off.

import { Shield01Icon, Store01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openSettingsRow } from '@renderer/stores/view'

/**
 * Explains why Kettu's public catalog is absent in Local mode and links directly to
 * Settings › Account › Marketplace catalog instead of flipping the switch inline.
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
  const canOpenSettings = hostId === null && !isWeb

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
        {canOpenSettings && (
          <span className="mk4-catalog__end">
            <Button
              size="md"
              variant="secondary"
              onClick={() => openSettingsRow('account', null, 'marketplace-catalog')}
            >
              {t('localCatalog.openSettings')}
            </Button>
          </span>
        )}
      </div>
    </div>
  )
}
