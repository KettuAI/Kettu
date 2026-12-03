// The relay in Settings › Remote access: its part of the status line, each region of the Kettu
// relay, speed testing, and the direct connections' switch.

import { useState } from 'react'
import { AlertCircleIcon, RefreshIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RelayRegionStatus } from '@shared/remote/relay-host'
import { localizedRegionName } from '@shared/remote/relay-regions'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { errorMessage } from '@renderer/lib/host'
import { useHostHas } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { signIn } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { useCloudOffHere } from './use-cloud-off-here'
import { ControlError, Pill, SetButton, SettingSwitch } from './controls'
import { RemoteBooleanPill } from './remote-parts'
import { errorGroup, relayInUse } from './relay-text'
import { useApply } from './use-apply'

/** Retry, after the relay could not be reached or another copy of Kettu took its place. */
export function RetryRelay() {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const refresh = useRefresh()
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <ControlError error={error} />
      <SetButton
        loading={refresh.phase === 'turning'}
        icon={<Icon icon={refresh.phase === 'done' ? Tick02Icon : RefreshIcon} size={14} />}
        onClick={() => {
          setError(null)
          void refresh
            .run(() => api.remote.retryRelay())
            .catch((e: unknown) => setError(errorMessage(e)))
        }}
      >
        {t('remote.status.retry')}
      </SetButton>
    </>
  )
}

/** Triggers a fresh latency probe across all official relay regions on the host. */
export function MeasureRelays() {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const canMeasure = useHostHas('relayMeasure') !== false
  const refresh = useRefresh()
  const [error, setError] = useState<string | null>(null)
  if (!canMeasure) return null
  return (
    <>
      <ControlError error={error} />
      <SetButton
        size="sm"
        loading={refresh.phase === 'turning'}
        icon={<Icon icon={refresh.phase === 'done' ? Tick02Icon : RefreshIcon} size={14} />}
        onClick={() => {
          setError(null)
          void refresh
            .run(() => api.remote.measureRelays())
            .catch((e: unknown) => setError(errorMessage(e)))
        }}
      >
        {t('remote.relay.measure')}
      </SetButton>
    </>
  )
}

/** Sign in, on this computer's own page, where the hint says signing in reaches it from anywhere. */
export function RelaySignIn() {
  const { hostId } = useHostScope()
  const { t } = useTranslation('settings')
  if (isWeb || hostId !== null) return null
  return <SetButton onClick={() => void signIn()}>{t('account.signIn')}</SetButton>
}

/**
 * Let devices on the account find this computer and ask to be added; only through the official
 * Kettu relay, which names the computer to the account.
 */
export function DiscoverableSwitch({ label }: { label: string }) {
  const { hostId, useSettingsStore } = useHostScope()
  const readOnly = isWeb || hostId !== null
  const checked = useSettingsStore((s) => s.settings.remote.discoverable)
  const officialOff = useSettingsStore((s) => !s.settings.remote.relay)
  const [apply, error] = useApply()
  if (readOnly) return <RemoteBooleanPill value={!officialOff && checked} />
  if (officialOff)
    return <SettingSwitch label={label} checked={false} disabled onChange={() => {}} />
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(v) => apply({ remote: { discoverable: v } })}
      />
    </>
  )
}

/**
 * Official relay regions with live status and measured RTT. Host-side region selection is always
 * automatic so hosts and clients never fight over regions; this list is strictly read-only on
 * local, remote, and web scopes (speed probing remains available via `MeasureRelays`).
 * Strictly renders localized region labels and never exposes underlying domains, IPs, or ports.
 */
