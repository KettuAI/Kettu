import { ComputerIcon, Globe02Icon, SmartPhone01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RemoteOffer } from '@shared/remote/discovery'
import { Glyph } from '@renderer/features/shell/glyph'
import { CardButton } from '@renderer/features/updates/update-parts'
import { NoticeCard } from '@renderer/features/updates/update-notice'
import { openSettingsRow } from '@renderer/stores/view'

const ICONS = {
  ios: SmartPhone01Icon,
  android: SmartPhone01Icon,
  harmonyos: SmartPhone01Icon,
  web: Globe02Icon,
  desktop: ComputerIcon,
  daemon: ComputerIcon,
} as const

/**
 * Another client of the account signed in while this computer's remote access is off: points to
 * Settings › Remote control instead of toggling remote access inline.
 */
export function RemoteOfferCard({ offer }: { offer: RemoteOffer }) {
  const { t } = useTranslation('sidebar')
  const name = offer.name || t(`remoteOffer.kind.${offer.kind}`)
  const text = t('remoteOffer.text', { name })
  const dismiss = () =>
    window.kettu.remote
      .answerOffer(offer.clientId, false)
      .catch((error: unknown) => console.error('Could not dismiss the remote access offer', error))
  const openRemoteSettings = () => {
    void dismiss()
    openSettingsRow('remote', null, 'remote')
  }
  return (
    <NoticeCard
      icon={<Glyph icon={ICONS[offer.kind]} size={14} className="text-(--shell-muted)" />}
      text={text}
      label={text}
      detail={t('remoteOffer.detail')}
      onOpen={openRemoteSettings}
      action={
        <CardButton primary onClick={openRemoteSettings}>
          {t('remoteOffer.openSettings')}
        </CardButton>
      }
      onCancel={() => void dismiss()}
      cancelLabel={t('remoteOffer.notNow')}
    />
  )
}
