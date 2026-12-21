// Centered pre-update guard dialog for Marketplace extensions: NativePluginSessionGuardDialog
// protects active desktop plugin sessions (e.g. Remote Desktop) by offering "Update after
// disconnect" (recommended) vs "Disconnect & update".

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { NativePluginIcon } from './native-plugin-icon'

/** Centered dialog guarding an active live session before updating a desktop native plugin. */
export function NativePluginSessionGuardDialog({
  plugin,
  open,
  onOpenChange,
}: {
  plugin: NativePluginRecord
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const locale = currentLocale()
  const [busy, setBusy] = useState<'defer' | 'now' | null>(null)
  const texts = nativePluginLocaleText(plugin.manifest, locale)
  const activeCount = plugin.activeSessionCount ?? 1
  const deviceLabel = plugin.activeSessionLabel

  const handleDefer = async () => {
    if (busy) return
    setBusy('defer')
    try {
      await window.kettu.nativePlugins.deferUpdate(plugin.id, true)
      toast(t('marketplace:updates.sessionGuard.deferredToast', { name: texts.title }), undefined, {
        tone: 'success',
      })
      onOpenChange(false)
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleDisconnectAndUpdate = async () => {
    if (busy) return
    setBusy('now')
    try {
      onOpenChange(false)
      const next = await window.kettu.nativePlugins.update(plugin.id)
      toast(
        t('marketplace:nativePlugins.toast.updated', {
          name: texts.title,
          version: next.installedVersion ?? next.manifest.version,
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (err) {
      toast(t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog
      protected
      surface="update"
      open={open}
      onOpenChange={(next) => !busy && onOpenChange(next)}
    >
      <SettingsDialogContent>
        <SettingsDialogHeader
          title={t('marketplace:updates.sessionGuard.title', { name: texts.title })}
        >
          <span className="mx-dialog-lead">
            <NativePluginIcon id={plugin.id} size="row" />
            <span>
              {plugin.installedVersion && plugin.latestVersion && (
                <span className="mx-ver-bump">
                  v{plugin.installedVersion} → v{plugin.latestVersion}
                </span>
              )}
            </span>
          </span>
        </SettingsDialogHeader>
        <SettingsDialogBody>
          <p className="mx-dialog-copy">
            {deviceLabel
              ? t('marketplace:updates.sessionGuard.bodyNamed', {
                  device: deviceLabel,
                  name: texts.title,
                })
              : t('marketplace:updates.sessionGuard.bodyCount', {
                  count: activeCount,
                  name: texts.title,
                })}
          </p>
          <p className="mx-dialog-hint">{t('marketplace:updates.sessionGuard.hint')}</p>
        </SettingsDialogBody>
        <SettingsDialogFooter>
          <DialogClose render={<SetButton size="md" variant="ghost" disabled={busy !== null} />}>
            {t('common:actions.cancel')}
          </DialogClose>
          <SetButton
            size="md"
            variant="secondary"
            loading={busy === 'now'}
            disabled={busy !== null}
            onClick={() => void handleDisconnectAndUpdate()}
          >
            {t('marketplace:updates.sessionGuard.disconnectNow')}
          </SetButton>
          <SetButton
            size="md"
            variant="primary"
            loading={busy === 'defer'}
            disabled={busy !== null}
            onClick={() => void handleDefer()}
          >
            {t('marketplace:updates.sessionGuard.afterDisconnect')}
          </SetButton>
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}
