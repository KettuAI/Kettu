// The confirmation a native plugin's Install opens: where it goes, who signed it, what it can do
// and what the system asks for besides.

import { Alert02Icon, ComputerIcon, Shield01Icon, ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  formatNativePluginBytes,
  nativePluginLocaleText,
  type NativePluginRecord,
} from '@shared/native-plugins'
import { describePermission } from '@shared/plugins'
import { platformName } from '@shared/platform'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog } from '@renderer/components/ui/dialog'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogContent,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { currentLocale } from '@renderer/lib/i18n'
import { platform } from '@renderer/lib/platform'
import { Group, Line } from './plugin-install'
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
  const { t } = useTranslation(['marketplace', 'common'])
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
    <Dialog
      protected
      surface="plugin-consent"
      open
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
    >
      <SettingsDialogContent className="mx-sheet-dialog">
        <SettingsDialogHeader title={t('get.nativeSheet.title', { name: texts.title })}>
          {t('get.nativeSheet.byline', {
            publisher: manifest.official ? 'Kettu' : manifest.publisher,
            version: manifest.version,
          })}
        </SettingsDialogHeader>
        <div className="mx-sheet-body">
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
              tag={<span className="k-plug-high">{t('plugin.risk.high')}</span>}
              note={permText?.description ?? permissions.summary}
            />
            {(manifest.permissions ?? []).map((perm) => {
              const desc = describePermission(perm)
              return (
                <Line
                  key={perm}
                  icon={ViewIcon}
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
        </div>
        <div className="mx-sheet-foot">
          <span className="mx-sheet-foot__note">
            <Icon icon={Alert02Icon} size={14} />
            <span>{t('get.nativeSheet.foot')}</span>
          </span>
          <div className="mx-sheet-foot__acts">
            <SetButton size="md" variant="ghost" onClick={onCancel}>
              {t('common:actions.cancel')}
            </SetButton>
            <SetButton
              size="md"
              variant={recall ? 'destructive' : 'primary'}
              onClick={() => onInstall(recall?.id)}
            >
              {t(recall ? 'recall.installAnyway' : 'get.verb.install')}
            </SetButton>
          </div>
        </div>
      </SettingsDialogContent>
    </Dialog>
  )
}
