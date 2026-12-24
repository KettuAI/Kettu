import { createContext, useContext, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Add01Icon, AlertCircleIcon, RefreshIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { otherAccount, type PairedDevice } from '@shared/remote/device'
import type { RemoteStatus } from '@shared/remote/status'
import { pathKindOf } from '@shared/remote/topology'
import type { RemotePreventSleep } from '@shared/settings'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { isMac, isWeb, isWindows } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import { nextLocalHostName } from '@renderer/stores/hosts'
import { openSettingsItem } from '@renderer/stores/view'
import {
  ControlError,
  DangerButton,
  LoadingDots,
  Pill,
  Segmented,
  SetButton,
  SetInput,
  SettingSwitch,
} from './controls'
import { PairDialog } from './remote-pairing'
import { DevicesCliGuide } from './remote-cli-guide'
import { useWebRemoteAdmin } from './remote-web-admin'
import { DeviceIcon, DeviceTile, RemoteBooleanPill, ThisBrowserBadge } from './remote-parts'
import { RelaySignIn, RetryRelay } from './remote-relay'
import { useRelayLine } from './relay-text'
import { daysToRemoval, daysUnseen, focusDirectPort, kindLabel, lastSeen } from './remote-text'
import { EmptyRow, GroupNote, ItemLine, ItemRow } from './rows'
import { useApply } from './use-apply'
import { useBlurCommitDraft } from './use-blur-commit-draft'
import { pathColor, sessionLine } from '../topology/labels'

export { ThisBrowserBadge }

/** Remote access's switch, the first row: whether it runs and the devices online under it. */
export function RemoteSwitchRow() {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const readOnly = isWeb || hostId !== null
  const webRemoteAdmin = useWebRemoteAdmin()
  const enabled = useSettingsStore((s) => s.settings.remote.enabled)
  const [apply, error] = useApply()
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null)
  // A daemon is reached only through remote access, so it has no switch to turn it off.
  const switchable = useHostHas('remoteSwitch')
  return (
    <div className="ui-sg-row">
      <StatusActionsSlot.Provider value={actionsSlot}>
        <span className="ui-sg-label">
          <b>{t('remote.switch')}</b>
          <RemoteStatusLine on={enabled} />
        </span>
      </StatusActionsSlot.Provider>
      <span className="ui-sg-control">
        <span ref={setActionsSlot} className="k-status__actions" />
        <ControlError error={error} />
        {readOnly ? (
          webRemoteAdmin && enabled ? (
            <Pill tone="success">{t('remote.webAdmin.badge')}</Pill>
          ) : (
            <RemoteBooleanPill value={enabled} />
          )
        ) : (
          switchable !== false && (
            <SettingSwitch
              label={t('remote.switch')}
              checked={enabled}
              onChange={(on) => apply({ remote: { enabled: on } })}
            />
          )
        )}
      </span>
    </div>
  )
}

