import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Add01Icon, Edit02Icon, UserSwitchIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { isActionableManualSkipReason } from '@shared/fleet-updates'
import { hostDisplayName, type HostStatus, type HostsStatus } from '@shared/remote/hosts'
import { DEFAULT_SETTINGS, type ThisComputerName } from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { useFleetCombinedView } from '@renderer/stores/fleet-updates'
import { useLiveLoad, useLoadWatch } from '@renderer/stores/host-load'
import { nextLocalHostName, useHostsStore } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettings, openSettingsItem } from '@renderer/stores/view'
import { openFleetUpdatesSettings } from './host-sections'
import { useApply } from './use-apply'
import { AddHostDialog } from './host-add'
import {
  connectionText,
  hostRouteBadge,
  hostRouteDetail,
  platformName,
  renameRemoteHost,
} from './host-text'
import { LoadColumns } from './host-load'
import { OnBattery } from './host-menu-load'
import { relayLatencyTier } from './relay-latency'
import { DeviceTile, HostIcon } from './remote-parts'
import { ControlError, IconAction, Pill, Segmented, SetButton, SettingSwitch } from './controls'
import { GroupNote, ItemLine, ItemRow, PendingItemRow, Thing } from './rows'

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/**
 * Editable computer name shown inline in the Computers list and on a host detail page.
 * Enter or leaving the field saves; Esc restores the current name; clearing falls back to hostname.
 */
export function InlineHostName({
  value,
  placeholder,
  label,
  className = 'k-title-edit',
  compact = false,
  disabled = false,
  after,
  onSave,
}: {
  value: string
  placeholder?: string
  label: string
  className?: string
  compact?: boolean
  disabled?: boolean
  after?: ReactNode
  onSave: (draft: string) => Promise<string | null>
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  const [error, setError] = useState<string | null>(null)
  const pencil = useRef<HTMLButtonElement>(null)
  const cancel = useRef(false)
  const saving = useRef(false)
  const live = useRef(false)
  const returnFocus = useRef(false)

  useEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false
      pencil.current?.focus()
    }
  }, [editing])

  useEffect(
    () => () => {
      live.current = false
    },
    [],
  )

  const stop = (): void => {
    live.current = false
    setError(null)
    setEditing(false)
  }

  const commit = async (): Promise<void> => {
    if (saving.current || !live.current) return
    if (cancel.current) {
      cancel.current = false
      setDraft(value)
      stop()
      return
    }
    saving.current = true
    const failed = await onSave(draft)
    saving.current = false
    if (!live.current) return
    if (failed) {
      setError(failed)
      return
    }
    stop()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isComposing(event) || saving.current) return
    if (event.key === 'Enter') {
      event.stopPropagation()
      returnFocus.current = true
      event.currentTarget.blur()
    } else if (event.key === 'Escape') {
      event.stopPropagation()
      cancel.current = true
      returnFocus.current = true
      event.currentTarget.blur()
    }
  }

  const renameButton = !editing && (
    <IconAction
      ref={pencil}
      label={label}
      icon={Edit02Icon}
      size={compact ? 'sm' : 'md'}
      className={compact ? 'k-host-rename' : undefined}
      disabled={disabled}
      onClick={() => {
        if (disabled) return
        setDraft(value)
        setError(null)
        live.current = true
        setEditing(true)
      }}
    />
  )

  return (
    <>
      <span className={className}>
        {editing ? (
          <input
            aria-label={label}
            aria-invalid={error !== null || undefined}
            value={draft}
            placeholder={placeholder}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            maxLength={256}
            className="k-title-input"
            onClick={(event) => event.stopPropagation()}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => {
              setDraft(event.target.value)
              setError(null)
            }}
            onBlur={() => void commit()}
            onKeyDown={onKeyDown}
          />
        ) : (
          <span className="k-name">{value}</span>
        )}
        {compact ? (
          (after || renameButton) && (
            <span className="k-host-title__tail">
              {after}
              {renameButton}
            </span>
          )
        ) : (
          <>
            {after}
            {renameButton}
          </>
        )}
      </span>
      {error && (
        <span className="k-error k-title-error" data-wrap="">
          {error}
        </span>
      )}
    </>
  )
}

