import { SecurityCheckIcon, Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'

export interface ImportNoticeState {
  verifiedPreset: boolean
  isPartner: boolean
  hasKey: boolean
  hasCustomHeaders: boolean
  alreadyAdded: boolean
  currency: string | null
  unknownPresetFallback: string | null
}

/** Where a provider from an import link sends its key, before the user connects or adds it. */
export function ImportNote({
  notice,
  targetHosts,
}: {
  notice: ImportNoticeState
  targetHosts: readonly string[]
}) {
  const { t } = useTranslation('settings')
  const { verifiedPreset, isPartner } = notice
  return (
    <div className={verifiedPreset ? 'kmp-m5-import is-verified' : 'kmp-m5-import'} role="status">
      <Icon icon={verifiedPreset ? SecurityCheckIcon : Shield01Icon} size={15} />
      <div className="kmp-m5-import__body">
        <div className="kmp-m5-import__head">
          <b>
            {verifiedPreset
              ? isPartner
                ? t('providers.add.importLink.bannerTitlePartner')
                : t('providers.add.importLink.bannerTitlePreset')
              : t('providers.add.importLink.bannerTitle')}
          </b>
          {notice.hasKey && (
            <span className="kmp-m5-import__tag">
              {t('providers.add.importLink.bannerKeyPrefilled')}
            </span>
          )}
        </div>
        <p>
          {verifiedPreset
            ? isPartner
              ? t('providers.add.importLink.bannerDescPartner')
              : t('providers.add.importLink.bannerDescPreset')
            : targetHosts.length > 0
              ? t('providers.add.importLink.bannerDesc')
              : t('providers.add.importLink.bannerDescNoHost')}
        </p>
        {!verifiedPreset && targetHosts.length > 0 && (
          <div className="kmp-m5-import__hosts">
            <span>{t('providers.add.importLink.bannerTargetHost')}</span>
            <code className="k-mono">{targetHosts.join(', ')}</code>
          </div>
        )}
        {verifiedPreset && notice.hasCustomHeaders && (
          <p className="kmp-m5-import__meta">
            {t('providers.add.importLink.bannerCustomHeadersHint')}
          </p>
        )}
        {notice.unknownPresetFallback && (
          <p className="kmp-m5-import__meta">
            {t('providers.add.importLink.bannerUnknownPresetFallback', {
              preset: notice.unknownPresetFallback,
            })}
          </p>
        )}
        {notice.alreadyAdded && (
          <p className="kmp-m5-import__meta">{t('providers.add.importLink.bannerDuplicateHint')}</p>
        )}
      </div>
    </div>
  )
}
