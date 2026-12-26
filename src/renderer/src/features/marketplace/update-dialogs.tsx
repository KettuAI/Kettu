// Centered pre-update guard dialog for Marketplace extensions: NativePluginSessionGuardDialog
// protects active desktop plugin sessions (e.g. Remote Desktop) by offering "Update after
// disconnect" (recommended) vs "Disconnect & update".

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { MarketDialog, MarketDialogBody, MarketDialogFoot, MarketDialogHead } from './market-dialog'
import { MarketButton } from './market-ui'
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
  const { t } = useTranslation('marketplace')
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
      toast(t('updates.sessionGuard.deferredToast', { name: texts.title }), undefined, {
        tone: 'success',
      })
      onOpenChange(false)
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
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
        t('nativePlugins.toast.updated', {
          name: texts.title,
          version: next.installedVersion ?? next.manifest.version,
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  return (
    <MarketDialog
      surface="update"
      width="note"
      open={open}
      onOpenChange={(next) => !busy && onOpenChange(next)}
    >
      <MarketDialogHead
        tile={<NativePluginIcon id={plugin.id} size="row" />}
        title={t('updates.sessionGuard.title', { name: texts.title })}
        line={
          plugin.installedVersion &&
          plugin.latestVersion &&
          `${plugin.installedVersion} → ${plugin.latestVersion}`
        }
      />
      <MarketDialogBody>
        <p>
          {deviceLabel
            ? t('updates.sessionGuard.bodyNamed', { device: deviceLabel, name: texts.title })
            : t('updates.sessionGuard.bodyCount', { count: activeCount, name: texts.title })}
        </p>
        <p>{t('updates.sessionGuard.hint')}</p>
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          <MarketButton look="quiet" disabled={busy !== null} onClick={() => onOpenChange(false)}>
            {t('market.do.cancel')}
          </MarketButton>
        }
      >
        <MarketButton
          busy={busy === 'now'}
          disabled={busy !== null}
          onClick={() => void handleDisconnectAndUpdate()}
        >
          {t('updates.sessionGuard.disconnectNow')}
        </MarketButton>
        <MarketButton
          look="main"
          deed="new"
          busy={busy === 'defer'}
          disabled={busy !== null}
          onClick={() => void handleDefer()}
        >
          {t('updates.sessionGuard.afterDisconnect')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
