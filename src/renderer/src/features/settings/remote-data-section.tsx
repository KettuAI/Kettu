// Settings › Remote access: Port Tunnels, Discovered Ports / Built-in Client Tunnels, and File Inbox.
// Paired hosts advertising `remoteDataControl` are directly manageable from Desktop and Web.

import { useEffect, useState } from 'react'
import {
  ArrowReloadHorizontalIcon,
  Cancel01Icon,
  Copy01Icon,
  FileUploadIcon,
  Folder01Icon,
  FolderOpenIcon,
  LinkSquare02Icon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  createCustomForwardInputController,
  createRemoteInboxDirEditorController,
  type CustomForwardInputState,
  type RemoteInboxDirEditorState,
} from '@shared/remote-settings-inputs'
import { Icon } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { HostFileBrowserDialog } from '@renderer/features/files/host-file-browser'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { fileManagerName, isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import { describeAgeBucket } from '@renderer/stores/config-sync'
import {
  chooseLocalInboxDir,
  closeScopedClientTunnel,
  disconnectAllScopedForwards,
  formatInboxDirDisplay,
  formatStorageBytes,
  groupActiveUserForwards,
  INBOX_MIN_FREE_PRESETS,
  isRemoteDataReadOnly,
  openLocalInboxDir,
  openScopedClientTunnel,
  refreshScopedRemoteData,
  remoteDataScopeKey,
  resolveRemoteDataSnapshot,
  subscribeScopedRemoteData,
  useRemoteDataServicesStore,
} from '@renderer/stores/remote-data-services'
import { uploadHostFiles } from '@renderer/stores/transfers'
import { ControlError, Pill, SetButton, SetInput, SettingSelect, SettingSwitch } from './controls'
import { useApply } from './use-apply'

const EMPTY_PORTS: never[] = []
const EMPTY_TUNNELS: never[] = []
const INITIAL_CUSTOM_FORWARD_STATE: CustomForwardInputState = { value: '', submitting: false }
const INITIAL_INBOX_DIR_EDITOR_STATE: RemoteInboxDirEditorState = {
  editing: false,
  draftDir: '',
  saving: false,
}

/** Subscribes to and synthesizes port tunnel, discovered ports, and file inbox state for the active host scope. */
function useScopedRemoteData() {
  const scope = useHostScope()
  const { hostId, useSettingsStore } = scope
  const supportsRemoteControl = useHostHas('remoteDataControl') === true
  const readOnly = isRemoteDataReadOnly(isWeb, hostId, supportsRemoteControl)
  const scopeKey = remoteDataScopeKey(isWeb, hostId)
  const allowUserForwards = useSettingsStore((s) => s.settings.remote.allowUserForwards)
  const allowLanForwards = useSettingsStore((s) => s.settings.remote.allowLanForwards)
  const inboxSetting = useSettingsStore((s) => s.settings.remote.inbox)
  const scoped = useRemoteDataServicesStore((s) => s.byScope[scopeKey])
  const fallbackForwards = useRemoteDataServicesStore((s) => s.userForwards)
  const fallbackInbox = useRemoteDataServicesStore((s) => s.inbox)
  const fallbackBusy = useRemoteDataServicesStore((s) => s.busy)

  const liveForwards = scoped?.userForwards ?? (scopeKey === 'local' ? fallbackForwards : null)
  const liveInbox = scoped?.inbox ?? (scopeKey === 'local' ? fallbackInbox : null)
  const ports = scoped?.ports ?? EMPTY_PORTS
  const clientTunnels = scoped?.clientTunnels ?? EMPTY_TUNNELS
  const clientTunnelsError = scoped?.clientTunnelsError ?? null
  const busy = scoped?.busy ?? (scopeKey === 'local' ? fallbackBusy : false)

  useEffect(() => {
    if (readOnly) return
    const off = subscribeScopedRemoteData(scope, scopeKey)
    void refreshScopedRemoteData(scope, scopeKey)
    return off
  }, [readOnly, scope, scopeKey])

  const snapshot = resolveRemoteDataSnapshot({
    readOnly,
    allowUserForwardsSetting: allowUserForwards,
    inboxSetting,
    localUserForwards: liveForwards,
    localInbox: liveInbox,
  })
  return {
    scope,
    scopeKey,
    readOnly,
    isLocalHost: !isWeb && hostId === null,
    canOpenClientTunnels: !isWeb && hostId !== null,
    allowLanForwards,
    snapshot,
    ports,
    clientTunnels,
    clientTunnelsError,
    busy,
  }
}

/** Port tunnel master switch row. */
export function UserForwardsToggleRow() {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { readOnly, snapshot } = useScopedRemoteData()
  const [apply, error] = useApply()
  const enabled = snapshot.userForwards.enabled
  const stateLabel = enabled ? t('remote.tunnels.stateOn') : t('remote.tunnels.stateOff')
  const description = readOnly
    ? t(onHost.host ? 'remote.tunnels.readOnlyHostLine' : 'remote.tunnels.readOnlyGenericLine', {
        host: onHost.host ?? '',
        state: stateLabel,
      })
    : enabled
      ? t('remote.tunnels.toggle.activeDescription')
      : t('remote.tunnels.toggle.description')

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>
          {t('remote.tunnels.toggle.name')}
          {enabled && !readOnly && (
            <>
              {' '}
              <Pill tone="success">{t('remote.tunnels.stateOn')}</Pill>
            </>
          )}
        </b>
        <small>{description}</small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SettingSwitch
          label={t('remote.tunnels.toggle.name')}
          checked={enabled}
          disabled={readOnly}
          onChange={(next) => apply({ remote: { allowUserForwards: next } })}
        />
      </span>
    </div>
  )
}

