// Tier 3 客户端原生插件单一家园（PluginHome）：
// 1:1 还原 `designs/marketplace-v2-hifi/08-plugin-home-island.html`，
// 提供完全独立的组件与 Hook，可直接挂载至 Marketplace 的 Installed › Plugins › This computer
// 及 ListingPage，零侵入现有 Marketplace 页面文件。

import { useEffect, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  Delete02Icon,
  Download04Icon,
  LaptopIcon,
  MoreHorizontalIcon,
  Notification01Icon,
  SecurityCheckIcon,
  Shield01Icon,
  SmartPhone01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  DYNAMIC_ISLAND_PLUGIN_ID,
  PROTOCOL_BRIDGE_PLUGIN_ID,
  REMOTE_DESKTOP_PLUGIN_ID,
  formatNativePluginBytes,
  nativePluginLocaleText,
  type NativePluginId,
  type NativePluginWhereDescriptor,
} from '@shared/native-plugins'
import { acceleratorKeys, defaultStopShortcut } from '@shared/computer-use'
import { canRunOn } from '@shared/marketplace-computers'
import { platformName } from '@shared/platform'
import { describePermission } from '@shared/plugins'
import type {
  RemoteDesktopHostStatus,
  RemoteDesktopPermissionKind,
  RemoteDesktopQuality,
} from '@shared/remote-desktop'
import type { IslandStyle } from '@shared/settings'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Kbd, KbdGroup } from '@renderer/components/ui/kbd'
import { toast } from '@renderer/components/ui/toast'
import { isWeb, platform } from '@renderer/lib/platform'
import {
  DangerButton,
  LoadingDots,
  Meter,
  Segmented,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import type { MarketplaceTab } from '@renderer/stores/view'
import { ConfirmDialog } from './dialogs'
import { backLabelForTab } from './item-page-model'
import { InstalledItemPart } from './item-parts'
import { PublisherField } from './market-card'
import { useChosenComputerFacts } from './multi-host'
import { NativePluginSessionGuardDialog } from './update-dialogs'
import { useNativePlugin, useNativePluginsStore } from './native-plugin-hooks'
import { ListingFrame, ListingSkeleton, Missing } from './parts'
import { TurnOnRecalledDialog } from './plugin-recall'
import { NativeRecallPanel } from './plugin-recall-panel'
import { PluginSide } from './plugin-ui'
import { KindTag } from './rows'
import { nativeReady } from './native-install'
import { NativeInstallDialog } from './native-install-dialog'
import { NativePluginIcon } from './native-plugin-icon'
import './native-plugin-home.css'

export { NativePluginIcon }

const WHERE_ICONS: Record<NativePluginWhereDescriptor['icon'], IconSvgElement> = {
  laptop: LaptopIcon,
  bell: Notification01Icon,
  device: SmartPhone01Icon,
  shield: Shield01Icon,
}

function localizedField(
  fallback: string,
  map: Record<string, string> | undefined,
  locale: string,
): string {
  if (!map) return fallback
  const short = locale.split('-')[0] ?? locale
  return map[locale] ?? map[short] ?? map.en ?? fallback
}

/** Remote Desktop local host configuration card, macOS TCC 2-step guide, quality, shortcut, and auto-lock. */
function RemoteDesktopSettingsCard({ installed }: { installed: boolean }) {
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
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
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

/** 灵动岛专属配置卡片：与系统设置真实联动形态偏好、更新与额度提醒开关。 */
function DynamicIslandSettingsCard({ installed }: { installed: boolean }) {
  const { t } = useTranslation('marketplace')
  const islandStyle = useSettingsStore((s) => s.settings.notifications.islandStyle)
  const updatesOn = useSettingsStore((s) => s.settings.notifications.updates)
  const planLimitsOn = useSettingsStore((s) => s.settings.notifications.planLimits)
  const [saving, setSaving] = useState<'islandStyle' | 'updates' | 'planLimits' | null>(null)

  const changeStyle = async (next: IslandStyle): Promise<void> => {
    setSaving('islandStyle')
    try {
      await window.kettu.settings.update({ notifications: { islandStyle: next } })
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setSaving(null)
    }
  }

  const toggleNotice = async (field: 'updates' | 'planLimits', next: boolean): Promise<void> => {
    setSaving(field)
    try {
      await window.kettu.settings.update({ notifications: { [field]: next } })
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setSaving(null)
    }
  }

  return (
    <section className="k-plug-sec">
      <h3>{t('nativePlugins.sections.settings')}</h3>
      <div className="ui-sg-card">
        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.islandSettings.cutoutStyle')}</b>
            <small>{t('nativePlugins.islandSettings.cutoutStyleDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <Segmented<IslandStyle>
              size="sm"
              label={t('nativePlugins.islandSettings.cutoutStyle')}
              value={islandStyle}
              disabled={!installed || saving === 'islandStyle'}
              options={[
                { value: 'auto', label: t('nativePlugins.islandSettings.cutoutStyleOptions.auto') },
                {
                  value: 'notch',
                  label: t('nativePlugins.islandSettings.cutoutStyleOptions.notch'),
                },
                { value: 'pill', label: t('nativePlugins.islandSettings.cutoutStyleOptions.pill') },
              ]}
              onChange={(next) => void changeStyle(next)}
            />
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.islandSettings.replaceNotifications')}</b>
            <small>{t('nativePlugins.islandSettings.replaceNotificationsDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <span className="k-native-badge" data-tone={installed ? 'success' : undefined}>
              {t('nativePlugins.badge.automatic')}
            </span>
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.islandSettings.remoteHosts')}</b>
            <small>{t('nativePlugins.islandSettings.remoteHostsDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <span className="k-native-badge">{t('nativePlugins.badge.builtin')}</span>
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.islandSettings.updateAlerts')}</b>
            <small>{t('nativePlugins.islandSettings.updateAlertsDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <SettingSwitch
              label={t('nativePlugins.islandSettings.updateAlerts')}
              checked={updatesOn}
              disabled={!installed || saving === 'updates'}
              onChange={(next) => void toggleNotice('updates', next)}
            />
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.islandSettings.quotaAlerts')}</b>
            <small>{t('nativePlugins.islandSettings.quotaAlertsDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <SettingSwitch
              label={t('nativePlugins.islandSettings.quotaAlerts')}
              checked={planLimitsOn}
              disabled={!installed || saving === 'planLimits'}
              onChange={(next) => void toggleNotice('planLimits', next)}
            />
          </span>
        </div>

        <div className="k-native-row">
          <div className="k-native-row__text">
            <b>{t('nativePlugins.islandSettings.stuckThreshold')}</b>
            <small>{t('nativePlugins.islandSettings.stuckThresholdDesc')}</small>
          </div>
          <span className="k-native-row__end">
            <span className="k-native-badge">
              {t('nativePlugins.islandSettings.stuckMinutes', { minutes: 5 })}
            </span>
          </span>
        </div>
      </div>
    </section>
  )
}

export interface NativePluginHomeProps {
  /** 要展示的 Tier 3 客户端原生插件 ID（例如 `sh.kettu.dynamic-island`）。 */
  id: NativePluginId
  /** Rail tab this item was opened from. */
  tab?: MarketplaceTab
  /** 点击返回按钮时的导航回调。 */
  back: () => void
  /** 可选自定义返回文案，默认 `Installed · Plugins` / `已安装 · 插件`。 */
  backLabel?: string
  /** 可选卸载完成回调（未传时停留在当前条目页原地呈现未安装态）。 */
  onUninstalled?: () => void
}

/**
 * Tier 3 客户端原生插件的单一家园页面组件：
 * - 头部呈现图标、名称、Plugin + Native 平台标签、Official 认证徽章、版本、实时运行态与启停开关/安装按钮；
 * - 主栏展示崩溃/校验异常横幅、功能设置、出现位置、原生进程与权限安全卡片、以及卸载区与确认弹窗；
 * - 右栏展示运行档位、作用域、发布者、同步版本、磁盘占用、代码签名与开源协议。
 */
export function NativePluginHome({
  id,
  tab = 'plugins',
  back,
  backLabel,
  onUninstalled,
}: NativePluginHomeProps) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const chosen = useChosenComputerFacts()
  const { plugin, loading, error } = useNativePlugin(id)
  const [busy, setBusy] = useState<
    | 'install'
    | 'toggle'
    | 'restart'
    | 'uninstall'
    | 'check'
    | 'update'
    | 'rollback'
    | 'defer'
    | null
  >(null)
  const [confirmUninstall, setConfirmUninstall] = useState(false)
  const [sessionGuardOpen, setSessionGuardOpen] = useState(false)
  const [askingInstall, setAskingInstall] = useState(false)
  const [askingTurnOn, setAskingTurnOn] = useState(false)
  const resolvedBackLabel = backLabel ?? backLabelForTab(tab, t)

  if (!plugin) {
    return (
      <ListingFrame back={back} label={resolvedBackLabel} preserveLabel={Boolean(backLabel)}>
        {loading && !error ? <ListingSkeleton /> : <Missing back={back} />}
      </ListingFrame>
    )
  }

  const {
    manifest,
    installState,
    installProgress,
    installError,
    updateError,
    runState,
    permissions,
  } = plugin
  const texts = nativePluginLocaleText(manifest, locale)
  const title = texts.title
  const summary = texts.summary ?? texts.description
  const isIsland = plugin.id === DYNAMIC_ISLAND_PLUGIN_ID
  const isRemoteDesktop = plugin.id === REMOTE_DESKTOP_PLUGIN_ID
  // Started by the agent host when a session needs it, so it has nothing to switch or restart.
  const onDemand = plugin.id === PROTOCOL_BRIDGE_PLUGIN_ID
  const installed = chosen.thisComputer && installState === 'installed'
  const installing =
    chosen.thisComputer && (installState === 'downloading' || installState === 'verifying')
  const sizeLabel = formatNativePluginBytes(plugin.diskBytes ?? manifest.sizeBytes)

  const recalled = plugin.recall?.stopped ? plugin.recall : null
  const runStatusText = !installed
    ? t('nativePlugins.state.notInstalled')
    : recalled
      ? t('plugin.state.recalled')
      : onDemand
        ? t('nativePlugins.state.onDemand')
        : runState.state === 'running'
          ? isIsland
            ? t('nativePlugins.state.running')
            : t('nativePlugins.state.runningGeneric')
          : runState.state === 'starting'
            ? t('nativePlugins.state.starting')
            : runState.state === 'failed'
              ? t('nativePlugins.state.failed')
              : t('nativePlugins.state.off')

  const runDataState = !installed ? 'off' : recalled ? 'failed' : runState.state

  const handleInstall = async (acceptRecall?: string): Promise<void> => {
    setBusy('install')
    try {
      await window.kettu.nativePlugins.install(plugin.id, acceptRecall)
      nativeReady(plugin, chosen.name)
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleToggle = async (next: boolean, acceptRecall?: string): Promise<void> => {
    setBusy('toggle')
    try {
      await window.kettu.nativePlugins.setEnabled(plugin.id, next, acceptRecall)
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  /** Its switch: turning on one a recall keeps off asks first. */
  const turn = (on: boolean): void => {
    if (on && recalled) setAskingTurnOn(true)
    else void handleToggle(on)
  }

  const handleRestart = async (): Promise<void> => {
    setBusy('restart')
    try {
      await window.kettu.nativePlugins.restart(plugin.id)
      toast(t('nativePlugins.toast.restarted', { name: title }), undefined, { tone: 'success' })
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleCheckUpdates = async (): Promise<void> => {
    setBusy('check')
    try {
      const list = await useNativePluginsStore.getState().checkUpdates(plugin.id)
      const updated = list.find((item) => item.id === plugin.id)
      if (updated?.updateAvailable && updated.latestVersion) {
        toast(
          t('nativePlugins.toast.updateFound', {
            name: title,
            version: updated.latestVersion,
          }),
          undefined,
          { tone: 'success' },
        )
      } else {
        toast(t('nativePlugins.toast.upToDate', { name: title }))
      }
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleUpdate = async (): Promise<void> => {
    if ((plugin.activeSessionCount ?? 0) > 0) {
      setSessionGuardOpen(true)
      return
    }
    setBusy('update')
    try {
      const next = await window.kettu.nativePlugins.update(plugin.id)
      toast(
        t('nativePlugins.toast.updated', {
          name: title,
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

  const handleCancelDefer = async (): Promise<void> => {
    setBusy('defer')
    try {
      await window.kettu.nativePlugins.deferUpdate(plugin.id, false)
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleRollback = async (): Promise<void> => {
    setBusy('rollback')
    try {
      const next = await window.kettu.nativePlugins.rollback(plugin.id)
      toast(
        t('nativePlugins.toast.rolledBack', {
          name: title,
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

  const handleUninstall = async (): Promise<void> => {
    setBusy('uninstall')
    try {
      await window.kettu.nativePlugins.uninstall(plugin.id)
      toast(t('nativePlugins.toast.uninstalled', { name: title }), undefined, { tone: 'success' })
      onUninstalled?.()
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
      throw err
    } finally {
      setBusy(null)
    }
  }

  const permLocale =
    permissions.locales?.[locale] ??
    permissions.locales?.[locale.split('-')[0] ?? locale] ??
    permissions.locales?.en

  const sideRows: { label: string; value: ReactNode }[] = [
    {
      label: t('nativePlugins.side.scope'),
      value: t('nativePlugins.side.scopeValue', { platform: plugin.platformLabel }),
    },
    {
      label: t('nativePlugins.side.publisher'),
      value: (
        <PublisherField
          name={manifest.official ? 'Kettu' : manifest.publisher}
          verified={manifest.official}
          size={13}
        />
      ),
    },
    {
      label: t('nativePlugins.side.version'),
      value: `v${plugin.installedVersion ?? manifest.version}`,
    },
    {
      label: t('nativePlugins.side.diskSize'),
      value: sizeLabel,
    },
    ...(permissions.signingIdentity
      ? [
          {
            label: t('nativePlugins.side.signing'),
            value: permissions.signingIdentity,
          },
        ]
      : []),
    ...(permissions.sha256Verified
      ? [
          {
            label: t('nativePlugins.side.verification'),
            value: t('nativePlugins.side.verified'),
          },
        ]
      : []),
    ...(manifest.license
      ? [
          {
            label: t('nativePlugins.side.license'),
            value: manifest.license,
          },
        ]
      : []),
  ]

  const failureBanner =
    installState === 'error' && installError
      ? {
          title: t('nativePlugins.failure.installErrorTitle'),
          body: installError,
          actionLabel: t('nativePlugins.retry'),
          onAction: () => void handleInstall(),
        }
      : installed && runState.state === 'failed'
        ? {
            title: t(`nativePlugins.failure.${runState.reason}Title`),
            body: t(`nativePlugins.failure.${runState.reason}Body`),
            actionLabel:
              runState.reason === 'crashed'
                ? t('nativePlugins.retry')
                : t('nativePlugins.reinstall'),
            onAction:
              runState.reason === 'crashed'
                ? () => void handleRestart()
                : () => void handleInstall(),
          }
        : installed && updateError
          ? {
              title: t('nativePlugins.failure.updateErrorTitle'),
              body: updateError,
              actionLabel: t('nativePlugins.retry'),
              onAction: () => void handleUpdate(),
            }
          : installed && installError
            ? {
                title: t('nativePlugins.failure.installErrorTitle'),
                body: installError,
                actionLabel: t('nativePlugins.retry'),
                onAction: () => void handleInstall(),
              }
            : null

  const actions = (
    <>
      {!chosen.thisComputer ? (
        <span className="mk4-cant">
          {canRunOn(chosen, {
            desktopOnly: !manifest.headless,
            platforms: manifest.platforms,
            remoteInstallable: false,
          })
            ? t('computers.otherNotHere.installItself', { name: chosen.name })
            : t('computers.notOnPlatform', { system: platformName(chosen.platform) })}
        </span>
      ) : installed ? (
        <>
          {!onDemand && (
            <SettingSwitch
              label={t('listing.switch', { name: title })}
              checked={plugin.enabled}
              disabled={busy !== null}
              onChange={turn}
            />
          )}
          <Dropdown
            align="end"
            items={[
              {
                label:
                  busy === 'check' || Boolean(plugin.checkingUpdate)
                    ? t('updates.checking')
                    : t('nativePlugins.checkUpdates'),
                icon: ArrowReloadHorizontalIcon,
                disabled: busy !== null || Boolean(plugin.checkingUpdate),
                onSelect: () => void handleCheckUpdates(),
              },
              ...(onDemand
                ? []
                : [
                    {
                      label: t('nativePlugins.restart'),
                      icon: ArrowReloadHorizontalIcon,
                      disabled: busy !== null,
                      onSelect: () => void handleRestart(),
                    },
                  ]),
              ...(plugin.previousVersion
                ? [
                    {
                      label: t('nativePlugins.rollback', { version: plugin.previousVersion }),
                      icon: ArrowReloadHorizontalIcon,
                      disabled: busy !== null,
                      onSelect: () => void handleRollback(),
                    },
                  ]
                : []),
              {
                label: t('listing.uninstall'),
                icon: Delete02Icon,
                danger: true,
                divider: true,
                disabled: busy !== null,
                onSelect: () => setConfirmUninstall(true),
              },
            ]}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className="k-mkt-icon-btn"
                aria-label={t('listing.more', { name: title })}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={toggle}
              >
                <Icon icon={MoreHorizontalIcon} size={16} />
              </button>
            )}
          />
        </>
      ) : (
        <Button
          size="md"
          variant="primary"
          disabled={busy !== null || installing}
          icon={
            installing ? (
              <LoadingDots decorative className="size-3.5 text-current" />
            ) : (
              <Icon icon={Download04Icon} size={14} />
            )
          }
          onClick={() => setAskingInstall(true)}
        >
          {installing
            ? installProgress?.stage === 'verifying'
              ? t('nativePlugins.verifying')
              : t('nativePlugins.downloading', { percent: installProgress?.percent ?? 0 })
            : t('nativePlugins.install')}
        </Button>
      )}
    </>
  )

  return (
    <ListingFrame
      back={back}
      label={resolvedBackLabel}
      crumb={title}
      preserveLabel={Boolean(backLabel)}
      rise
    >
      <InstalledItemPart
        place="page"
        kind="plugin"
        kindName={t('kind.plugin')}
        name={title}
        publisher={manifest.official ? 'Kettu' : manifest.publisher}
        verified={manifest.official}
        description={summary}
        version={plugin.installedVersion ?? manifest.version}
        on={plugin.enabled}
        status={runStatusText}
        parts={{ icon: <NativePluginIcon id={plugin.id} size="big" />, actions }}
      >
        <header className="k-mkt-head">
          <NativePluginIcon id={plugin.id} size="big" />
          <span className="k-mkt-head__title">
            <span className="k-mkt-head__name">
              <h1>{title}</h1>
              <KindTag kind="plugin" />
            </span>
            <span className="k-native-meta">
              <PublisherField
                name={manifest.official ? 'Kettu' : manifest.publisher}
                verified={manifest.official}
                size={13}
              />
              <span className="k-native-meta__sep">·</span>
              <span className="k-mkt-mono">v{plugin.installedVersion ?? manifest.version}</span>
              <span className="k-native-meta__sep">·</span>
              <span className="k-native-run" data-state={runDataState}>
                <span className="k-native-dot" aria-hidden />
                {runStatusText}
              </span>
            </span>
            {summary && <span className="k-mkt-head__line">{summary}</span>}
          </span>

          <span className="k-mkt-head__act">{actions}</span>
        </header>
      </InstalledItemPart>

      {installed && plugin.recall && (
        <NativeRecallPanel
          plugin={plugin}
          recall={plugin.recall}
          busy={busy !== null}
          onUninstall={() => setConfirmUninstall(true)}
          onTurnOn={() => turn(true)}
        />
      )}
      {recalled && (
        <TurnOnRecalledDialog
          name={title}
          recall={recalled}
          open={askingTurnOn}
          onOpenChange={setAskingTurnOn}
          action={() => handleToggle(true, recalled.id)}
        />
      )}
      {installed && !installing && plugin.updateAvailable && plugin.latestVersion && (
        <div className="k-native-progress" role="status" aria-live="polite">
          <div className="k-native-progress__text">
            <b>
              {plugin.updateDeferred
                ? t('updates.afterDisconnectTitle', { version: plugin.latestVersion })
                : t('nativePlugins.updateBanner.title', { version: plugin.latestVersion })}
            </b>
            <small>
              {plugin.updateDeferred
                ? t('updates.afterDisconnectBody')
                : localizedField(
                    t('nativePlugins.updateBanner.fallbackBody'),
                    plugin.updateNotes ?? undefined,
                    locale,
                  )}
            </small>
          </div>
          {plugin.updateDeferred ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => void handleCancelDefer()}
            >
              {t('updates.cancelDeferred')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null}
              icon={<Icon icon={Download04Icon} size={13} />}
              onClick={() => void handleUpdate()}
            >
              {(plugin.activeSessionCount ?? 0) > 0
                ? t('updates.updateEllipsis')
                : t('nativePlugins.updateBanner.action')}
            </Button>
          )}
        </div>
      )}
      {sessionGuardOpen && (
        <NativePluginSessionGuardDialog
          plugin={plugin}
          open={sessionGuardOpen}
          onOpenChange={setSessionGuardOpen}
        />
      )}

      {installing && installProgress && (
        <div className="k-native-progress" role="status" aria-live="polite">
          <LoadingDots decorative className="size-4 text-(--accent)" />
          <div className="k-native-progress__text">
            <b>
              {installProgress.stage === 'verifying'
                ? t('nativePlugins.verifying')
                : t('nativePlugins.downloading', { percent: installProgress.percent })}
            </b>
            <Meter
              value={installProgress.percent}
              label={title}
              text={`${installProgress.percent}%`}
              long
            />
          </div>
        </div>
      )}

      {failureBanner && (
        <div className="k-native-alert" role="alert">
          <Icon icon={Alert02Icon} size={16} />
          <div className="k-native-alert__body">
            <b>{failureBanner.title}</b>
            <small>{failureBanner.body}</small>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy !== null}
            onClick={failureBanner.onAction}
          >
            {failureBanner.actionLabel}
          </Button>
        </div>
      )}

      <PluginSide rows={sideRows} />

      <div className="k-mkt-body">
        <div className="k-mkt-body__main kettu-sd k-plug-home">
          {isIsland && <DynamicIslandSettingsCard installed={installed} />}
          {isRemoteDesktop && <RemoteDesktopSettingsCard installed={installed} />}

          {plugin.where.length > 0 && (
            <section className="k-plug-sec">
              <h3>{t('nativePlugins.sections.where')}</h3>
              <div className="ui-sg-card">
                {plugin.where.map((item) => (
                  <div key={item.id} className="k-native-row">
                    <div className="k-native-row__lead">
                      <Icon icon={WHERE_ICONS[item.icon] ?? LaptopIcon} size={15} />
                      <div className="k-native-row__text">
                        <b>{localizedField(item.title, item.titles, locale)}</b>
                        <small>{localizedField(item.description, item.descriptions, locale)}</small>
                      </div>
                    </div>
                    <span className="k-native-row__end">
                      <span
                        className="k-native-badge"
                        data-tone={item.badge === 'active' ? 'success' : undefined}
                      >
                        {t(`nativePlugins.badge.${item.badge}`)}
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="k-plug-sec">
            <h3>{t('nativePlugins.sections.permissions')}</h3>
            <div className="ui-sg-card">
              <div className="k-native-row">
                <div className="k-native-row__lead">
                  <Icon icon={Shield01Icon} size={15} />
                  <div className="k-native-row__text">
                    <b>{permLocale?.title ?? t('nativePlugins.permissionsFallbackTitle')}</b>
                    <small>{permLocale?.description ?? permissions.summary}</small>
                  </div>
                </div>
                <span className="k-native-row__end">
                  {permissions.notarized && (
                    <span className="k-native-badge">
                      <Icon icon={SecurityCheckIcon} size={12} />
                      {t('nativePlugins.badge.notarized')}
                    </span>
                  )}
                  {permissions.sha256Verified && (
                    <span className="k-native-badge" data-tone="success">
                      {t('nativePlugins.badge.sha256Verified')}
                    </span>
                  )}
                </span>
              </div>
              {(manifest.permissions ?? []).map((perm) => {
                const desc = describePermission(perm)
                return (
                  <div key={perm} className="k-native-row">
                    <div className="k-native-row__text">
                      <b>{desc ? t(desc.nameKey, desc.params) : perm}</b>
                      {desc && <small>{t(desc.descriptionKey, desc.params)}</small>}
                    </div>
                    <span className="k-native-row__end">
                      {desc?.risk === 'high' && (
                        <span className="k-native-badge" data-tone="danger">
                          {t('nativePlugins.badge.highRisk')}
                        </span>
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
          </section>

          {installed && (
            <div className="k-native-foot">
              <span className="k-native-foot__hint">
                {isIsland
                  ? t('nativePlugins.uninstallHint', { size: sizeLabel })
                  : isRemoteDesktop
                    ? t('nativePlugins.uninstallHintRemoteDesktop', { size: sizeLabel })
                    : t('nativePlugins.uninstallHintGeneric', { size: sizeLabel })}
              </span>
              <DangerButton
                busy={busy === 'uninstall'}
                disabled={busy !== null}
                onClick={() => setConfirmUninstall(true)}
              >
                <Icon icon={Delete02Icon} size={13} />
                {t('nativePlugins.uninstall')}
              </DangerButton>
            </div>
          )}

          <ConfirmDialog
            open={confirmUninstall}
            onOpenChange={setConfirmUninstall}
            title={
              isIsland || isRemoteDesktop
                ? t('nativePlugins.remove.title', { name: title })
                : t('nativePlugins.remove.titleSpaced', { name: title })
            }
            body={
              isIsland
                ? t('nativePlugins.remove.bodyIsland', { size: sizeLabel })
                : isRemoteDesktop
                  ? t('nativePlugins.remove.bodyRemoteDesktop', { size: sizeLabel })
                  : t('nativePlugins.remove.bodyGeneric', { name: title, size: sizeLabel })
            }
            sub={isRemoteDesktop ? t('nativePlugins.remove.subRemoteDesktop') : undefined}
            confirm={t('nativePlugins.remove.confirm')}
            action={handleUninstall}
          />
          {askingInstall && (
            <NativeInstallDialog
              plugin={plugin}
              host={chosen.name}
              onCancel={() => setAskingInstall(false)}
              onInstall={(acceptRecall) => {
                setAskingInstall(false)
                void handleInstall(acceptRecall)
              }}
            />
          )}
        </div>
      </div>
    </ListingFrame>
  )
}
