// Settings › Remote access › Remote Desktop: whether this computer may be controlled, what macOS has
// to allow for it, and how a session behaves.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { RemoteDesktopHostStatus } from '@shared/remote-desktop'
import type { GroupDef, RowDef } from '@renderer/features/settings/model'
import { GroupNote } from '@renderer/features/settings/rows'
import { isMac } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { Permission, Quality, SwitchText, Toggle } from './settings-controls'

/** How often macOS is asked again while the user is in System Settings. */
const PERMISSION_POLL_MS = 1_500

type Status = RemoteDesktopHostStatus | null

/** This computer's own state, read while the page shows. */
function useOwnStatus(here: boolean): [Status, (status: Status) => void] {
  const shown = useViewStore((s) => here && s.settings.open && s.settings.section === 'remote')
  const on = useSettingsStore((s) => s.settings.remoteDesktop.enabled)
  const [status, setStatus] = useState<Status>(null)
  const waiting = on && isMac && status !== null && status.installed && !status.permissionsReady

  useEffect(() => {
    if (!shown) return
    let live = true
    const read = (): void => {
      window.kettu.remoteDesktop.request('remoteDesktop.probePermissions', {}).then(
        (next) => {
          if (live) setStatus(next)
        },
        () => {
          // Its program may be starting; the next state comes as an event.
        },
      )
    }
    read()
    const timer = waiting ? setInterval(read, PERMISSION_POLL_MS) : null
    const off = window.kettu.remoteDesktop.onEvent((event) => {
      if (event.type === 'remoteDesktop.status' && live) setStatus(event.status)
    })
    return () => {
      live = false
      if (timer) clearInterval(timer)
      off()
    }
  }, [shown, on, waiting])

  return [status, setStatus]
}

/** The rows, on a Mac or a Windows computer's own page. The rest follow once it is on. */
export function useRemoteDesktopRows(here: boolean): RowDef[] {
  const { t } = useTranslation('settings')
  const on = useSettingsStore((s) => s.settings.remoteDesktop.enabled)
  const reachable = useSettingsStore((s) => s.settings.remote.enabled)
  const [status, setStatus] = useOwnStatus(here)
  if (!here) return []

  const noProgram = status !== null && !status.installed
  const group: GroupDef = {
    id: 'remote-desktop',
    label: t('remote.remoteDesktop.group'),
    note:
      on && !reachable ? <GroupNote>{t('remote.remoteDesktop.needsRemote')}</GroupNote> : undefined,
  }
  const allow: RowDef = {
    id: 'remote-desktop',
    setting: 'remote.remote-desktop',
    group,
    ...(noProgram
      ? { description: t('remote.remoteDesktop.noProgram') }
      : on
        ? { rich: <SwitchText status={status} /> }
        : {}),
    render: () => (
      <Toggle setting="enabled" label={t('remote.remoteDesktop.name')} disabled={noProgram} />
    ),
  }
  if (!on || noProgram) return [allow]
  const permissions: RowDef[] = [
    {
      id: 'remote-desktop-screen-recording',
      setting: 'remote.remote-desktop-screen-recording',
      group,
      render: () => <Permission kind="screenRecording" status={status} onStatus={setStatus} />,
    },
    {
      id: 'remote-desktop-accessibility',
      setting: 'remote.remote-desktop-accessibility',
      group,
      render: () => <Permission kind="accessibility" status={status} onStatus={setStatus} />,
    },
  ]
  return [
    allow,
    ...(isMac ? permissions : []),
    {
      id: 'remote-desktop-quality',
      setting: 'remote.remote-desktop-quality',
      group,
      render: () => <Quality label={t('remote.remoteDesktop.quality.name')} />,
    },
    {
      id: 'remote-desktop-lock',
      setting: 'remote.remote-desktop-lock',
      group,
      render: () => (
        <Toggle setting="autoLockOnDisconnect" label={t('remote.remoteDesktop.lock.name')} />
      ),
    },
    {
      id: 'remote-desktop-clipboard',
      setting: 'remote.remote-desktop-clipboard',
      group,
      render: () => (
        <Toggle setting="shareClipboard" label={t('remote.remoteDesktop.clipboard.name')} />
      ),
    },
    {
      id: 'remote-desktop-modifiers',
      setting: 'remote.remote-desktop-modifiers',
      group,
      render: () => (
        <Toggle setting="smartModifierMap" label={t('remote.remoteDesktop.modifiers.name')} />
      ),
    },
  ]
}
