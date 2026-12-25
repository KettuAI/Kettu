// The confirmation a native plugin's Install opens: where it goes, who signed it, what it can do
// and what the system asks for besides.

import { Alert02Icon, ComputerIcon, Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  formatNativePluginBytes,
  nativePluginLocaleText,
  type NativePluginRecord,
} from '@shared/native-plugins'
import { describePermission } from '@shared/plugins'
import { platformName } from '@shared/platform'
import { currentLocale } from '@renderer/lib/i18n'
import { platform } from '@renderer/lib/platform'
import { MarketDialog, MarketDialogBody, MarketDialogFoot, MarketDialogHead } from './market-dialog'
import { MarketButton } from './market-ui'
import { NativePluginIcon } from './native-plugin-icon'
import { Group, Line, RiskTag } from './plugin-lines'
import { RecallWarning } from './plugin-recall'

export function NativeInstallDialog({
  plugin,
  host,
  onCancel,
  onInstall,
}: {
  plugin: NativePluginRecord
  host: string
  onCancel: () => void
  /** With the recall the user read, when one names the plugin. */
  onInstall: (acceptRecall?: string) => void
}) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const { manifest, permissions } = plugin
  const texts = nativePluginLocaleText(manifest, locale)
  const permText =
    permissions.locales?.[locale] ??
    permissions.locales?.[locale.split('-')[0] ?? locale] ??
    permissions.locales?.en
  const identity = permissions.signingIdentity
  const signature = identity
    ? permissions.notarized
      ? t('get.nativeSheet.signedNotarized', { identity })
      : t('get.nativeSheet.signed', { identity })
    : t('get.nativeSheet.unsigned')
  const system = permissions.tccPermissions
  const recall = plugin.recall?.stopped ? plugin.recall : null
  return (
    <MarketDialog
      surface="plugin-consent"
      open
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
    >
      <MarketDialogHead
        tile={<NativePluginIcon id={plugin.id} size="row" />}
        title={t('market.get.title', { name: texts.title })}
        line={[
          manifest.official ? 'Kettu' : manifest.publisher,
          t('market.one.plugin'),
          manifest.version,
        ].join(' · ')}
      />
      <MarketDialogBody>
        {recall && <RecallWarning recall={recall} />}
        <Group heading={t('get.nativeSheet.installsOn')}>
          <Line
            icon={ComputerIcon}
            title={t('get.nativeSheet.onlyThis', { host })}
            note={`${t('get.nativeSheet.size')} ${formatNativePluginBytes(manifest.sizeBytes)}`}
          />
          <Line icon={Shield01Icon} title={t('get.nativeSheet.signature')} note={signature} />
        </Group>
        <Group heading={t('get.nativeSheet.canDo')}>
          <Line
            icon={Alert02Icon}
            risk="high"
            title={permText?.title ?? t('nativePlugins.permissionsFallbackTitle')}
            tag={<RiskTag risk="high" />}
            note={permText?.description ?? permissions.summary}
          />
          {(manifest.permissions ?? []).map((perm) => {
            const desc = describePermission(perm)
            return (
              <Line
                key={perm}
                icon={Shield01Icon}
                title={desc ? t(desc.nameKey as 'plugin.permission.tools.name') : perm}
                note={desc ? t(desc.descriptionKey as 'plugin.permission.tools.name') : undefined}
              />
            )
          })}
        </Group>
        {system.length > 0 && (
          <Group heading={t('get.nativeSheet.systemAsks', { platform: platformName(platform) })}>
            {system.map((name) => (
              <Line
                key={name}
                icon={Shield01Icon}
                title={
                  name === 'Screen Recording'
                    ? t('get.nativeSheet.screenRecording')
                    : name === 'Accessibility'
                      ? t('get.nativeSheet.accessibility')
                      : name
                }
                note={
                  name === 'Screen Recording'
                    ? t('get.nativeSheet.screenRecordingNote')
                    : name === 'Accessibility'
                      ? t('get.nativeSheet.accessibilityNote')
                      : undefined
                }
              />
            ))}
          </Group>
        )}
        <p>{t('get.nativeSheet.foot')}</p>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onCancel}>{t('market.do.cancel')}</MarketButton>
        <MarketButton
          look={recall ? 'danger' : 'main'}
          deed={recall ? undefined : 'get'}
          onClick={() => onInstall(recall?.id)}
        >
          {t(recall ? 'recall.installAnyway' : 'market.do.install')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