/** Optional LAN forwarding switch row (allows forwarding non-loopback LAN hosts reachable by this host). */
export function LanForwardsToggleRow() {
  const { t } = useTranslation('settings')
  const { readOnly, allowLanForwards } = useScopedRemoteData()
  const [apply, error] = useApply()

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>{t('remote.tunnels.lan.name')}</b>
        <small>{t('remote.tunnels.lan.description')}</small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SettingSwitch
          label={t('remote.tunnels.lan.name')}
          checked={allowLanForwards}
          disabled={readOnly}
          onChange={(next) => apply({ remote: { allowLanForwards: next } })}
        />
      </span>
    </div>
  )
}

/** Active inbound port tunnels on this host, grouped by source device, with one-click Disconnect all. */
export function ActiveUserForwardsRow() {
  const { t } = useTranslation('settings')
  const { scope, scopeKey, readOnly, snapshot, busy } = useScopedRemoteData()
  const [error, setError] = useState<string | null>(null)
  const groups = groupActiveUserForwards(snapshot.userForwards.activeTunnels)
  const hasActive = groups.length > 0

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('remote.tunnels.active.name')}</b>
        <small>
          {hasActive ? (
            <span className="ks-meta-line">
              {groups.map((item) => (
                <span key={item.deviceId} className="ks-meta-line">
                  <span
                    data-kettu-slot="status-dot"
                    data-status="done"
                    className="ks-dot"
                    data-tone="ok"
                    aria-hidden
                  />
                  <span>
                    {t('remote.tunnels.active.deviceSummary', {
                      device: item.deviceName,
                      via:
                        item.via === 'direct'
                          ? t('remote.tunnels.active.viaDirect')
                          : t('remote.tunnels.active.viaRelay'),
                    })}
                  </span>
                  {item.endpoints.map((endpoint) => (
                    <span key={endpoint} className="ks-mono-chip">
                      {endpoint}
                    </span>
                  ))}
                </span>
              ))}
            </span>
          ) : (
            t('remote.tunnels.active.empty')
          )}
        </small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        {hasActive && !readOnly && (
          <SetButton
            variant="ghost"
            size="sm"
            loading={busy}
            onClick={() => {
              setError(null)
              void disconnectAllScopedForwards(scope, scopeKey).catch((err: unknown) =>
                setError(errorMessage(err)),
              )
            }}
          >
            {t('remote.tunnels.active.disconnectAll')}
          </SetButton>
        )}
      </span>
    </div>
  )
}

