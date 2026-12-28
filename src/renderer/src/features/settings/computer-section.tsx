import { useCallback, useEffect, useState } from 'react'
import { Cursor01Icon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  COMPUTER_BLOCKED_APPS_SINCE,
  computerAppGrantKey,
  normalizeComputerAppId,
  sameComputerAppGrant,
  sameComputerAppId,
  type ComputerApp,
  type ComputerUseStatus,
} from '@shared/computer-use'
import { hostIsSince } from '@shared/project-menu'
import type { Platform } from '@shared/platform'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext } from '@renderer/lib/host-features'
import { useHostPlatform } from '@renderer/lib/host-platform'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { useViewStore } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { Pill, SetButton } from './controls'
import {
  AllowedAppRow,
  BlockedAppAdder,
  ComputerPending,
  ComputerSwitch,
  ComputerUnavailable,
  PermissionRow,
  PermissionStatus,
  RemoteAgentAutomationControl,
  StopShortcut,
} from './computer-rows'
import { systemHas, type GroupDef, type RowDef, type SectionDef } from './model'
import { GroupNote } from './rows'

export type ComputerSupport = 'loading' | 'supported' | 'unsupported' | 'older'

function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}

/** The host's computer use status, read again when the section opens, reconnects or focuses. */
function useComputerStatus(enabled: boolean): {
  status: ComputerUseStatus | null
  failed: boolean
  reload: () => void
} {
  const scope = useHostScope()
  const shown = useViewStore((s) => s.settings.open && s.settings.section === 'permissions')
  const webConnection = useWebHostStore((s) => s.host?.connection.state ?? null)
  const [result, setResult] = useState<{
    hostId: string | null
    status: ComputerUseStatus | null
    failed: boolean
  }>({ hostId: scope.hostId, status: null, failed: false })
  const [attempt, setAttempt] = useState(0)
  const reload = useCallback(() => setAttempt((n) => n + 1), [])

  useEffect(() => {
    // 仅在“使用电脑”设置页可见时查询状态，避免打开设置即拉起系统权限检查 IPC。
    if (!enabled || !shown) return
    let live = true
    void scope.api.computerStatus().then(
      (next) => {
        if (live) setResult({ hostId: scope.hostId, status: next, failed: false })
      },
      () => {
        if (live) setResult({ hostId: scope.hostId, status: null, failed: true })
      },
    )
    return () => {
      live = false
    }
  }, [enabled, scope, shown, webConnection, attempt])

  useEffect(() => {
    if (!enabled || !shown) return
    // The user grants a permission in System Settings and comes back.
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [enabled, shown, reload])

  if (!enabled || result.hostId !== scope.hostId) {
    return { status: null, failed: false, reload }
  }
  return { status: result.status, failed: result.failed, reload }
}

/** What the driver can do on this Linux desktop, as one line. */
export function linuxLine(status: ComputerUseStatus, t: TFunction<'settings'>): string {
  const desktop = status.desktop ?? t('computer.desktop.unknown')
  if (status.sessionType === 'x11') return t('computer.desktop.x11', { desktop })
  if (status.sessionType === 'wayland') {
    const lower = desktop.toLowerCase()
    if (lower.includes('kde')) return t('computer.desktop.kde', { desktop })
    if (lower.includes('gnome')) return t('computer.desktop.gnome', { desktop })
    return t('computer.desktop.wayland', { desktop })
  }
  return t('computer.desktop.none')
}

export interface ComputerSectionInput {
  t: TFunction<'settings'>
  /** Whether computer use is currently turned on for this host. */
  enabled?: boolean
  /** Whether managing a remote host (system permission dialogs stay local, settings edit remotely). */
  remote: boolean
  support: ComputerSupport
  hostName: string
  hostParams: { context?: 'web'; host?: string }
  targetPlatform: Platform
  allowedApps: readonly ComputerApp[]
  blockedApps: readonly ComputerApp[]
  blockedAppsSupported?: boolean
  status: ComputerUseStatus | null
  statusFailed: boolean
  removeError: string | null
  blockedError: string | null
  pickingBlockedApp?: boolean
  onReload: () => void
  onRemoveApp: (app: ComputerApp) => void
  onAddBlockedApp: (app: ComputerApp) => Promise<void>
  onPickBlockedApp?: () => void
  onRemoveBlockedApp: (id: string) => void
}

/** 构建「设置 › Computer use」分区：本机与支持桌面控制的远程主机均支持编辑设置，仅系统权限弹窗限定在本机执行 */
export function buildComputerUseSection({
  t,
  enabled = true,
  remote,
  support,
  hostName,
  hostParams,
  targetPlatform,
  allowedApps,
  blockedApps,
  blockedAppsSupported = true,
  status,
  statusFailed,
  removeError,
  blockedError,
  pickingBlockedApp = false,
  onReload,
  onRemoveApp,
  onAddBlockedApp,
  onPickBlockedApp,
  onRemoveBlockedApp,
}: ComputerSectionInput): SectionDef {
  const base = {
    id: 'computer-use' as const,
    title: t('sections.computer-use'),
    description: t('pages.computer-use', hostParams),
    icon: Cursor01Icon,
  }

  if (remote && support !== 'supported') {
    return {
      ...base,
      rows: [
        {
          id: 'enabled',
          setting: 'computer-use.enabled',
          params: hostParams,
          description:
            support === 'unsupported'
              ? t('computer.none.title')
              : support === 'older'
                ? t('computer.older.title')
                : null,
          searchOnly: true,
          render: () => null,
        },
      ],
      footer:
        support === 'loading' ? <ComputerPending /> : <ComputerUnavailable reason={support} />,
    }
  }

  const showMacPermissions =
    systemHas('computer-use.accessibility', targetPlatform) &&
    Boolean(status?.accessibility && status.screenRecording)
  const showWindows = systemHas('computer-use.windows', targetPlatform)
  const showLinux = systemHas('computer-use.desktop', targetPlatform) && Boolean(status)

  const main = group('computer-use', t('computer.groups.use'), {
    unlabeled: true,
    note: enabled ? (
      <>
        {remote && statusFailed && (
          <GroupNote>
            {t(
              hostName
                ? 'computer.permission.unavailable'
                : 'computer.permission.unavailableGeneric',
              { host: hostName },
            )}
          </GroupNote>
        )}
        {status && !status.driver && <GroupNote>{t('computer.noDriver')}</GroupNote>}
        <GroupNote>{t('computer.blocked')}</GroupNote>
      </>
    ) : undefined,
  })
  const permissions = group(
    'permissions',
    hostName
      ? t('computer.groups.permissions', hostParams)
      : remote
        ? t('computer.groups.permissionsRemote')
        : t('computer.groups.permissions'),
    {
      note: showMacPermissions ? <GroupNote>{t('computer.permission.note')}</GroupNote> : undefined,
    },
  )
  const allowed = group('allowed-apps', t('computer.groups.allowedApps'), {
    count: allowedApps.length,
    note: removeError ? <GroupNote>{removeError}</GroupNote> : undefined,
  })
  const blocked = group('blocked-apps', t('computer.groups.blockedApps'), {
    count: blockedApps.length,
    actions:
      !remote && blockedAppsSupported && onPickBlockedApp ? (
        <SetButton loading={pickingBlockedApp} onClick={onPickBlockedApp}>
          {t('computer.blockedApps.choose')}
        </SetButton>
      ) : undefined,
    note: (
      <>
        {!blockedAppsSupported && (
          <GroupNote>
            {t(hostName ? 'computer.blockedApps.older' : 'computer.blockedApps.olderGeneric', {
              host: hostName,
            })}
          </GroupNote>
        )}
        {blockedError && <GroupNote>{blockedError}</GroupNote>}
        <GroupNote>{t('computer.blockedApps.builtinNote')}</GroupNote>
      </>
    ),
  })
  const rows: RowDef[] = [
    {
      id: 'enabled',
      setting: 'computer-use.enabled',
      params: hostParams,
      group: main,
      render: () => <ComputerSwitch label={t('computer.enabled.name')} />,
    },
    ...(enabled
      ? ([
          {
            id: 'allow-remote-agent-automation',
            setting: 'computer-use.allow-remote-agent-automation',
            params: hostParams,
            ...(remote
              ? {
                  description: hostName
                    ? t('computer.allowRemoteAgentAutomation.localOnlyNote', { host: hostName })
                    : t('computer.allowRemoteAgentAutomation.localOnlyNoteGeneric'),
                }
              : {}),
            group: main,
            render: () => (
              <RemoteAgentAutomationControl
                label={t('computer.allowRemoteAgentAutomation.name')}
                remote={remote}
              />
            ),
          },
          {
            id: 'pause-on-use',
            setting: 'computer-use.pause-on-use',
            group: main,
            render: () => (
              <ComputerSwitch label={t('computer.pauseOnUse.name')} setting="pauseOnUse" />
            ),
          },
          {
            id: 'stop-shortcut',
            setting: 'computer-use.stop-shortcut',
            group: main,
            render: () => <StopShortcut targetPlatform={targetPlatform} />,
          },
        ] satisfies RowDef[])
      : []),
    ...(showMacPermissions
      ? ([
          {
            id: 'accessibility',
            setting: 'computer-use.accessibility',
            group: permissions,
            render: () =>
              remote ? (
                <PermissionStatus state={status!.accessibility!} />
              ) : (
                <PermissionRow
                  kind="accessibility"
                  state={status!.accessibility!}
                  onChanged={onReload}
                />
              ),
          },
          {
            id: 'screen-recording',
            setting: 'computer-use.screen-recording',
            group: permissions,
            render: () =>
              remote ? (
                <PermissionStatus state={status!.screenRecording!} />
              ) : (
                <PermissionRow
                  kind="screen-recording"
                  state={status!.screenRecording!}
                  onChanged={onReload}
                />
              ),
          },
        ] satisfies RowDef[])
      : []),
    ...(showWindows
      ? [
          {
            id: 'windows',
            setting: 'computer-use.windows',
            group: permissions,
            render: () => <Pill tone="success">{t('computer.permission.none')}</Pill>,
          } satisfies RowDef,
        ]
      : []),
    ...(showLinux
      ? [
          {
            id: 'desktop',
            setting: 'computer-use.desktop',
            description: linuxLine(status!, t),
            group: permissions,
            render: () => null,
          } satisfies RowDef,
        ]
      : []),
    ...(allowedApps.length === 0
      ? [
          {
            id: 'no-allowed-apps',
            setting: 'computer-use.allowed-apps',
            item: {
              name: t('computer.allowedApps.none'),
              description: t('computer.allowedApps.description'),
            },
            group: allowed,
            render: () => null,
          } satisfies RowDef,
        ]
      : allowedApps.map((app): RowDef => ({
          id: `app-${computerAppGrantKey(app)}`,
          setting: 'computer-use.allowed-apps',
          item: { name: app.name },
          group: allowed,
          layout: 'custom',
          render: () => <AllowedAppRow app={app} onRemove={() => onRemoveApp(app)} />,
        }))),
    ...(blockedAppsSupported
      ? [
          {
            id: 'add-blocked-app',
            setting: 'computer-use.blocked-apps',
            unsearched: true,
            group: blocked,
            layout: 'custom' as const,
            render: () => (
              <BlockedAppAdder targetPlatform={targetPlatform} onAdd={onAddBlockedApp} />
            ),
          } satisfies RowDef,
        ]
      : []),
    ...(blockedApps.length === 0
      ? [
          {
            id: 'no-blocked-apps',
            setting: 'computer-use.blocked-apps',
            item: {
              name: t('computer.blockedApps.none'),
              description: t('computer.blockedApps.emptyHint'),
            },
            group: blocked,
            render: () => null,
          } satisfies RowDef,
        ]
      : blockedApps.map((app): RowDef => ({
          id: `blocked-app-${app.id}`,
          setting: 'computer-use.blocked-apps',
          item: { name: app.name },
          group: blocked,
          layout: 'custom',
          render: () => (
            <AllowedAppRow
              app={app}
              onRemove={blockedAppsSupported ? () => onRemoveBlockedApp(app.id) : undefined}
            />
          ),
        }))),
  ]
  return {
    ...base,
    rows,
  }
}

/** 「设置 › Computer use」：本机与支持的远程桌面主机均支持远程开关与编辑，系统权限状态照常展示 */
export function useComputerUseSection(): SectionDef {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const remote = isWeb || scope.hostId !== null
  const onHost = useHostContext()
  const hostName = onHost.host ?? ''
  const hostParams = hostName ? onHost : {}
  const info = scope.useInfoStore((s) => s.info)
  const support: ComputerSupport = !remote
    ? 'supported'
    : info === null
      ? 'loading'
      : info.computerUse === true
        ? 'supported'
        : info.computerUse === false
          ? 'unsupported'
          : 'older'
  const blockedAppsSupported = !remote || hostIsSince(info?.version, COMPUTER_BLOCKED_APPS_SINCE)
  const { status, failed, reload } = useComputerStatus(support === 'supported')
  const enabled = scope.useSettingsStore((s) => s.settings.computerUse.enabled)
  const allowedApps = scope.useSettingsStore((s) => s.settings.computerUse.allowedApps)
  const blockedApps = scope.useSettingsStore((s) => s.settings.computerUse.blockedApps)
  const targetPlatform = useHostPlatform()
  const [removeError, setRemoveError] = useState<string | null>(null)
  const [blockedError, setBlockedError] = useState<string | null>(null)
  const [pickingBlockedApp, setPickingBlockedApp] = useState(false)
  const remove = (target: ComputerApp) => {
    setRemoveError(null)
    const current = scope.useSettingsStore.getState().settings.computerUse.allowedApps
    scope.useSettingsStore
      .getState()
      .update({
        computerUse: { allowedApps: current.filter((app) => !sameComputerAppGrant(app, target)) },
      })
      .catch((e: unknown) => setRemoveError(errorMessage(e)))
  }
  const addBlocked = async (app: ComputerApp) => {
    setBlockedError(null)
    const id = normalizeComputerAppId(app.id)
    if (!id) return
    const current = scope.useSettingsStore.getState().settings.computerUse.blockedApps
    if (current.some((known) => sameComputerAppId(known.id, id))) {
      throw new Error(t('computer.blockedApps.alreadyBlocked'))
    }
    const nextApp: ComputerApp = { id, name: app.name.trim() || id }
    await scope.useSettingsStore
      .getState()
      .update({ computerUse: { blockedApps: [...current, nextApp] } })
  }
  const pickBlocked = () => {
    if (remote || pickingBlockedApp) return
    setBlockedError(null)
    setPickingBlockedApp(true)
    void window.kettu.computer
      .pickApp()
      .then((picked) => {
        if (!picked) return
        return addBlocked(picked)
      })
      .catch((e: unknown) => setBlockedError(errorMessage(e)))
      .finally(() => setPickingBlockedApp(false))
  }
  const removeBlocked = (id: string) => {
    setBlockedError(null)
    const current = scope.useSettingsStore.getState().settings.computerUse.blockedApps
    scope.useSettingsStore
      .getState()
      .update({
        computerUse: {
          blockedApps: current.filter((app) => !sameComputerAppId(app.id, id)),
        },
      })
      .catch((e: unknown) => setBlockedError(errorMessage(e)))
  }

  return buildComputerUseSection({
    t,
    enabled,
    remote,
    support,
    hostName,
    hostParams,
    targetPlatform,
    allowedApps,
    blockedApps,
    blockedAppsSupported,
    status,
    statusFailed: failed,
    removeError,
    blockedError,
    pickingBlockedApp,
    onReload: reload,
    onRemoveApp: remove,
    onAddBlockedApp: addBlocked,
    onPickBlockedApp: pickBlocked,
    onRemoveBlockedApp: removeBlocked,
  })
}
