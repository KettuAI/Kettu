// The relay in Settings › Remote access: host-side cloud region status drawers,
// latency probing, and the direct connections' switches.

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
import { summarizeHostRegions } from './relay-ui-model'
import { RemoteBooleanPill } from './remote-parts'
import { useWebRemoteAdmin } from './remote-web-admin'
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
            .run(() => api.remote.retryRelay())
            .catch((e: unknown) => setError(errorMessage(e)))
        }}
      >
        {t('remote.status.retry')}
      </SetButton>
    </>
  )
}

/** Triggers a fresh latency probe across all enabled relays on the host. */
export function MeasureRelays({ label }: { label?: string }) {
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
        {busy ? t('hosts.relayNodes.probing') : (label ?? t('remote.relay.measure'))}
      </SetButton>
    </>
  )
}

/** Sign in, on this computer's own page, where the hint says signing in reaches it from anywhere. */
export function RelaySignIn() {
  const { hostId } = useHostScope()
  const { t } = useTranslation('settings')
  if (isWeb || hostId !== null) return null
  return (
    <SetButton size="sm" onClick={() => void signIn()}>
      {t('account.signIn')}
    </SetButton>
  )
}

function hasAnyEnabledOwnRelay(remote: {
  ownRelayEnabled: boolean
  ownRelays?: readonly { enabled: boolean }[]
}): boolean {
  if (remote.ownRelays && remote.ownRelays.length > 0) {
    return remote.ownRelays.some((entry) => entry.enabled)
  }
  return remote.ownRelayEnabled
}

function hasAnyEnabledCloudRelay(remote: {
  relay: boolean
  officialRelay?: boolean
  communityRelay?: boolean
}): boolean {
  return Boolean(remote.officialRelay || remote.communityRelay || remote.relay)
}

/**
 * Allows devices on the same account or self-hosted relay to discover this computer and request
 * pairing; enabled whenever at least one cloud relay pool (when cloud is on) or own relay is on.
 */
export function DiscoverableSwitch({ label }: { label: string }) {
  const { hostId, useSettingsStore } = useHostScope()
  const webRemoteAdmin = useWebRemoteAdmin()
  const readOnly = hostId !== null || (isWeb && !webRemoteAdmin)
  const cloudOff = useCloudOffHere()
  const checked = useSettingsStore((s) => s.settings.remote.discoverable)
  const hasRelay = useSettingsStore(
    (s) =>
      (!cloudOff && hasAnyEnabledCloudRelay(s.settings.remote)) ||
      hasAnyEnabledOwnRelay(s.settings.remote),
  )
  const [apply, error] = useApply()
  if (readOnly) return <RemoteBooleanPill value={hasRelay && checked} />
  if (!hasRelay) return <SettingSwitch label={label} checked={false} disabled onChange={() => {}} />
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

/** Expandable region node drawer rendered inside a cloud relay pool row (Official or Community). */
export function RelayNodeDrawer({
  regions,
  showMeasure = true,
}: {
  regions: readonly RelayRegionStatus[]
  showMeasure?: boolean
}) {
  const { t, i18n } = useTranslation('settings')
  if (regions.length === 0) {
    return <span className="text-hint text-tertiary">{t('remote.relay.regionsNone')}</span>
  }
  const regionLabel = (entry: RelayRegionStatus): string =>
    entry.id === 'main'
      ? t('remote.relay.regionMain')
      : (localizedRegionName(entry.name, entry.names, i18n.language) ??
        t('remote.relay.region', { id: entry.id.toUpperCase() }))

  return (
    <div className="k-relay-drawer">
      {showMeasure && (
        <div className="k-relay-drawer__head">
          <span className="k-relay-drawer__label">{t('remote.relay.drawerRegions')}</span>
          <MeasureRelays />
        </div>
      )}
      <ul className="k-inset k-list">
        {regions.map((entry) => (
          <li key={entry.url} className="k-list__row">
            <span className="k-list__name">{regionLabel(entry)}</span>
            <RegionPill relay={entry} />
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * Legacy read-only automatic official relay region status summary with compact chips, Probe button,
 * and collapsible full status table (used for older remote hosts without `multiRelay`).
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

export function RegionPill({ relay }: { relay: RelayRegionStatus }) {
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
  const own = useSettingsStore((s) => hasAnyEnabledOwnRelay(s.settings.remote))
  // Local mode keeps the owner's own relay(s), so only cloud relays are off there.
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
  const own = useSettingsStore((s) => hasAnyEnabledOwnRelay(s.settings.remote))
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