/** Live listening port discovery + built-in Desktop local port tunnel controls. */
export function PortDiscoveryRow() {
  const { t } = useTranslation('settings')
  const {
    scope,
    scopeKey,
    readOnly,
    canOpenClientTunnels,
    allowLanForwards,
    ports,
    clientTunnels,
    clientTunnelsError,
    busy,
  } = useScopedRemoteData()
  const [refreshing, setRefreshing] = useState(false)
  const [customForwardState, setCustomForwardState] = useState<CustomForwardInputState>(
    INITIAL_CUSTOM_FORWARD_STATE,
  )
  const [customForward] = useState(() => createCustomForwardInputController(setCustomForwardState))
  const [error, setError] = useState<string | null>(null)
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey)
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey)
    setCustomForwardState(INITIAL_CUSTOM_FORWARD_STATE)
    setError(null)
  }
  useEffect(() => {
    return () => {
      customForward.invalidate()
    }
  }, [customForward, scopeKey])

  const { value: customTarget, submitting: submittingCustom } = customForwardState
  const tunnelRefreshError =
    clientTunnelsError === null
      ? null
      : clientTunnelsError
        ? t('remote.tunnels.client.refreshFailedReason', { error: clientTunnelsError })
        : t('remote.tunnels.client.refreshFailed')

  const handleRefresh = async () => {
    setRefreshing(true)
    setError(null)
    try {
      await refreshScopedRemoteData(scope, scopeKey)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setRefreshing(false)
    }
  }

  const openAndToastTunnel = async (remotePort: number, remoteHost?: string): Promise<boolean> => {
    const tunnel = await openScopedClientTunnel(scope, scopeKey, { remotePort, remoteHost })
    if (!tunnel) return false
    toast(
      t('remote.tunnels.client.openedToast', {
        local: `${tunnel.localHost}:${tunnel.localPort}`,
        remote: `${tunnel.remoteHost}:${tunnel.remotePort}`,
      }),
    )
    return true
  }

  const handleOpenTunnel = async (remotePort: number, remoteHost?: string) => {
    setError(null)
    try {
      await openAndToastTunnel(remotePort, remoteHost)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const handleCustomSubmit = () => {
    void customForward.submit({
      allowLanForwards,
      busy,
      openTunnel: ({ remotePort, remoteHost }) => openAndToastTunnel(remotePort, remoteHost),
      onClearError: () => setError(null),
      onInvalidTarget: () =>
        setError(
          allowLanForwards
            ? t('remote.tunnels.client.invalidTargetLan')
            : t('remote.tunnels.client.invalidTargetLoopback'),
        ),
      onError: (err) => setError(errorMessage(err)),
    })
  }

  const copyAddress = (url: string) => {
    void copyOrTell(url, () => {
      toast(t('remote.tunnels.client.copied', { url }))
    })
  }

  return (
    <div className="ui-sg-row flex-col items-stretch gap-3">
      <div className="flex items-start justify-between gap-3">
        <span className="ui-sg-label">
          <b>{t('remote.tunnels.discovery.name')}</b>
          <small>{t('remote.tunnels.discovery.description')}</small>
        </span>
        <span className="ui-sg-control">
          {!readOnly ? (
            <SetButton
              variant="ghost"
              size="sm"
              loading={refreshing}
              icon={<Icon icon={ArrowReloadHorizontalIcon} size={13} />}
              onClick={() => void handleRefresh()}
            >
              {t('remote.tunnels.discovery.refresh')}
            </SetButton>
          ) : (
            <Pill>{t('remote.tunnels.discovery.autoEnabled')}</Pill>
          )}
        </span>
      </div>

      {!readOnly && (
        <div className="flex flex-col gap-2.5">
          {ports.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {ports.map((entry) => {
                const matched = clientTunnels.find(
                  (item) =>
                    item.remotePort === entry.port &&
                    (item.remoteHost === '127.0.0.1' || item.remoteHost === entry.host),
                )
                return (
                  <span
                    key={`${entry.host}:${entry.port}`}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs"
                  >
                    <span className="font-mono text-foreground">:{entry.port}</span>
                    {entry.process && <span className="text-tertiary">{entry.process}</span>}
                    {canOpenClientTunnels &&
                      (matched ? (
                        <span className="font-mono text-success">→ :{matched.localPort}</span>
                      ) : (
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 text-[calc(11px*var(--ui-scale))] font-medium text-primary hover:bg-muted"
                          disabled={busy}
                          onClick={() => void handleOpenTunnel(entry.port)}
                        >
                          {t('remote.tunnels.client.forward')}
                        </button>
                      ))}
                  </span>
                )
              })}
            </div>
          ) : (
            <p className="text-xs text-tertiary">{t('remote.tunnels.discovery.empty')}</p>
          )}

          {canOpenClientTunnels && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <SetInput
                  value={customTarget}
                  aria-label={t('remote.tunnels.client.customPlaceholder')}
                  placeholder={
                    allowLanForwards
                      ? t('remote.tunnels.client.customPlaceholderLan')
                      : t('remote.tunnels.client.customPlaceholder')
                  }
                  className="max-w-60 font-mono text-xs"
                  onCompositionStart={() => customForward.onCompositionStart()}
                  onCompositionEnd={() => customForward.onCompositionEnd()}
                  onBlur={() => customForward.onBlur()}
                  onChange={(event) => {
                    customForward.change(event.target.value)
                    setError(null)
                  }}
                  onKeyDown={(event) => {
                    if (customForward.keyDown(event, { busy }) === 'submit') {
                      event.preventDefault()
                      handleCustomSubmit()
                    }
                  }}
                />
                <SetButton
                  variant="secondary"
                  size="sm"
                  loading={submittingCustom}
                  disabled={(!submittingCustom && busy) || !customTarget.trim()}
                  onClick={handleCustomSubmit}
                >
                  {t('remote.tunnels.client.open')}
                </SetButton>
              </div>

              {clientTunnels.length > 0 && (
                <div className="flex flex-col gap-1.5 pt-1">
                  {clientTunnels.map((tunnel) => {
                    const localUrl = `http://${tunnel.localHost}:${tunnel.localPort}`
                    return (
                      <div
                        key={tunnel.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-xs"
                      >
                        <span className="ks-meta-line">
                          <span
                            data-kettu-slot="status-dot"
                            data-status="done"
                            className="ks-dot"
                            data-tone="ok"
                            aria-hidden
                          />
                          <span className="ks-mono-chip">
                            {tunnel.localHost}:{tunnel.localPort}
                          </span>
                          <span className="text-tertiary">→</span>
                          <span className="ks-mono-chip">
                            {tunnel.remoteHost}:{tunnel.remotePort}
                          </span>
                        </span>
                        <span className="ks-inline-actions">
                          <button
                            type="button"
                            className="ui-as-icon-btn"
                            title={t('remote.tunnels.client.copyUrl')}
                            aria-label={t('remote.tunnels.client.copyUrl')}
                            onClick={() => copyAddress(localUrl)}
                          >
                            <Icon icon={Copy01Icon} size={14} />
                          </button>
                          <button
                            type="button"
                            className="ui-as-icon-btn"
                            title={t('remote.tunnels.client.openBrowser')}
                            aria-label={t('remote.tunnels.client.openBrowser')}
                            onClick={() => window.open(localUrl, '_blank', 'noreferrer')}
                          >
                            <Icon icon={LinkSquare02Icon} size={14} />
                          </button>
                          <button
                            type="button"
                            className="ui-as-icon-btn"
                            title={t('remote.tunnels.client.close')}
                            aria-label={t('remote.tunnels.client.close')}
                            disabled={busy}
                            onClick={() => {
                              setError(null)
                              void closeScopedClientTunnel(scope, scopeKey, tunnel.id).catch(
                                (err: unknown) => setError(errorMessage(err)),
                              )
                            }}
                          >
                            <Icon icon={Cancel01Icon} size={14} />
                          </button>
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}

          <ControlError error={error} wrap />
          {canOpenClientTunnels && <ControlError error={tunnelRefreshError} wrap />}
        </div>
      )}
    </div>
  )
}

/** File inbox receive directory row: local picker or remote path editor + "Send files" shortcut on Desktop. */
export function InboxDirRow() {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { scope, scopeKey, readOnly, isLocalHost, canOpenClientTunnels, snapshot, busy } =
    useScopedRemoteData()
  const [apply, applyError, clearApplyError] = useApply()
  const [error, setError] = useState<string | null>(null)
  const [editorState, setEditorState] = useState<RemoteInboxDirEditorState>(
    INITIAL_INBOX_DIR_EDITOR_STATE,
  )
  const [inboxDirEditor] = useState(() => createRemoteInboxDirEditorController(setEditorState))
  const [browserOpen, setBrowserOpen] = useState(false)
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey)
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey)
    setEditorState(INITIAL_INBOX_DIR_EDITOR_STATE)
    setError(null)
  }
  useEffect(() => {
    return () => {
      inboxDirEditor.invalidate()
    }
  }, [inboxDirEditor, scopeKey])

  const { editing, draftDir, saving } = editorState
  const { inbox } = snapshot
  const displayDir = formatInboxDirDisplay(inbox.resolvedDir)
  const hostName = onHost.host || t('hosts.self.label')

  const cancelEditing = () => {
    if (inboxDirEditor.cancel()) {
      setError(null)
      clearApplyError()
    }
  }

  const saveRemoteDir = () =>
    inboxDirEditor.save({
      onBeforeSave: () => {
        setError(null)
        clearApplyError()
      },
      applyDir: (dir) => apply({ remote: { inbox: { dir } } }),
      onSaved: () => {
        void refreshScopedRemoteData(scope, scopeKey)
      },
    })

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>{t('remote.inbox.dir.name')}</b>
        {editing ? (
          <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <SetInput
              value={draftDir}
              placeholder={inbox.defaultDir}
              aria-label={t('remote.inbox.dir.name')}
              className="min-w-56 flex-1 font-mono text-xs"
              readOnly={saving}
              onCompositionStart={() => inboxDirEditor.onCompositionStart()}
              onCompositionEnd={() => inboxDirEditor.onCompositionEnd()}
              onBlur={() => inboxDirEditor.onBlur()}
              onChange={(event) => {
                setError(null)
                clearApplyError()
                inboxDirEditor.change(event.target.value)
              }}
              onKeyDown={(event) => {
                const action = inboxDirEditor.keyDown(event)
                if (action === 'save') {
                  event.preventDefault()
                  void saveRemoteDir()
                } else if (action === 'cancel') {
                  event.stopPropagation()
                  cancelEditing()
                }
              }}
            />
            <SetButton
              variant="primary"
              size="sm"
              loading={saving}
              onClick={() => void saveRemoteDir()}
            >
              {t('remote.inbox.dir.save')}
            </SetButton>
            <SetButton variant="ghost" size="sm" disabled={saving} onClick={cancelEditing}>
              {t('remote.inbox.dir.cancel')}
            </SetButton>
          </span>
        ) : (
          <small>
            <span className="ks-mono-chip" title={inbox.resolvedDir}>
              {displayDir}
            </span>
            {inbox.freeBytes !== null && (
              <>
                {' · '}
                {t('remote.inbox.dir.freeSpace', { size: formatStorageBytes(inbox.freeBytes) })}
              </>
            )}
          </small>
        )}
      </span>
      <span className="ui-sg-control">
        <ControlError error={error ?? applyError} />
        {!readOnly && !editing && (
          <span className="ks-inline-actions">
            <SetButton
              variant="secondary"
              size="sm"
              icon={<Icon icon={FolderOpenIcon} size={13} />}
              onClick={() => setBrowserOpen(true)}
            >
              {t('hosts.page.files.browse')}
            </SetButton>
            {canOpenClientTunnels && scope.hostId && (
              <SetButton
                variant="primary"
                size="sm"
                icon={<Icon icon={FileUploadIcon} size={13} />}
                onClick={() => {
                  setError(null)
                  void uploadHostFiles(scope.hostId!).catch((err: unknown) =>
                    setError(errorMessage(err)),
                  )
                }}
              >
                {t('remote.inbox.sendFile')}
              </SetButton>
            )}
            {isLocalHost ? (
              <>
                <SetButton
                  variant="secondary"
                  size="sm"
                  loading={busy}
                  onClick={() => {
                    setError(null)
                    void chooseLocalInboxDir().catch((err: unknown) => setError(errorMessage(err)))
                  }}
                >
                  {t('remote.inbox.dir.change')}
                </SetButton>
                <button
                  type="button"
                  className="ui-as-icon-btn"
                  aria-label={t('remote.inbox.dir.openInManager', { manager: fileManagerName() })}
                  title={t('remote.inbox.dir.openInManager', { manager: fileManagerName() })}
                  onClick={() => {
                    setError(null)
                    void openLocalInboxDir().catch((err: unknown) => setError(errorMessage(err)))
                  }}
                >
                  <Icon icon={Folder01Icon} size={15} />
                </button>
              </>
            ) : (
              <SetButton
                variant="secondary"
                size="sm"
                onClick={() => {
                  setError(null)
                  clearApplyError()
                  inboxDirEditor.startEdit(inbox.isCustomDir ? inbox.resolvedDir : '')
                }}
              >
                {t('remote.inbox.dir.change')}
              </SetButton>
            )}
          </span>
        )}
      </span>
      <HostFileBrowserDialog
        open={browserOpen}
        onOpenChange={setBrowserOpen}
        hostId={scope.hostId}
        hostName={hostName}
      />
    </div>
  )
}

/** File inbox receive confirmation switch row. */
export function InboxConfirmRow() {
  const { t } = useTranslation('settings')
  const { readOnly, snapshot } = useScopedRemoteData()
  const [apply, error] = useApply()

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>{t('remote.inbox.confirm.name')}</b>
        <small>{t('remote.inbox.confirm.description')}</small>
        {snapshot.inbox.canAsk === false && <small>{t('remote.inbox.confirm.noApp')}</small>}
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SettingSwitch
          label={t('remote.inbox.confirm.name')}
          checked={snapshot.inbox.requireConfirm}
          disabled={readOnly}
          onChange={(next) => apply({ remote: { inbox: { requireConfirm: next } } })}
        />
      </span>
    </div>
  )
}

/** File inbox minimum free disk space guard selector row. */
export function InboxMinFreeRow() {
  const { t } = useTranslation('settings')
  const { readOnly, snapshot } = useScopedRemoteData()
  const [apply, error] = useApply()
  const currentBytes = snapshot.inbox.minFreeBytes
  const hasPreset = INBOX_MIN_FREE_PRESETS.some((item) => item.bytes === currentBytes)
  const options = [
    ...INBOX_MIN_FREE_PRESETS.map((item) => ({
      value: String(item.bytes),
      label: item.label,
    })),
    ...(hasPreset
      ? []
      : [{ value: String(currentBytes), label: formatStorageBytes(currentBytes) }]),
  ]

  return (
    <div className={readOnly ? 'ui-sg-row ks-disabled-row' : 'ui-sg-row'}>
      <span className="ui-sg-label">
        <b>{t('remote.inbox.minFree.name')}</b>
        <small>{t('remote.inbox.minFree.description')}</small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SettingSelect
          label={t('remote.inbox.minFree.name')}
          value={String(currentBytes)}
          disabled={readOnly}
          options={options}
          onChange={(raw) => {
            const parsed = Number(raw)
            if (Number.isFinite(parsed) && parsed >= 0) {
              apply({ remote: { inbox: { minFreeBytes: parsed } } })
            }
          }}
        />
      </span>
    </div>
  )
}

/** Most recently received file summary row. */
export function InboxRecentRow() {
  const { t } = useTranslation('settings')
  const { readOnly, isLocalHost, snapshot } = useScopedRemoteData()
  const now = useNow()
  const [error, setError] = useState<string | null>(null)
  const latest = snapshot.inbox.recent[0]
  if (readOnly || !latest) return null

  const bucket = describeAgeBucket(latest.receivedAt, now)
  const timeText =
    bucket.kind === 'justNow'
      ? t('sync.age.justNow')
      : bucket.kind === 'minutes'
        ? t('sync.age.minutesAgo', { count: bucket.count })
        : bucket.kind === 'hours'
          ? t('sync.age.hoursAgo', { count: bucket.count })
          : bucket.kind === 'days'
            ? t('sync.age.daysAgo', { count: bucket.count })
            : ''

  const detailParts = [
    latest.filename,
    formatStorageBytes(latest.sizeBytes),
    t('remote.inbox.recent.fromDevice', { device: latest.deviceName }),
    ...(timeText ? [timeText] : []),
    ...(latest.sha256Verified ? [t('remote.inbox.recent.verified')] : []),
  ]

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('remote.inbox.recent.name')}</b>
        <small>{detailParts.join(' · ')}</small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        {isLocalHost && (
          <SetButton
            variant="ghost"
            size="sm"
            onClick={() => {
              setError(null)
              void openLocalInboxDir().catch((err: unknown) => setError(errorMessage(err)))
            }}
          >
            {t('remote.inbox.recent.openDir')}
          </SetButton>
        )}
      </span>
    </div>
  )
}

/** Soft read-only banner shown only for legacy hosts that do not yet support `remoteDataControl`. */
export function RemoteDataReadOnlyNote() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const supportsRemoteControl = useHostHas('remoteDataControl') === true
  if (!isRemoteDataReadOnly(isWeb, hostId, supportsRemoteControl)) return null
  return (
    <div className="ks-readonly-note" role="note">
      <Icon icon={SquareLock02Icon} size={15} />
      <span>{t('remote.tunnels.readOnlyBanner')}</span>
    </div>
  )
}