/** Add computer, at the end of the list's heading. */
export function AddHostButton() {
  const { t } = useTranslation('settings')
  const keyFailed = useHostsStore((s) => s.status?.keyFailed === true)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <>
      <SetButton
        ref={trigger}
        variant="primary"
        icon={<Icon icon={Add01Icon} size={14} />}
        disabled={keyFailed}
        onClick={() => setOpen(true)}
      >
        {t('hosts.add.button')}
      </SetButton>
      <AddHostDialog open={open} onOpenChange={setOpen} finalFocus={trigger} />
    </>
  )
}

/** Compact live route pill for an online host, on its page. */
export function HostRoutePill({ host }: { host: HostStatus }) {
  const { t } = useTranslation('settings')
  const relayNodes = useHostsStore((s) => s.status?.relayNodes)
  const badge = hostRouteBadge(t, host, relayNodes)
  if (!badge) return null
  const tier = relayLatencyTier(badge.rtt)
  const ms = tier !== null && badge.rtt !== null ? Math.round(badge.rtt) || 0 : null
  return (
    <Pill tone={badge.tone}>
      <span className="k-relay-node__status">
        {badge.label}
        {ms !== null && tier !== null && (
          <>
            {' '}
            <span className="k-relay-node__sep" aria-hidden="true">
              ·
            </span>{' '}
            <span className="k-num k-relay-node__latency" data-latency-tier={tier}>
              {t('remote.relay.rtt', { ms })}
            </span>
          </>
        )}
      </span>
    </Pill>
  )
}

/**
 * The second line of a host's row: its dot and how it is reached with the address or the round
 * trip, or why it is not.
 */
export function HostLine({
  host,
}: {
  host: Pick<HostStatus, 'connection' | 'lastOnlineAt' | 'relay' | 'relayRoute'>
}) {
  const { t } = useTranslation('settings')
  const relayNodes = useHostsStore((s) => s.status?.relayNodes)
  const now = useNow()
  const { state } = host.connection
  const route = hostRouteBadge(t, host, relayNodes)
  const detail = hostRouteDetail(host)
  const tier = route ? relayLatencyTier(route.rtt) : null
  return (
    <small className="k-host-line" data-state={state}>
      <span className="k-host-line__route">{route?.label ?? connectionText(t, host, now)}</span>
      {route && detail && <span className="k-num">{` \u00b7 ${detail}`}</span>}
      {route && tier !== null && route.rtt !== null && (
        <>
          {' \u00b7 '}
          <span
            className="k-num k-relay-node__latency"
            data-latency-tier={tier === 'low' ? undefined : tier}
          >
            {t('remote.relay.rtt', { ms: Math.round(route.rtt) || 0 })}
          </span>
        </>
      )}
    </small>
  )
}

/** A host's battery after its name, while it runs on one. */
function HostBattery({ hostId }: { hostId: string | null }) {
  const live = useLiveLoad(hostId)
  return live ? <OnBattery load={live.load} /> : null
}

/** Whether a host is online, or how it is not, as a badge on its row and its page. */
export function HostState({
  host,
  className,
}: {
  host: Pick<HostStatus, 'connection' | 'lastOnlineAt'>
  className?: string
}) {
  const { t } = useTranslation('settings')
  const now = useNow()
  const { state } = host.connection
  const text = connectionText(t, host, now)
  // A host that cannot be used until Kettu is updated says so as a warning.
  if (state === 'stopped') {
    return (
      <Pill tone="warning" className={className}>
        {text}
      </Pill>
    )
  }
  if (state === 'online') {
    return (
      <Pill tone="success" className={className}>
        {text}
      </Pill>
    )
  }
  return (
    <span className="k-end">
      {state === 'connecting' && <TurnDots phase="working" className="size-3" />}
      <Pill className={className}>{text}</Pill>
    </span>
  )
}

