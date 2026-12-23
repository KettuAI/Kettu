// Remote Desktop's own settings on the page of the native plugin that shares this computer's
// screen: whether it is on, the quality, the shortcut that stops it and what macOS has to allow.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { acceleratorKeys, defaultStopShortcut } from '@shared/computer-use'
import { portErrorCode } from '@shared/port-rpc'
import type {
  RemoteDesktopHostStatus,
  RemoteDesktopPermissionKind,
  RemoteDesktopQuality,
} from '@shared/remote-desktop'
import { Button } from '@renderer/components/affect/button'
import { Kbd, KbdGroup } from '@renderer/components/ui/kbd'
import { toast } from '@renderer/components/ui/toast'
import { LoadingDots, Segmented, SettingSwitch } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { isWeb, platform } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'

/** Remote Desktop local host configuration card, macOS TCC 2-step guide, quality, shortcut, and auto-lock. */
export default function RemoteDesktopSettingsCard({ installed }: { installed: boolean }) {
  const { t } = useTranslation('marketplace')
  const rd = useSettingsStore((s) => s.settings.remoteDesktop)
  const stopShortcut = useSettingsStore((s) => s.settings.computerUse.stopShortcut)
  const [saving, setSaving] = useState<string | null>(null)
  const [requestingPerm, setRequestingPerm] = useState<RemoteDesktopPermissionKind | null>(null)
  const [hostStatus, setHostStatus] = useState<RemoteDesktopHostStatus | null>(null)

  const localOnlyLocked = isWeb
  const isMac = platform === 'darwin' && !isWeb
  const effectiveStatus = installed && !isWeb ? hostStatus : null
  const permissions = effectiveStatus?.permissions ?? {
    screenRecording: false,
    accessibility: false,
  }
  const waitingPermissions =
    installed && isMac && (!permissions.screenRecording || !permissions.accessibility)

  // Initial status & permission probe, plus 1.5s polling while waiting for macOS TCC grants.
  useEffect(() => {
    if (!installed || isWeb) return
    let cancelled = false
    const probe = async (): Promise<void> => {
      try {
        const next = await window.kettu.remoteDesktop.request('remoteDesktop.probePermissions', {})
        if (!cancelled) setHostStatus(next)
      } catch {
        try {
          const fallback = await window.kettu.remoteDesktop.request('remoteDesktop.status', {})
          if (!cancelled) setHostStatus(fallback)
        } catch {
          // Ignore transient startup failures while helper installs.
        }
      }
    }
    void probe()
    const unsub = window.kettu.remoteDesktop.onEvent((event) => {
      if (event.type === 'remoteDesktop.status' && !cancelled) {
        setHostStatus(event.status)
      }
    })
    return () => {
      cancelled = true
      unsub()
    }
  }, [installed])

  useEffect(() => {
    if (!waitingPermissions) return
    let cancelled = false
    const timer = setInterval(() => {
      void window.kettu.remoteDesktop
        .request('remoteDesktop.probePermissions', {})
        .then((next) => {
          if (!cancelled) setHostStatus(next)
        })
        .catch(() => {})
    }, 1_500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [waitingPermissions])

  const patchRemoteDesktop = async (field: string, patch: Partial<typeof rd>): Promise<void> => {
    setSaving(field)
    try {
      await window.kettu.settings.update({ remoteDesktop: patch })
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setSaving(null)
    }
  }

  const openPermissionSettings = async (permission: RemoteDesktopPermissionKind): Promise<void> => {
    setRequestingPerm(permission)
    try {
      const next = await window.kettu.remoteDesktop.request('remoteDesktop.requestPermission', {
        permission,
      })
      setHostStatus(next)
    } catch (err) {
      const off = portErrorCode(err) === 'unavailable' && !(rd.enabled && hostStatus?.enabled)
      const error = off ? t('nativePlugins.remoteDesktop.turnOnFirst') : errorMessage(err)
      toast(t('nativePlugins.toast.failed', { error }), undefined, { tone: 'warning' })
    } finally {
      setRequestingPerm(null)
    }
  }

  const shortcutKeys = acceleratorKeys(stopShortcut || defaultStopShortcut(platform), platform)

  return (
    <section className="k-plug-sec">
      <h3>{t('nativePlugins.sections.settings')}</h3>
      <div className="ui-sg-card">
        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.remoteDesktop.enableLabel')}</b>
            <small>
              {localOnlyLocked
                ? t('nativePlugins.remoteDesktop.enableLocalOnly')
                : t('nativePlugins.remoteDesktop.enableDesc')}
            </small>
          </div>
          <span className="k-native-row__end">
            <SettingSwitch
              label={t('nativePlugins.remoteDesktop.enableLabel')}
              checked={rd.enabled}
              disabled={!installed || localOnlyLocked || saving === 'enabled'}
              onChange={(next) => void patchRemoteDesktop('enabled', { enabled: next })}
            />
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.remoteDesktop.defaultQuality')}</b>
            <small>{t('nativePlugins.remoteDesktop.defaultQualityDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <Segmented<RemoteDesktopQuality>
              size="sm"
              label={t('nativePlugins.remoteDesktop.defaultQuality')}
              value={rd.defaultQuality}
              disabled={!installed || saving === 'defaultQuality'}
              options={[
                { value: 'smooth', label: t('nativePlugins.remoteDesktop.qualityOptions.smooth') },
                { value: 'auto', label: t('nativePlugins.remoteDesktop.qualityOptions.auto') },
                { value: 'crisp', label: t('nativePlugins.remoteDesktop.qualityOptions.crisp') },
                { value: 'native', label: t('nativePlugins.remoteDesktop.qualityOptions.native') },
              ]}
              onChange={(next) =>
                void patchRemoteDesktop('defaultQuality', { defaultQuality: next })
              }
            />
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.remoteDesktop.emergencyShortcut')}</b>
            <small>{t('nativePlugins.remoteDesktop.emergencyShortcutDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <KbdGroup>
              {shortcutKeys.map((key) => (
                <Kbd key={key}>{key}</Kbd>
              ))}
            </KbdGroup>
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.remoteDesktop.autoLock')}</b>
            <small>{t('nativePlugins.remoteDesktop.autoLockDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <SettingSwitch
              label={t('nativePlugins.remoteDesktop.autoLock')}
              checked={rd.autoLockOnDisconnect}
              disabled={!installed || saving === 'autoLockOnDisconnect'}
              onChange={(next) =>
                void patchRemoteDesktop('autoLockOnDisconnect', { autoLockOnDisconnect: next })
              }
            />
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.remoteDesktop.smartModifiers')}</b>
            <small>{t('nativePlugins.remoteDesktop.smartModifiersDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <SettingSwitch
              label={t('nativePlugins.remoteDesktop.smartModifiers')}
              checked={rd.smartModifierMap}
              disabled={!installed || saving === 'smartModifierMap'}
              onChange={(next) =>
                void patchRemoteDesktop('smartModifierMap', { smartModifierMap: next })
              }
            />
          </span>
        </div>
      </div>

      {installed && isMac && (
        <div className="ui-sg-card k-rd-tcc-card">
          <div className="k-rd-tcc-head">
            <b>{t('nativePlugins.remoteDesktop.permissionsCardTitle')}</b>
            <small>{t('nativePlugins.remoteDesktop.permissionsCardDesc')}</small>
          </div>

          <div className="k-native-row">
            <div className="k-native-row__text">
              <b>{t('nativePlugins.remoteDesktop.stepScreenTitle')}</b>
              <small>{t('nativePlugins.remoteDesktop.stepScreenDesc')}</small>
            </div>
            <span className="k-native-row__end">
              {permissions.screenRecording ? (
                <span className="k-native-badge" data-tone="success">
                  {t('nativePlugins.remoteDesktop.permissionGranted')}
                </span>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={requestingPerm === 'screenRecording'}
                  onClick={() => void openPermissionSettings('screenRecording')}
                >
                  {t('nativePlugins.remoteDesktop.openSystemSettings')}
                </Button>
              )}
            </span>
          </div>

          <div className="k-native-row">
            <div className="k-native-row__text">
              <b>{t('nativePlugins.remoteDesktop.stepAccessibilityTitle')}</b>
              <small>{t('nativePlugins.remoteDesktop.stepAccessibilityDesc')}</small>
            </div>
            <span className="k-native-row__end">
              {permissions.accessibility ? (
                <span className="k-native-badge" data-tone="success">
                  {t('nativePlugins.remoteDesktop.permissionGranted')}
                </span>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={requestingPerm === 'accessibility'}
                  onClick={() => void openPermissionSettings('accessibility')}
                >
                  {t('nativePlugins.remoteDesktop.openSystemSettings')}
                </Button>
              )}
            </span>
          </div>

          {waitingPermissions && (
            <div className="k-rd-tcc-poll" role="status" aria-live="polite">
              <LoadingDots decorative className="size-3 text-(--accent)" />
              <span>{t('nativePlugins.remoteDesktop.pollingHint')}</span>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