export function RelayRegions() {
  const { useRemoteStore } = useHostScope()
  const { t, i18n } = useTranslation('settings')
  const relay = useRemoteStore((s) => s.status?.relay)

  if (relay?.state !== 'on') {
    return <span className="text-hint text-tertiary">{t('remote.relay.regionsNone')}</span>
  }
  const nodes: RelayRegionStatus[] =
    relay.available && relay.available.length > 0
      ? relay.available
      : relay.relays.map((entry) => ({ ...entry, rtt: entry.rtt ?? null }))
  if (nodes.length === 0) {
    return <span className="text-hint text-tertiary">{t('remote.relay.regionsNone')}</span>
  }

  const regionLabel = (entry: RelayRegionStatus): string =>
    entry.id === 'main'
      ? t('remote.relay.regionMain')
      : (localizedRegionName(entry.name, entry.names, i18n.language) ??
        t('remote.relay.region', { id: entry.id.toUpperCase() }))

  return (
    <ul className="k-inset k-list">
      {nodes.map((entry) => (
        <li key={entry.url} className="k-list__row">
          <span className="k-list__name">{regionLabel(entry)}</span>
          <RegionPill relay={entry} />
        </li>
      ))}
    </ul>
  )
}

function RegionPill({ relay }: { relay: RelayRegionStatus }) {
  const { t } = useTranslation('settings')
  const { connection } = relay
  const rtt = relay.rtt !== null ? t('remote.relay.rtt', { ms: Math.round(relay.rtt) }) : null
  const withRtt = (label: string): string => (rtt ? `${label} · ${rtt}` : label)
  switch (connection.state) {
    case 'connected':
      return <Pill tone="success">{withRtt(t('remote.relay.state.connected'))}</Pill>
    case 'standby':
      return <Pill>{withRtt(t('remote.relay.state.standby'))}</Pill>
    case 'connecting':
      return <Pill>{t('remote.relay.state.connecting')}</Pill>
    case 'conflict':
      return (
        <Pill tone="warning">
          <Icon icon={AlertCircleIcon} size={12} />
          {t('remote.relay.state.conflict')}
        </Pill>
      )
    case 'retrying':
    case 'refused':
      return <Pill tone="warning">{t(`remote.relay.state.${errorGroup(connection.error)}`)}</Pill>
  }
}

/**
 * Direct connections: the owner's choice while at least one relay is in use; held on otherwise,
 * since they are then the devices' only way.
 */
export function DirectSwitch({ label }: { label: string }) {
  const { hostId, useSettingsStore, useRemoteStore } = useHostScope()
  const readOnly = isWeb || hostId !== null
  const enabled = useSettingsStore((s) => s.settings.remote.direct.enabled)
  const cloudOff = useCloudOffHere()
  const own = useSettingsStore((s) => s.settings.remote.ownRelayEnabled)
  // Local mode keeps the owner's own relay, so only the Kettu relay is off there.
  const free = useRemoteStore((s) => relayInUse(s.status)) && (!cloudOff || own)
  const [apply, error] = useApply()
  if (readOnly) return <RemoteBooleanPill value={!free || enabled} />
  if (!free) return <SettingSwitch label={label} checked disabled onChange={() => {}} />
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={enabled}
        onChange={(v) => apply({ remote: { direct: { enabled: v } } })}
      />
    </>
  )
}

/**
 * Opt-in toggle for serving the cleartext HTTP web client on the direct port.
 * Disabled when direct connections themselves are off.
 */
export function DirectWebSwitch({ label }: { label: string }) {
  const { hostId, useSettingsStore, useRemoteStore } = useHostScope()
  const readOnly = isWeb || hostId !== null
  const directEnabled = useSettingsStore((s) => s.settings.remote.direct.enabled)
  const webEnabled = useSettingsStore((s) => s.settings.remote.direct.web)
  const cloudOff = useCloudOffHere()
  const own = useSettingsStore((s) => s.settings.remote.ownRelayEnabled)
  const free = useRemoteStore((s) => relayInUse(s.status)) && (!cloudOff || own)
  const directActive = !free || directEnabled
  const [apply, error] = useApply()
  if (readOnly) return <RemoteBooleanPill value={directActive && webEnabled} />
  if (!directActive) {
    return <SettingSwitch label={label} checked={false} disabled onChange={() => {}} />
  }
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={webEnabled}
        onChange={(v) => apply({ remote: { direct: { web: v } } })}
      />
    </>
  )
}