/** Quiet inline jump link to Settings › Updates when a computer has an available or blocked update. */
function HostUpdateLink({ hostId }: { hostId: string | null }) {
  const { t } = useTranslation('settings')
  const fleet = useFleetCombinedView()
  if (isWeb) return null
  const node = fleet.summary.nodes.find((n) => n.id === hostId)
  if (!node) return null
  const hasAttention =
    node.phase === 'failed' ||
    node.phase === 'awaiting_confirmation' ||
    node.phase === 'awaiting_host' ||
    (node.phase === 'restarting' && node.restartTimedOut) ||
    (isActionableManualSkipReason(node.skipReason) && Boolean(node.targetVersion))
  const hasUpdate =
    hasAttention ||
    node.phase === 'available' ||
    node.phase === 'ready' ||
    node.phase === 'ready_self_hold' ||
    node.phase === 'downloading' ||
    node.phase === 'waiting_idle'
  if (!hasUpdate) return null
  return (
    <button
      type="button"
      data-tone={hasAttention ? 'attention' : undefined}
      className="k-host-update-link"
      onClick={(event) => {
        event.stopPropagation()
        openFleetUpdatesSettings({ hostId })
      }}
    >
      {t('hosts.goToUpdates')}
    </button>
  )
}

/**
 * A computer's quiet version, over a light link to Updates when it is behind or needs action. The
 * column always has the link's width, so the load beside it stands in one place in every row.
 */
export function HostVersion({
  hostId,
  version,
}: {
  hostId: string | null
  version: string | null | undefined
}) {
  const { t } = useTranslation('settings')
  return (
    <span className="k-host-version k-num" data-widest={isWeb ? undefined : t('hosts.goToUpdates')}>
      <span>{version?.trim()}</span>
      <HostUpdateLink hostId={hostId} />
    </span>
  )
}

/**
 * The end of a host's row: CPU and memory while it is online and reports them, read every 2 s
 * while the list shows, and its version.
 */
function HostEnd({ host }: { host: HostStatus }) {
  const online = host.connection.state === 'online'
  useLoadWatch(host.id, online)
  const live = useLiveLoad(host.id)
  return (
    <span className="k-end k-host-end">
      {online && live && <LoadColumns load={live.load} />}
      <HostVersion hostId={host.id} version={host.version} />
    </span>
  )
}

/** Subscribes to this computer's host status only while the Computers list row is mounted. */
export function SelfRowFromStore() {
  const self = useHostsStore((s) => s.status?.self ?? null)
  return self ? <SelfRow self={self} /> : <HostsLoading />
}

/** Subscribes to a single remote host's status only while its row is mounted. */
export function HostRowById({ hostId }: { hostId: string }) {
  const host = useHostsStore((s) => s.status?.hosts?.find((h) => h.id === hostId) ?? null)
  return host ? <HostRow host={host} /> : null
}

/** This computer, first in the list; supports inline renaming synced with `remote.name`. */
export function SelfRow({ self }: { self: HostsStatus['self'] }) {
  const { t } = useTranslation('settings')
  const customName = useSettingsStore((s) => s.settings.remote.name)
  const remoteSystemName = useRemoteStore((s) => s.status?.systemName ?? '')
  const systemName = self.systemName ?? remoteSystemName
  const shown = customName ?? (self.name || t('hosts.self.label'))
  useLoadWatch(null)
  const live = useLiveLoad(null)
  const saveSelfName = async (draft: string): Promise<string | null> => {
    const next = nextLocalHostName(customName, systemName, draft)
    if (!next.changed) return null
    try {
      await window.kettu.settings.update({ remote: { name: next.value } })
      return null
    } catch (err) {
      return errorMessage(err)
    }
  }
  return (
    <div className="ui-sg-row k-host-row">
      <Thing
        mark={<DeviceTile icon={<HostIcon platform={self.platform} />} />}
        name={
          <InlineHostName
            value={shown}
            placeholder={systemName || t('hosts.self.label')}
            label={t('hosts.rename.self')}
            className="k-host-title"
            compact
            after={
              <>
                <Pill>{t('hosts.self.badge')}</Pill>
                <HostBattery hostId={null} />
              </>
            }
            onSave={saveSelfName}
          />
        }
      >
        <ItemLine>{platformName(self.platform)}</ItemLine>
      </Thing>
      <span className="ui-sg-control k-host-end k-load-self">
        {live && <LoadColumns load={live.load} />}
        <HostVersion hostId={null} version={self.version} />
      </span>
    </div>
  )
}

