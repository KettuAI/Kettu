// Tier 3 客户端原生插件单一家园（PluginHome）：
// 1:1 还原 `designs/marketplace-v2-hifi/08-plugin-home-island.html`，
// 提供完全独立的组件与 Hook，可直接挂载至 Marketplace 的 Installed › Plugins › This computer
// 及 ListingPage，零侵入现有 Marketplace 页面文件。

import { useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowReloadHorizontalIcon,
  CheckmarkBadge01Icon,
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
  formatNativePluginBytes,
  nativePluginLocaleText,
  type NativePluginId,
  type NativePluginWhereDescriptor,
} from '@shared/native-plugins'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import {
  DangerButton,
  LoadingDots,
  Meter,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import { ConfirmDialog } from './dialogs'
import { useNativePlugin } from './native-plugin-hooks'
import { ListingFrame, ListingSkeleton, Missing } from './parts'
import { PluginSide } from './plugin-ui'
import { KindTag } from './rows'
import './native-plugin-home.css'

/** 原生插件实体图标磁贴（Dynamic Island 使用 1:1 刘海胶囊 SVG，其余插件使用原生设备图标）。 */
export function NativePluginIcon({
  id,
  size = 'big',
}: {
  id: NativePluginId
  size?: 'row' | 'big' | 'small'
}) {
  const glyphSize = size === 'big' ? 40 : size === 'row' ? 24 : 15
  if (id === DYNAMIC_ISLAND_PLUGIN_ID) {
    return (
      <span className="k-native-tile" data-size={size} aria-hidden>
        <svg width={glyphSize} height={glyphSize} viewBox="0 0 28 28" fill="none">
          <rect
            x="2"
            y="9"
            width="24"
            height="10"
            rx="5"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeOpacity="0.28"
            strokeWidth="1"
          />
          <circle cx="8" cy="14" r="2.2" fill="var(--attention-dot)" />
          <rect
            x="13"
            y="12.75"
            width="9"
            height="2.5"
            rx="1.25"
            fill="currentColor"
            fillOpacity="0.82"
          />
        </svg>
      </span>
    )
  }
  return (
    <span className="k-native-tile" data-size={size} aria-hidden>
      <Icon icon={LaptopIcon} size={size === 'big' ? 30 : size === 'row' ? 20 : 14} />
    </span>
  )
}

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

/** 灵动岛专属配置卡片：与系统设置真实联动更新与额度提醒开关。 */
function DynamicIslandSettingsCard({ installed }: { installed: boolean }) {
  const { t } = useTranslation('marketplace')
  const updatesOn = useSettingsStore((s) => s.settings.notifications.updates)
  const planLimitsOn = useSettingsStore((s) => s.settings.notifications.planLimits)
  const [saving, setSaving] = useState<'updates' | 'planLimits' | null>(null)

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
export function NativePluginHome({ id, back, backLabel, onUninstalled }: NativePluginHomeProps) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const { plugin, loading, error } = useNativePlugin(id)
  const [busy, setBusy] = useState<'install' | 'toggle' | 'restart' | 'uninstall' | null>(null)
  const [confirmUninstall, setConfirmUninstall] = useState(false)

  if (!plugin) {
    return (
      <ListingFrame back={back} label={backLabel ?? t('nativePlugins.backLabel')}>
        {loading && !error ? <ListingSkeleton /> : <Missing back={back} />}
      </ListingFrame>
    )
  }

  const { manifest, installState, installProgress, installError, runState, permissions } = plugin
  const texts = nativePluginLocaleText(manifest, locale)
  const title = texts.title
  const summary = texts.summary ?? texts.description
  const isIsland = plugin.id === DYNAMIC_ISLAND_PLUGIN_ID
  const installed = installState === 'installed'
  const installing = installState === 'downloading' || installState === 'verifying'
  const sizeLabel = formatNativePluginBytes(plugin.diskBytes ?? manifest.sizeBytes)

  const runStatusText = !installed
    ? t('nativePlugins.state.notInstalled')
    : runState.state === 'running'
      ? isIsland
        ? t('nativePlugins.state.running')
        : t('nativePlugins.state.runningGeneric')
      : runState.state === 'starting'
        ? t('nativePlugins.state.starting')
        : runState.state === 'failed'
          ? t('nativePlugins.state.failed')
          : t('nativePlugins.state.off')

  const runDataState = !installed ? 'off' : runState.state

  const handleInstall = async (): Promise<void> => {
    setBusy('install')
    try {
      await window.kettu.nativePlugins.install(plugin.id)
      toast(t('nativePlugins.toast.installed', { name: title }), undefined, { tone: 'success' })
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
  }

  const handleToggle = async (next: boolean): Promise<void> => {
    setBusy('toggle')
    try {
      await window.kettu.nativePlugins.setEnabled(plugin.id, next)
    } catch (err) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(err) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setBusy(null)
    }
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
      label: t('nativePlugins.side.runtimeTier'),
      value: t('nativePlugins.side.runtimeTierValue'),
    },
    {
      label: t('nativePlugins.side.scope'),
      value: t('nativePlugins.side.scopeValue', { platform: plugin.platformLabel }),
    },
    {
      label: t('nativePlugins.side.publisher'),
      value: (
        <span className="inline-flex items-center gap-1">
          <span>{manifest.publisher}</span>
          {manifest.official && (
            <span className="k-native-official" title={t('nativePlugins.official')}>
              <Icon icon={CheckmarkBadge01Icon} size={13} />
            </span>
          )}
        </span>
      ),
    },
    {
      label: t('nativePlugins.side.version'),
      value: t('nativePlugins.side.versionSynced', {
        version: plugin.installedVersion ?? manifest.version,
      }),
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
        : null

  return (
    <ListingFrame back={back} label={backLabel ?? t('nativePlugins.backLabel')} rise>
      <header className="k-mkt-head">
        <NativePluginIcon id={plugin.id} size="big" />
        <span className="k-mkt-head__title">
          <span className="k-mkt-head__name">
            <h1>{title}</h1>
            <KindTag kind="plugin" />
            <span className="k-native-tag">
              <Icon icon={LaptopIcon} size={11} />
              {t('nativePlugins.tag', { platform: plugin.platformLabel })}
            </span>
          </span>
          <span className="k-native-meta">
            <span>{manifest.publisher}</span>
            {manifest.official && (
              <span className="k-native-official" title={t('nativePlugins.official')}>
                <Icon icon={CheckmarkBadge01Icon} size={13} />
                <span>{t('nativePlugins.official')}</span>
              </span>
            )}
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

        <span className="k-mkt-head__act">
          {installed ? (
            <>
              <SettingSwitch
                label={t('listing.switch', { name: title })}
                checked={plugin.enabled}
                disabled={busy !== null}
                onChange={(next) => void handleToggle(next)}
              />
              <Dropdown
                align="end"
                items={[
                  {
                    label: t('nativePlugins.restart'),
                    icon: ArrowReloadHorizontalIcon,
                    disabled: busy !== null,
                    onSelect: () => void handleRestart(),
                  },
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
              onClick={() => void handleInstall()}
            >
              {installing
                ? installProgress?.stage === 'verifying'
                  ? t('nativePlugins.verifying')
                  : t('nativePlugins.downloading', { percent: installProgress?.percent ?? 0 })
                : t('nativePlugins.install')}
            </Button>
          )}
        </span>
      </header>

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

      <div className="k-mkt-body">
        <div className="k-mkt-body__main kettu-sd k-plug-home">
          {isIsland && <DynamicIslandSettingsCard installed={installed} />}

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
                    <b>{permLocale?.title ?? 'Sandboxed stdio JSON IPC'}</b>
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
            </div>
          </section>

          {installed && (
            <div className="k-native-foot">
              <span className="k-native-foot__hint">
                {isIsland
                  ? t('nativePlugins.uninstallHint', { size: sizeLabel })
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
            title={t('nativePlugins.remove.title', { name: title })}
            body={
              isIsland
                ? t('nativePlugins.remove.bodyIsland', { size: sizeLabel })
                : t('nativePlugins.remove.bodyGeneric', { name: title, size: sizeLabel })
            }
            confirm={t('nativePlugins.remove.confirm')}
            action={handleUninstall}
          />
        </div>

        <PluginSide rows={sideRows} />
      </div>
    </ListingFrame>
  )
}
