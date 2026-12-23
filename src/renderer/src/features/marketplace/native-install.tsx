// Installing a native plugin always asks first, since it runs outside the sandbox; once installed
// it ends with its ready toast.

import { useState, type ReactNode } from 'react'
import { nativePluginLocaleText, type NativePluginRecord } from '@shared/native-plugins'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import { NativeInstallDialog } from './native-install-dialog'
import { readyToast } from './ready'

const t = i18n.getFixedT(null, 'marketplace')

/** The ready toast of a native plugin, with Undo. */
export function nativeReady(plugin: NativePluginRecord, host: string): void {
  const name = nativePluginLocaleText(plugin.manifest, currentLocale()).title
  readyToast(
    t('get.ready.installed', { name }),
    `${t('get.ready.pluginWhere', { host })} · ${t('get.ready.whenNow')}`,
    undefined,
    () => void window.kettu.nativePlugins.uninstall(plugin.id).catch(() => {}),
  )
}

/** Installs a native plugin once confirmed, ending with its ready toast. */
async function installNative(
  plugin: NativePluginRecord,
  host: string,
  acceptRecall?: string,
): Promise<void> {
  try {
    await window.kettu.nativePlugins.install(plugin.id, acceptRecall)
    nativeReady(plugin, host)
  } catch (err) {
    toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
      tone: 'warning',
    })
  }
}

/**
 * The Install of a native plugin: `ask` opens its confirmation, `dialog` draws it, `busy` holds
 * while it installs.
 */
export function useNativeInstall(
  plugin: NativePluginRecord,
  host: string,
): { ask: () => void; busy: boolean; dialog: ReactNode } {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const install = async (acceptRecall?: string) => {
    setOpen(false)
    setBusy(true)
    try {
      await installNative(plugin, host, acceptRecall)
    } finally {
      setBusy(false)
    }
  }
  return {
    ask: () => setOpen(true),
    busy,
    dialog: open ? (
      <NativeInstallDialog
        plugin={plugin}
        host={host}
        onCancel={() => setOpen(false)}
        onInstall={(acceptRecall) => void install(acceptRecall)}
      />
    ) : null,
  }
}