/** A known host in the list, which opens its page and supports inline renaming across all devices. */
export function HostRow({ host }: { host: HostStatus }) {
  const { t } = useTranslation('settings')
  const displayName = hostDisplayName(host)
  const online = host.connection.state === 'online'
  const saveHostName = (draft: string): Promise<string | null> => renameRemoteHost(t, host, draft)
  return (
    <ItemRow
      className={cn('k-host-row', host.connection.state === 'offline' && 'k-host-row--away')}
      item={host.id}
      label={displayName}
      onOpen={() => openSettingsItem('hosts', host.id)}
      tile={<DeviceTile icon={<HostIcon platform={host.platform} />} />}
      name={
        <InlineHostName
          value={displayName}
          placeholder={host.systemName || host.name}
          label={
            online
              ? t('hosts.rename.host', { name: displayName })
              : t('hosts.failed.not_connected', { name: displayName })
          }
          className="k-host-title"
          compact
          disabled={!online}
          after={online && <HostBattery hostId={host.id} />}
          onSave={saveHostName}
        />
      }
      right={<HostEnd host={host} />}
    >
      <HostLine host={host} />
    </ItemRow>
  )
}

/**
 * The known hosts of another Kettu account than the one signed in to, folded into one row: they
 * stay kept, and come back once this computer signs in to that account again.
 */
export function OtherAccountHosts({ count }: { count: number }) {
  const { t } = useTranslation('settings')
  return (
    <div className="ui-sg-row">
      <Thing
        mark={<DeviceTile icon={<Icon icon={UserSwitchIcon} size={16} />} />}
        name={<span className="k-name">{t('hosts.otherAccount.title', { count })}</span>}
      >
        <small data-wrap="">{t('hosts.otherAccount.body', { count })}</small>
      </Thing>
    </div>
  )
}

/** In place of the hosts while the remote host has not reported them. */
export function HostsLoading() {
  return <PendingItemRow nameWidth={148} detailWidth={96} />
}

/** Desktop toggle under Settings › Computers to automatically sync connected SSH host daemons. */
export function AutoUpdateSshDaemonsSwitch({ label }: { label: string }) {
  const checked = useSettingsStore(
    (s) => s.settings.remote.autoUpdateSshDaemons ?? DEFAULT_SETTINGS.remote.autoUpdateSshDaemons,
  )
  const [error, setError] = useState<string | null>(null)
  const toggle = (next: boolean): void => {
    setError(null)
    window.kettu.settings
      .update({ remote: { autoUpdateSshDaemons: next } })
      .catch((err: unknown) => setError(errorMessage(err)))
  }
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch label={label} checked={checked} onChange={toggle} />
    </>
  )
}

/**
 * What Kettu calls this computer without a custom name: "This computer" or its system name. A
 * custom name wins either way, so the choice waits while one is set.
 */
export function ThisComputerNameChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useSettingsStore((s) => s.settings.appearance.thisComputerName)
  const named = useSettingsStore((s) => !!s.settings.remote.name?.trim())
  const systemName = useHostsStore((s) => s.status?.self.systemName?.trim() ?? '')
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented<ThisComputerName>
        label={label}
        size="md"
        value={value}
        disabled={named}
        options={[
          { value: 'thisComputer', label: t('hosts.naming.thisComputer') },
          { value: 'systemName', label: systemName || t('hosts.naming.systemName') },
        ]}
        onChange={(next) => apply({ appearance: { thisComputerName: next } })}
      />
    </>
  )
}

/** Under the list: where devices connect to this computer, and how the device key is kept. */
export function HostsNote() {
  const { t } = useTranslation('settings')
  const plain = useHostsStore((s) => s.status?.plainTextKey === true)
  const failed = useHostsStore((s) => s.status?.keyFailed === true)
  return (
    <>
      {failed && (
        <GroupNote>
          <span className="k-danger">{t('hosts.keyFailed')}</span>
        </GroupNote>
      )}
      <GroupNote>
        <Trans
          t={t}
          i18nKey="hosts.note"
          components={{
            link: (
              <button type="button" onClick={() => openSettings('remote')} className="k-link" />
            ),
          }}
        />
      </GroupNote>
      {plain && <GroupNote>{t('hosts.plainTextKey')}</GroupNote>}
    </>
  )
}
