import { useEffect } from 'react'
import { Wifi01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { isHosted, isMac, isWeb, isWindows } from '@renderer/lib/platform'
import { shouldShowSyncRelayPushRow, useConfigSyncStore } from '@renderer/stores/config-sync'
import { OwnRows } from '@renderer/features/slots/own-rows'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadHosts, useHostsStore } from '@renderer/stores/hosts'
import {
  isRemoteDataReadOnly,
  remoteDataScopeKey,
  useRemoteDataServicesStore,
} from '@renderer/stores/remote-data-services'
import { openSettingsItem, useViewStore } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import type { GroupDef, RowDef, SectionDef } from './model'
import { DevicePage } from './remote-device'
import { DirectPortField, FoundAddresses, ListenPlaces, OwnAddresses } from './remote-direct'
import {
  ActiveUserForwardsRow,
  InboxConfirmRow,
  InboxDirRow,
  InboxMinFreeRow,
  InboxRecentRow,
  LanForwardsToggleRow,
  PortDiscoveryRow,
  RemoteDataReadOnlyNote,
  UserForwardsToggleRow,
} from './remote-data-section'
import { DirectSwitch, DirectWebSwitch, DiscoverableSwitch, MeasureRelays } from './remote-relay'
import { DevicesCliGuide } from './remote-cli-guide'
import { ExpandTopology, TopologyCard } from '../topology/topology-card'
import { useWebRemoteAdmin } from './remote-web-admin'
import { RelayCard, RelayNote } from './remote-relay-choice'
import { relayInUse } from './relay-text'
import {
  AddDeviceButton,
  DeviceRow,
  HostNameField,
  NoDevices,
  PlainKeyNote,
  PreventSleepChoice,
  RemoteDevicesReadOnlyNote,
  RemoteReadOnlyNote,
  RemoteSwitchRow,
  ResetRemote,
  StaleNote,
} from './remote-section'
import { deviceLine } from './remote-text'
import { GroupNote } from './rows'
import { useCloudOffHere } from './use-cloud-off-here'

function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}

