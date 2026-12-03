// The relay in Settings › Remote access: host-side automatic official regions status summary,
// latency probing, and the direct connections' switch.

import { useState } from 'react'
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  RefreshIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RelayRegionStatus } from '@shared/remote/relay-host'
import { localizedRegionName } from '@shared/remote/relay-regions'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { errorMessage } from '@renderer/lib/host'
import { useHostHas } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { signIn } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { useCloudOffHere } from './use-cloud-off-here'
import { ControlError, Pill, SetButton, SettingSwitch } from './controls'
import { relayLatencyTier } from './relay-latency'
import { RemoteBooleanPill } from './remote-parts'
import { errorGroup, relayInUse } from './relay-text'
import { useApply } from './use-apply'

/** Retry, after the relay could not be reached or another copy of Kettu took its place. */
export function RetryRelay() {
  const { api } = useHostScope()
  const { t } = useTranslation('settings')
  const refresh = useRefresh()
  const [error, setError] = useState<string | null>(null)
  const busy = refresh.phase === 'turning'
  return (
    <>
      <ControlError error={error} />
      <SetButton
        disabled={busy}
        icon={
          busy ? (
            <TurnDots phase="working" className="size-3" />
          ) : (
            <Icon icon={refresh.phase === 'done' ? Tick02Icon : RefreshIcon} size={14} />
          )
        }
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
  const busy = refresh.phase === 'turning'
  return (
    <>
      <ControlError error={error} />
      <SetButton
        size="sm"
        disabled={busy}
        icon={
          busy ? (
            <TurnDots phase="working" className="size-3" />
          ) : (
            <Icon icon={refresh.phase === 'done' ? Tick02Icon : RefreshIcon} size={13} />
          )
        }
        onClick={() => {
          setError(null)
          void refresh
            .run(() => api.remote.measureRelays())
            .catch((e: unknown) => setError(errorMessage(e)))
        }}
      >
        {busy ? t('hosts.relayNodes.probing') : t('remote.relay.measure')}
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
 * Selects the compact summary chips for host-side automatic official regions: main relay plus all
 * actively connected regions (falling back to the first two entries while connecting).
 */
export function summarizeHostRegions(nodes: readonly RelayRegionStatus[]): RelayRegionStatus[] {
  const active = nodes.filter(
    (entry) => entry.id === 'main' || entry.connection.state === 'connected',
  )
  return active.length > 0 ? active : nodes.slice(0, 2)
}

/**
 * Read-only automatic official relay region status summary with compact chips, Probe button, and
 * collapsible full status table. Host-side region selection is always automatic (zero checkboxes
 * or radios) and strictly displays localized region labels without exposing domains or IPs.
 */
export function RelayRegions() {
  const { useRemoteStore } = useHostScope()
  const { t, i18n } = useTranslation('settings')
  const relay = useRemoteStore((s) => s.status?.relay)
  const [expanded, setExpanded] = useState(false)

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

  const chips = summarizeHostRegions(nodes)

  return (
    <>
      <div className="k-relay-summary-chips">
        <div className="k-relay-chips">
          {chips.map((entry) => {
            const tier = relayLatencyTier(entry.rtt)
            const ms = tier !== null && entry.rtt !== null ? Math.round(entry.rtt) || 0 : null
            const dotTone =
              entry.connection.state === 'connected'
                ? 'ok'
                : entry.connection.state === 'conflict' ||
                    entry.connection.state === 'refused' ||
                    entry.connection.state === 'retrying'
                  ? 'warn'
                  : undefined
            return (
              <span key={entry.url} className="k-relay-chip">
                <span aria-hidden className="k-relay-chip__dot" data-tone={dotTone} />
                <span>{regionLabel(entry)}</span>
                {ms !== null && tier !== null && (
                  <span className="k-num k-relay-node__latency" data-latency-tier={tier}>
                    {t('remote.relay.rtt', { ms })}
                  </span>
                )}
              </span>
            )
          })}
        </div>
        <span className="k-relay-chip-actions">
          <MeasureRelays />
          <SetButton
            size="sm"
            aria-expanded={expanded}
            iconRight={<Icon icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} size={13} />}
            onClick={() => setExpanded((open) => !open)}
          >
            {t(expanded ? 'remote.relay.hideStatus' : 'remote.relay.showStatus')}
          </SetButton>
        </span>
      </div>
      {expanded && (
        <ul className="k-inset k-list">
          {nodes.map((entry) => (
            <li key={entry.url} className="k-list__row">
              <span className="k-list__name">{regionLabel(entry)}</span>
              <RegionPill relay={entry} />
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function RegionPill({ relay }: { relay: RelayRegionStatus }) {
  const { t } = useTranslation('settings')
  const { connection } = relay
  const tier = relayLatencyTier(relay.rtt)
  const ms = tier !== null && relay.rtt !== null ? Math.round(relay.rtt) || 0 : null
  const renderLabel = (label: string) =>
    ms !== null && tier !== null ? (
      <span className="k-relay-node__status">
        {label}{' '}
        <span className="k-relay-node__sep" aria-hidden="true">
          ·
        </span>{' '}
        <span className="k-num k-relay-node__latency" data-latency-tier={tier}>
          {t('remote.relay.rtt', { ms })}
        </span>
      </span>
    ) : (
      label
    )

  switch (connection.state) {
    case 'connected':
      return <Pill tone="success">{renderLabel(t('remote.relay.state.connected'))}</Pill>
    case 'standby':
      return <Pill>{renderLabel(t('remote.relay.state.standby'))}</Pill>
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
