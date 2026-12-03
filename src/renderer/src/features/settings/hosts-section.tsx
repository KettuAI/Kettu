import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Add01Icon,
  ComputerIcon,
  Edit02Icon,
  LaptopIcon,
  UserSwitchIcon,
} from '@hugeicons/core-free-icons'
import { Trans, useTranslation } from 'react-i18next'
import { hostDisplayName, type HostStatus, type HostsStatus } from '@shared/remote/hosts'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { useLiveLoad, useLoadWatch } from '@renderer/stores/host-load'
import { nextLocalHostName, useHostsStore } from '@renderer/stores/hosts'
import { useRemoteStore } from '@renderer/stores/remote'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettings, openSettingsItem } from '@renderer/stores/view'
import { HostFleetUpdatePill } from '@renderer/features/updates/fleet-update-card'
import { AddHostDialog } from './host-add'
import {
  changeHost,
  connectionText,
  hostRowLine,
  hostVersionText,
  mainRelayOrigin,
  nextHostDisplayName,
  platformName,
} from './host-text'
import { LoadColumns } from './host-load'
import { DeviceTile, HostIcon } from './remote-parts'
import { deviceShape } from './remote-text'
import { ControlError, IconAction, Pill, SetButton, SettingSwitch, Spin } from './controls'
import { GroupNote, ItemLine, ItemRow, Thing } from './rows'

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
  after,
  onSave,
}: {
  value: string
  placeholder?: string
  label: string
  className?: string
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
        {!editing && (
          <IconAction
            ref={pencil}
            label={label}
            icon={Edit02Icon}
            onClick={() => {
              setDraft(value)
              setError(null)
              live.current = true
              setEditing(true)
            }}
          />
        )}
        {after}
      </span>
      {error && (
        <span className="k-error k-title-error" data-wrap="">
          {error}
        </span>
      )}
    </>
  )
}

/** Add host, at the end of the list's heading. */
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
      {state === 'connecting' && <Spin />}
      <Pill className={className}>{text}</Pill>
    </span>
  )
}

/**
 * A host's state at the end of its row: CPU and memory while it is online and reports them,
 * read every 2 s while the list shows, else whether it is online.
 */
function HostEnd({ host }: { host: HostStatus }) {
  const online = host.connection.state === 'online'
  useLoadWatch(host.id, online)
  const live = useLiveLoad(host.id)
  return online && live ? <LoadColumns load={live.load} /> : <HostState host={host} />
}

/** This computer, first in the list; supports inline renaming synced with `remote.name`. */
export function SelfRow({ self }: { self: HostsStatus['self'] }) {
  const { t } = useTranslation('settings')
  const customName = useSettingsStore((s) => s.settings.remote.name)
  const remoteSystemName = useRemoteStore((s) => s.status?.systemName ?? '')
  const systemName = self.systemName ?? remoteSystemName
  const shown = customName ?? (self.name || t('hosts.self.label'))
  const original = systemName && shown !== systemName ? systemName : null
  const laptop = deviceShape({ kind: 'desktop', model: self.model }) === 'laptop'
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
    <div className="ui-sg-row">
      <Thing
        mark={<Icon icon={laptop ? LaptopIcon : ComputerIcon} size={20} />}
        name={
          <InlineHostName
            value={shown}
            placeholder={systemName || t('hosts.self.label')}
            label={t('hosts.rename.self')}
            className="k-host-title"
            after={
              <>
                <Pill>{t('hosts.self.badge')}</Pill>
                <HostFleetUpdatePill hostId={null} />
              </>
            }
            onSave={saveSelfName}
          />
        }
      >
        <ItemLine>
          {[
            t('hosts.self.label'),
            original,
            platformName(self.platform),
            hostVersionText(t, self.version),
          ]
            .filter((part): part is string => !!part)
            .join(' \u00b7 ')}
        </ItemLine>
      </Thing>
      {live && (
        <span className="ui-sg-control k-load-self">
          <LoadColumns load={live.load} />
        </span>
      )}
    </div>
  )
}

/** A known host in the list, which opens its page and supports inline display-name editing. */
export function HostRow({ host }: { host: HostStatus }) {
  const { t } = useTranslation('settings')
  const selfVersion = useHostsStore((s) => s.status?.self.version ?? null)
  const mainRelayUrl = useHostsStore((s) => mainRelayOrigin(s.status?.relayNodes))
  const displayName = hostDisplayName(host)
  const saveDisplayName = async (draft: string): Promise<string | null> => {
    const next = nextHostDisplayName(host.displayName, host.name, draft)
    if (!next.changed) return null
    return changeHost(t, host, () => window.kettu.hosts.setDisplayName(host.id, next.value))
  }
  return (
    <ItemRow
      item={host.id}
      label={displayName}
      onOpen={() => openSettingsItem('hosts', host.id)}
      tile={<DeviceTile icon={<HostIcon platform={host.platform} />} />}
      name={
        <InlineHostName
          value={displayName}
          placeholder={host.name}
          label={t('hosts.rename.host', { name: displayName })}
          className="k-host-title"
          after={<HostFleetUpdatePill hostId={host.id} />}
          onSave={saveDisplayName}
        />
      }
      right={<HostEnd host={host} />}
    >
      <ItemLine>{hostRowLine(t, host, selfVersion, mainRelayUrl)}</ItemLine>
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
  return (
    <div className="ui-sg-row">
      <Spin />
    </div>
  )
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