/** Settings › Remote access: local controls on this computer, read-only host security settings on paired devices. */
export function useRemoteSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { hostId, useSettingsStore, useRemoteStore } = useHostScope()
  const readOnly = isWeb || hostId !== null
  const remoteDataControl = useHostHas('remoteDataControl') === true
  const dataReadOnly = isRemoteDataReadOnly(isWeb, hostId, remoteDataControl)
  const dataScopeKey = remoteDataScopeKey(isWeb, hostId)
  const enabled = useSettingsStore((s) => s.settings.remote.enabled)
  const allowUserForwards = useSettingsStore((s) => s.settings.remote.allowUserForwards)
  const directEnabled = useSettingsStore((s) => s.settings.remote.direct.enabled)
  const officialRelay = useSettingsStore(
    (s) =>
      s.settings.remote.officialRelay ||
      s.settings.remote.communityRelay ||
      s.settings.remote.relay,
  )
  const ownRelayEnabled = useSettingsStore((s) =>
    s.settings.remote.ownRelays.length > 0
      ? s.settings.remote.ownRelays.some((entry) => entry.enabled)
      : s.settings.remote.ownRelayEnabled,
  )
  const multiRelay = useHostHas('multiRelay') !== false
  const hasRecentInbox = useRemoteDataServicesStore((s) => {
    const scoped = s.byScope[dataScopeKey]?.inbox ?? (dataScopeKey === 'local' ? s.inbox : null)
    return (scoped?.recent.length ?? 0) > 0
  })
  const status = useRemoteStore((s) => s.status)
  const remoteSwitch = useHostHas('remoteSwitch')
  const isDaemon = remoteSwitch === false
  const hostKindKnown = remoteSwitch !== null
  const remotePair = useHostHas('remotePair') === true
  const webRemoteAdmin = useWebRemoteAdmin()
  const canPair = (!isWeb && (hostId === null || remotePair)) || (webRemoteAdmin && remotePair)
  const showPairCliGuide = !canPair && isDaemon
  const discoverableReadOnly = hostId !== null || (isWeb && !webRemoteAdmin)
  const hostName = onHost.host ?? ''
  const resettable = useHostHas('remoteReset')
  // Finding this computer and the relay are the account's, so self-hosted it shows neither.
  const cloudOff = useCloudOffHere()
  const isLocalDesktop = !isWeb && hostId === null
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'remote')
  useEffect(() => {
    if (!active || !isLocalDesktop) return
    void loadHosts()
  }, [active, isLocalDesktop])
  const desktopHasOfficialNodes = useHostsStore(
    (s) => (s.status?.relayNodes?.official.length ?? 0) > 0,
  )
  const webHasOfficialNodes = useWebHostStore(
    (s) => isHosted && (s.relayNodes?.official.length ?? 0) > 0,
  )
  const webHasConfigSync = useWebHostStore((s) => s.info?.configSync !== false)
  const showSync = !isWeb || webHasConfigSync
  const syncState = useConfigSyncStore((s) => s.state)
  const showSyncPush =
    enabled && isLocalDesktop && showSync && shouldShowSyncRelayPushRow(syncState)
  const hasOutgoingRelay = isLocalDesktop || (isWeb && webHasOfficialNodes)
  const showOutgoingNodes =
    (isLocalDesktop && !cloudOff && desktopHasOfficialNodes) || (isWeb && webHasOfficialNodes)
  const discoverableNote =
    enabled && discoverableReadOnly && hostKindKnown ? (
      <GroupNote>
        {t(
          isWeb && isDaemon
            ? hostName
              ? 'remote.cliGuide.discoverableWeb'
              : 'remote.cliGuide.discoverableWebGeneric'
            : hostName
              ? 'remote.cliGuide.discoverableHost'
              : 'remote.cliGuide.discoverableHostGeneric',
          { host: hostName },
        )}
      </GroupNote>
    ) : null
  const state = group('status', t('remote.switch'), {
    unlabeled: true,
    note: (
      <>
        {readOnly && <RemoteReadOnlyNote />}
        {enabled && <PlainKeyNote />}
        {discoverableNote}
      </>
    ),
  })
  const topologyGroup = group('topology', t('remote.topology.group'), {
    description: t('remote.topology.description', onHost),
    actions: <ExpandTopology />,
    note: <GroupNote>{t('remote.topology.hint')}</GroupNote>,
    card: () => <TopologyCard />,
  })
  const topologyRow: RowDef = {
    id: 'topology',
    setting: 'remote.topology',
    group: topologyGroup,
    layout: 'custom',
    render: () => null,
  }
  const switchRow: RowDef = {
    id: 'remote',
    setting: 'remote.remote',
    params: onHost,
    group: state,
    layout: 'custom',
    render: () => <RemoteSwitchRow />,
  }
  const remoteDesktopRow: RowDef | null =
    !readOnly && !isDaemon && (isMac || isWindows)
      ? {
          id: 'remote-desktop',
          setting: 'remote.remote-desktop',
          group: state,
          layout: 'custom',
          render: () => <OwnRows section="remote" />,
        }
      : null
  const base = {
    id: 'remote' as const,
    title: t('sections.remote'),
    description: t('pages.remote', onHost),
    icon: Wifi01Icon,
    itemPage: (id: string) => <DevicePage id={id} />,
  }
  const devices = status?.devices ?? []
  const online = status?.online ?? []
  const list = group('devices', t('remote.devices.group'), {
    count: devices.length > 0 ? devices.length : undefined,
    actions: canPair && <AddDeviceButton disabled={!enabled} />,
    note: readOnly ? (
      <>
        <StaleNote />
        <RemoteDevicesReadOnlyNote />
      </>
    ) : (
      <StaleNote />
    ),
  })
  const deviceRows: RowDef[] = [
    ...devices.map((device): RowDef => ({
      id: device.id,
      setting: 'remote.devices',
      item: { name: device.name, description: deviceLine(t, device) },
      group: list,
      layout: 'custom',
      render: () => <DeviceRow device={device} online={online.includes(device.id)} />,
      open: () => openSettingsItem('remote', device.id),
    })),
    ...(canPair || devices.length === 0 || showPairCliGuide
      ? [
          {
            id: 'add-device',
            setting: 'remote.add-device',
            group: list,
            layout: devices.length === 0 || showPairCliGuide ? ('custom' as const) : undefined,
            searchOnly: devices.length > 0 && !showPairCliGuide,
            render: () =>
              devices.length === 0 ? <NoDevices /> : showPairCliGuide ? <DevicesCliGuide /> : null,
          } satisfies RowDef,
        ]
      : []),
  ]
  // The card draws its rows itself, since the choice decides which rows follow it.
  const relayGroup = group(
    'relay',
    t(enabled && multiRelay ? 'remote.relay.comboGroup' : 'remote.relay.group'),
    {
      description: enabled && multiRelay ? t('remote.relay.comboDescription', onHost) : undefined,
      actions:
        enabled && multiRelay && relayInUse(status) ? (
          <MeasureRelays label={t('remote.relay.measureAll')} />
        ) : undefined,
      note: <RelayNote enabled={enabled} />,
      card: () => <RelayCard enabled={enabled} showSync={showSync} />,
    },
  )
  const outgoingRelayRows: RowDef[] = [
    ...(showOutgoingNodes
      ? [
          {
            id: 'relay-nodes',
            setting: 'hosts.relay-nodes',
            group: relayGroup,
            here: true,
            render: () => null,
          } satisfies RowDef,
        ]
      : []),
    ...(isLocalDesktop
      ? [
          {
            id: 'relay-overrides',
            setting: 'remote.relay',
            item: {
              name: t('remote.relay.overrides.name'),
              description: t('remote.relay.overrides.dialogDescription'),
            },
            group: relayGroup,
            here: true,
            render: () => null,
          } satisfies RowDef,
        ]
      : []),
  ]
  // When Remote access is off, hide inbound rows and devices; keep the outgoing relay section.
  if (!enabled) {
    const topRows = remoteDesktopRow
      ? [topologyRow, switchRow, remoteDesktopRow]
      : [topologyRow, switchRow]
    return {
      ...base,
      rows: hasOutgoingRelay ? [...topRows, ...outgoingRelayRows] : topRows,
    }
  }
  const direct = group('direct', t('remote.direct.group'))
  const directFree = relayInUse(status) && (!cloudOff || ownRelayEnabled)
  const directActive = !directFree || directEnabled
  const tunnelsGroup = group('tunnels', t('remote.tunnels.group'), {
    description: t('remote.tunnels.description'),
    note: dataReadOnly ? <RemoteDataReadOnlyNote /> : undefined,
  })
  const inboxGroup = group('inbox', t('remote.inbox.group'), {
    description: t('remote.inbox.description'),
    note: dataReadOnly ? <RemoteDataReadOnlyNote /> : undefined,
  })
  const rows: RowDef[] = [
    topologyRow,
    switchRow,
    {
      id: 'host-name',
      setting: 'remote.host-name',
      params: onHost,
      group: state,
      render: () => <HostNameField label={t('remote.hostName.name', onHost)} />,
    },
    ...(!isDaemon
      ? [
          {
            id: 'prevent-sleep',
            setting: 'remote.prevent-sleep',
            params: onHost,
            group: state,
            render: () => <PreventSleepChoice label={t('remote.preventSleep.name')} />,
          } satisfies RowDef,
        ]
      : []),
    {
      id: 'discoverable',
      setting: 'remote.discoverable',
      params: onHost,
      // Discoverable works whenever any cloud relay (with cloud on) or self-hosted relay is active.
      description:
        (!cloudOff && officialRelay) || ownRelayEnabled
          ? !cloudOff && officialRelay
            ? undefined
            : t('remote.discoverable.ownDescription', onHost)
          : t('remote.relay.needAnyRelay'),
      group: state,
      render: () => <DiscoverableSwitch label={t('remote.discoverable.name')} />,
    } satisfies RowDef,
    ...(remoteDesktopRow ? [remoteDesktopRow] : []),
    ...deviceRows,
    {
      id: 'relay',
      setting: 'remote.relay',
      params: onHost,
      group: relayGroup,
      render: () => null,
    },
    {
      id: 'own-relay',
      setting: 'remote.own-relay',
      params: onHost,
      group: relayGroup,
      render: () => null,
    },
    ...(officialRelay && !cloudOff
      ? [
          {
            id: 'relay-regions',
            setting: 'remote.relay-regions',
            params: onHost,
            group: relayGroup,
            // Drawn by the relay's card, under the official relay row.
            searchOnly: true,
            render: () => null,
          } satisfies RowDef,
        ]
      : []),
    ...(showSyncPush
      ? [
          {
            id: 'relay-push',
            setting: 'sync.relay-push',
            group: relayGroup,
            here: true,
            searchOnly: true,
            render: () => null,
          } satisfies RowDef,
        ]
      : []),
    ...outgoingRelayRows,
    {
      id: 'direct',
      setting: 'remote.direct',
      description: t(
        relayInUse(status) && (!cloudOff || ownRelayEnabled)
          ? 'remote.direct.descriptionFree'
          : 'remote.direct.description',
      ),
      group: direct,
      render: () => <DirectSwitch label={t('remote.direct.name')} />,
    },
    ...(directActive
      ? ([
          {
            id: 'direct-web',
            setting: 'remote.direct-web',
            group: direct,
            render: () => <DirectWebSwitch label={t('remote.direct.web.name')} />,
          },
          {
            id: 'direct-port',
            setting: 'remote.direct-port',
            group: direct,
            render: () => <DirectPortField label={t('remote.direct.port.name')} />,
          },
          {
            id: 'direct-listen',
            setting: 'remote.direct-listen',
            params: onHost,
            group: direct,
            layout: 'block',
            render: (text) => <ListenPlaces text={text} />,
          },
          {
            id: 'direct-found',
            setting: 'remote.direct-found',
            params: onHost,
            group: direct,
            layout: 'block',
            render: (text) => <FoundAddresses text={text} />,
          },
          {
            id: 'direct-own',
            setting: 'remote.direct-own',
            group: direct,
            layout: 'block',
            render: (text) => <OwnAddresses text={text} />,
          },
        ] satisfies RowDef[])
      : []),
    {
      id: 'user-forwards',
      setting: 'remote.user-forwards',
      group: tunnelsGroup,
      layout: 'custom',
      render: () => <UserForwardsToggleRow />,
    },
    ...(allowUserForwards
      ? [
          {
            id: 'allow-lan-forwards',
            setting: 'remote.allow-lan-forwards',
            group: tunnelsGroup,
            layout: 'custom' as const,
            render: () => <LanForwardsToggleRow />,
          } satisfies RowDef,
        ]
      : []),
    ...(!dataReadOnly && allowUserForwards
      ? [
          {
            id: 'user-forwards-active',
            setting: 'remote.user-forwards-active',
            group: tunnelsGroup,
            layout: 'custom' as const,
            render: () => <ActiveUserForwardsRow />,
          } satisfies RowDef,
        ]
      : []),
    ...(allowUserForwards
      ? [
          {
            id: 'user-forwards-discovery',
            setting: 'remote.user-forwards-discovery',
            group: tunnelsGroup,
            layout: 'custom' as const,
            render: () => <PortDiscoveryRow />,
          } satisfies RowDef,
        ]
      : []),
    {
      id: 'inbox-dir',
      setting: 'remote.inbox-dir',
      group: inboxGroup,
      layout: 'custom',
      render: () => <InboxDirRow />,
    },
    {
      id: 'inbox-confirm',
      setting: 'remote.inbox-confirm',
      group: inboxGroup,
      layout: 'custom',
      render: () => <InboxConfirmRow />,
    },
    {
      id: 'inbox-min-free',
      setting: 'remote.inbox-min-free',
      group: inboxGroup,
      layout: 'custom',
      render: () => <InboxMinFreeRow />,
    },
    ...(!dataReadOnly && hasRecentInbox
      ? [
          {
            id: 'inbox-recent',
            setting: 'remote.inbox-recent',
            group: inboxGroup,
            layout: 'custom' as const,
            render: () => <InboxRecentRow />,
          } satisfies RowDef,
        ]
      : []),
  ]
  if (!readOnly && resettable !== false) {
    rows.push({
      id: 'reset',
      setting: 'remote.reset',
      params: onHost,
      group: group('danger', t('remote.groups.danger')),
      render: () => <ResetRemote />,
    })
  }
  return { ...base, rows }
}