/** Explains why remote access settings and device management are read-only on paired devices. */
export function RemoteReadOnlyNote() {
  const { hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const hostName = onHost.host ?? ''
  const isDaemon = useHostHas('remoteSwitch') === false
  const remotePair = useHostHas('remotePair') === true
  const webRemoteAdmin = useWebRemoteAdmin()
  const canRemotePair = !isWeb && hostId !== null && remotePair
  if (!isWeb && hostId === null) return null
  const key = webRemoteAdmin
    ? hostName
      ? 'remote.readOnly.noteDaemonWebAdmin'
      : 'remote.readOnly.noteDaemonWebAdminGeneric'
    : isWeb && hostId === null && isDaemon
      ? hostName
        ? 'remote.readOnly.noteDaemonWebLocked'
        : 'remote.readOnly.noteDaemonWebLockedGeneric'
      : canRemotePair
        ? hostName
          ? 'remote.readOnly.noteDaemonPairable'
          : 'remote.readOnly.noteDaemonPairableGeneric'
        : isDaemon
          ? hostName
            ? 'remote.readOnly.noteDaemon'
            : 'remote.readOnly.noteDaemonGeneric'
          : hostName
            ? 'remote.readOnly.note'
            : 'remote.readOnly.noteGeneric'
  return <GroupNote>{t(key, { host: hostName })}</GroupNote>
}

/** Explains where to pair or remove other devices when viewing a remote host. */
export function RemoteDevicesReadOnlyNote() {
  const { hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const hostName = onHost.host ?? ''
  const isDaemon = useHostHas('remoteSwitch') === false
  const remotePair = useHostHas('remotePair') === true
  const webRemoteAdmin = useWebRemoteAdmin()
  const canRemotePair = ((!isWeb && hostId !== null) || webRemoteAdmin) && remotePair
  if (!isWeb && hostId === null) return null
  const key = canRemotePair
    ? hostName
      ? 'remote.readOnly.devicesNoteDaemonPairable'
      : 'remote.readOnly.devicesNoteDaemonPairableGeneric'
    : isWeb && hostId === null && isDaemon
      ? hostName
        ? 'remote.readOnly.removeOtherDaemon'
        : 'remote.readOnly.removeOtherDaemonGeneric'
      : isDaemon
        ? hostName
          ? 'remote.readOnly.devicesNoteDaemon'
          : 'remote.readOnly.devicesNoteDaemonGeneric'
        : hostName
          ? 'remote.readOnly.devicesNote'
          : 'remote.readOnly.devicesNoteGeneric'
  return <GroupNote>{t(key, { host: hostName })}</GroupNote>
}

/** Under the status card's title: whether remote access runs, and the devices online. */
function RemoteStatusLine({ on }: { on: boolean }) {
  const { useRemoteStore, hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const status = useRemoteStore((s) => s.status)
  if (on) return <RemoteStatusRow status={status} />
  // Listening for devices on the same network may bring up the system's firewall prompt here.
  const prompts = !isWeb && hostId === null && (isMac || isWindows)
  return (
    <StatusLine {...(prompts ? { hint: t('remote.status.firewall') } : {})}>
      <span aria-hidden className="k-dot" />
      {t('remote.status.offLine')}
    </StatusLine>
  )
}

/** The status line while remote access is on: whether it runs, and the devices online. */
export function RemoteStatusRow({ status }: { status: RemoteStatus | null }) {
  const { t } = useTranslation('settings')
  const relay = useRelayLine(status)
  if (!status || status.state === 'starting' || status.state === 'off') {
    return (
      <StatusLine>
        <LoadingDots decorative className="size-3" />
        {t('remote.status.starting')}
      </StatusLine>
    )
  }
  if (status.state === 'failed') {
    return (
      <StatusLine hint={t('remote.status.failedHint')} failed>
        <Icon icon={AlertCircleIcon} size={14} />
        {t('remote.status.failed')}
      </StatusLine>
    )
  }
  const { direct } = status
  if (direct.state === 'failed' && direct.reason === 'address_missing') {
    const targets = (direct.unavailable ?? []).map((entry) => entry.target)
    return (
      <StatusLine
        hint={
          targets.length > 0
            ? t('remote.status.cannotListenHint.address_missing', { targets: targets.join(', ') })
            : t('remote.status.cannotListenHint.nothing_picked')
        }
        failed
      >
        <Icon icon={AlertCircleIcon} size={14} />
        {t('remote.status.notListening')}
      </StatusLine>
    )
  }
  if (direct.state === 'failed') {
    return (
      <StatusLine
        hint={t(`remote.status.cannotListenHint.${direct.reason}`)}
        actions={<RetryDirect />}
        failed
      >
        <Icon icon={AlertCircleIcon} size={14} />
        {t('remote.status.cannotListen', { port: direct.port })}
      </StatusLine>
    )
  }
  if (relay.problem) {
    return (
      <StatusLine hint={relay.problem.hint} actions={<RetryRelay />} failed>
        <Icon icon={AlertCircleIcon} size={14} />
        {relay.problem.text}
      </StatusLine>
    )
  }
  if (relay.connecting && direct.state !== 'listening') {
    return (
      <StatusLine>
        <LoadingDots decorative className="size-3" />
        {relay.connecting}
      </StatusLine>
    )
  }
  const online = status.online.length
  const devices =
    status.devices.length === 0
      ? t('remote.status.noDevices')
      : online > 0
        ? t('remote.status.online', { count: online })
        : t('remote.status.noneOnline')
  const parts = [t('remote.status.on')]
  if (relay.part) parts.push(relay.part)
  if (direct.state === 'listening') parts.push(t('remote.status.listening', { port: direct.port }))
  return (
    <StatusLine
      hint={relay.signInHint ?? undefined}
      actions={relay.signInHint ? <RelaySignIn /> : undefined}
    >
      <span aria-hidden className="k-dot" data-tone="ok" />
      {[...parts, devices].join(' · ')}
    </StatusLine>
  )
}

/** Change port and Retry, when the direct connections' port could not be opened. */
function RetryDirect() {
  const { api, hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const readOnly = isWeb || hostId !== null
  const refresh = useRefresh()
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <ControlError error={error} />
      {!readOnly && (
        <SetButton onClick={focusDirectPort}>{t('remote.status.changePort')}</SetButton>
      )}
      <SetButton
        loading={refresh.phase === 'turning'}
        icon={<Icon icon={refresh.phase === 'done' ? Tick02Icon : RefreshIcon} size={14} />}
        onClick={() => {
          setError(null)
          void refresh
            .run(() => api.remote.retryDirect())
            .catch((e: unknown) => setError(errorMessage(e)))
        }}
      >
        {t('remote.status.retry')}
      </SetButton>
    </>
  )
}

/** Where the status line's actions go: the row's right, beside its switch. */
const StatusActionsSlot = createContext<HTMLElement | null>(null)

function StatusLine({
  hint,
  actions,
  failed,
  children,
}: {
  hint?: string
  actions?: ReactNode
  failed?: boolean
  children: ReactNode
}) {
  const slot = useContext(StatusActionsSlot)
  return (
    <>
      <small className="k-status" data-failed={failed || undefined}>
        {children}
      </small>
      {hint && <small>{hint}</small>}
      {actions && slot && createPortal(actions, slot)}
    </>
  )
}

/** The name devices show; emptied, it goes back to the system's. */
export function HostNameField({ label }: { label: string }) {
  const { useSettingsStore, useRemoteStore } = useHostScope()
  const status = useRemoteStore((s) => s.status)
  const name = useSettingsStore((s) => s.settings.remote.name)
  const systemName = status?.systemName ?? ''
  const shown = name ?? systemName
  const [apply, error] = useApply()
  const { inputProps } = useBlurCommitDraft({
    value: shown,
    onCommit: (currentDraft) => {
      const next = nextLocalHostName(name, systemName, currentDraft)
      if (next.changed) apply({ remote: { name: next.value } })
      return 'clear'
    },
  })
  return (
    <>
      <ControlError error={error} />
      <SetInput
        aria-label={label}
        placeholder={systemName}
        maxLength={256}
        spellCheck={false}
        autoComplete="off"
        className="k-input--wide"
        {...inputProps}
      />
    </>
  )
}

/** Idle sleep policy while remote access runs on this desktop computer. */
export function PreventSleepChoice({ label }: { label: string }) {
  const { hostId, useSettingsStore } = useHostScope()
  const { t } = useTranslation('settings')
  const readOnly = isWeb || hostId !== null
  const value = useSettingsStore((s) => s.settings.remote.preventSleep)
  const [apply, error] = useApply()
  if (readOnly) {
    return (
      <Pill tone={value === 'off' ? 'neutral' : 'success'}>
        {t(`remote.preventSleep.${value}`)}
      </Pill>
    )
  }
  return (
    <>
      <ControlError error={error} />
      <Segmented<RemotePreventSleep>
        label={label}
        value={value}
        options={[
          { value: 'off', label: t('remote.preventSleep.off') },
          { value: 'ac', label: t('remote.preventSleep.ac') },
          { value: 'always', label: t('remote.preventSleep.always') },
        ]}
        onChange={(next) => apply({ remote: { preventSleep: next } })}
      />
    </>
  )
}

/** A paired device in the list, which opens its page. */
export function DeviceRow({ device, online }: { device: PairedDevice; online: boolean }) {
  const { t, i18n } = useTranslation('settings')
  const now = useNow()
  const { useRemoteStore } = useHostScope()
  const away = useRemoteStore((s) => otherAccount(device, s.status?.account ?? null))
  const status = useRemoteStore((s) => s.status)
  const session = online ? status?.sessions?.find((entry) => entry.device === device.id) : null
  const removal = online ? null : daysToRemoval(device, now)
  return (
    <ItemRow
      item={device.id}
      label={device.name}
      onOpen={() => openSettingsItem('remote', device.id)}
      tile={<DeviceTile icon={<DeviceIcon device={device} />} />}
      name={
        <>
          <span className="k-name">{device.name}</span>
          <ThisBrowserBadge deviceId={device.id} />
        </>
      }
      right={
        online ? (
          <Pill tone="success">{t('remote.devices.online')}</Pill>
        ) : away ? (
          <Pill tone="warning">{t('remote.devices.otherAccount')}</Pill>
        ) : removal !== null ? (
          <Pill tone="warning">{t('remote.devices.removedIn', { count: removal })}</Pill>
        ) : (
          <Pill>{lastSeen(t, device, now)}</Pill>
        )
      }
    >
      <ItemLine>
        {kindLabel(t, device.kind)}
        {session && (
          <>
            {' · '}
            <span
              className="topo-tag"
              style={{ ['--c' as string]: pathColor(pathKindOf(session.via)) }}
            >
              {sessionLine(t, session, status, i18n.language)}
            </span>
          </>
        )}
      </ItemLine>
    </ItemRow>
  )
}

/** Add device at the Devices heading's end; disabled while remote access is off. */
export function AddDeviceButton({ disabled = false }: { disabled?: boolean }) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  return (
    <>
      <SetButton
        variant="primary"
        icon={<Icon icon={Add01Icon} size={14} />}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {t('remote.devices.add')}
      </SetButton>
      <PairDialog open={open} onOpenChange={setOpen} />
    </>
  )
}

/** The list before any device is added: Add device stays once in the Devices group header. */
export function NoDevices() {
  const { hostId } = useHostScope()
  const { t } = useTranslation('settings')
  const isDaemon = useHostHas('remoteSwitch') === false
  const remotePair = useHostHas('remotePair') === true
  const webRemoteAdmin = useWebRemoteAdmin()
  const canPair = (!isWeb && (hostId === null || remotePair)) || (webRemoteAdmin && remotePair)
  const onHost = useHostContext()
  const hostName = onHost.host ?? ''
  if (!canPair) {
    const hintKey = isDaemon
      ? hostName
        ? 'remote.readOnly.emptyHintDaemon'
        : 'remote.readOnly.emptyHintDaemonGeneric'
      : hostName
        ? 'remote.readOnly.emptyHint'
        : 'remote.readOnly.emptyHintGeneric'
    return (
      <>
        <EmptyRow title={t('remote.devices.emptyTitle')} hint={t(hintKey, { host: hostName })} />
        {isDaemon && <DevicesCliGuide embedded />}
      </>
    )
  }
  return <EmptyRow title={t('remote.devices.emptyTitle')} hint={t('remote.devices.emptyHint')} />
}

/** Under the status, when the key is in a file, and why. */
export function PlainKeyNote() {
  const { useRemoteStore } = useHostScope()
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const plain = useRemoteStore((s) => s.status?.plainTextKey === true)
  const service = useRemoteStore((s) => s.status?.service === true)
  if (!plain) return null
  return (
    <GroupNote>
      {t(service ? 'remote.status.serviceKey' : 'remote.status.plainTextKey', onHost)}
    </GroupNote>
  )
}

/** Under the list, while a device is in its last days before it is removed. */
export function StaleNote() {
  const { useRemoteStore } = useHostScope()
  const { t } = useTranslation('settings')
  const status = useRemoteStore((s) => s.status)
  const now = useNow()
  const stale = (status?.devices ?? [])
    .filter((device) => !status?.online.includes(device.id))
    .map((device) => ({ device, left: daysToRemoval(device, now) }))
    .filter((entry): entry is { device: PairedDevice; left: number } => entry.left !== null)
  if (stale.length === 0) return <GroupNote>{t('remote.devices.removalNote')}</GroupNote>
  if (stale.length > 1) {
    return <GroupNote>{t('remote.devices.staleMany', { count: stale.length })}</GroupNote>
  }
  const { device, left } = stale[0]!
  return (
    <GroupNote>
      {t('remote.devices.staleOne', {
        name: device.name,
        days: daysUnseen(device, now),
        count: left,
      })}
    </GroupNote>
  )
}

/** Reset remote access, after a confirm naming how many devices go. Local host only. */
export function ResetRemote() {
  const { hostId, api, useRemoteStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const onHost = useHostContext()
  const count = useRemoteStore((s) => s.status?.devices.length ?? 0)
  const on = useRemoteStore((s) => s.status?.state === 'on')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (isWeb || hostId !== null) return null
  const reset = async (): Promise<void> => {
    setOpen(false)
    setBusy(true)
    setError(null)
    try {
      await api.remote.reset()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={open ? null : error} />
      <DangerButton busy={busy} disabled={!on} onClick={() => setOpen(true)}>
        {t('remote.reset.button')}
      </DangerButton>
      <AlertDialog protected surface="confirm" open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('remote.reset.title')}</AlertDialogTitle>
            <AlertDialogDescription>
              {count > 0
                ? t('remote.reset.body', { count, ...onHost })
                : t('remote.reset.bodyNone', onHost)}
              {/* This device is one of them, so it has to be added again. */}
              {isWeb && ` ${t('remote.web.resetBody')}`}
              {hostId !== null && ` ${t('remote.other.resetBody', onHost)}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void reset()}>
              {t('remote.reset.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
