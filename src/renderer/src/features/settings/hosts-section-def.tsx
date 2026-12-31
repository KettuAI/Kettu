// Settings, Computers as data, in the app and in the web client.

import { useEffect, useMemo } from 'react'
import { ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { hostDisplayName } from '@shared/remote/hosts'
import { useCloudOff } from '@renderer/lib/cloud'
import { isRelayPage, isWeb, multiHost } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'
import { loadHosts, useHostsStore, useOtherHosts } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import { openSettingsItem, useViewStore } from '@renderer/stores/view'
import { lazyPart } from '@renderer/components/lazy-part'
import { GroupNote } from './rows'
import { hostLine, mainRelayOrigin, platformName, webHostLine } from './host-text'

const HostPage = lazyPart(() => import('./host-page').then((m) => ({ default: m.HostPage })))
import {
  AccountComputerRow,
  AccountHostRow,
  AccountHostsActions,
  AccountHostsState,
} from './host-account'
import { useDiscoveredHosts } from './use-discovered'
import {
  AddHostButton,
  AutoUpdateSshDaemonsSwitch,
  HostRowById,
  HostsLoading,
  HostsNote,
  OtherAccountHosts,
  SelfRowFromStore,
  ThisComputerNameChoice,
} from './hosts-section'
import { AddWorkspaceButton, HostWorkspacesCard } from './host-workspaces'
import type { RowDef, SectionDef } from './model'
import { AddWebHost, BrowserNameField, ForgetHost, WebHostRow } from './web-host-section'
import { group } from './section-group'

/**
 * Settings > Hosts in the web client: the host it opened with, this browser's name on it and
 * forgetting it here. A client that reaches its hosts through a relay lists the others with it,
 * each with a page of its own, and adds another; the page a host serves itself reaches that one.
 */
function useWebHostsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const host = useWebHostStore((s) => s.host)
  const folded = useWebHostStore((s) => s.otherAccount)
  const others = useOtherHosts()
  const name = host?.name ?? ''
  const online = host?.connection.state === 'online'
  const description = t(others.length > 0 ? 'pages.hostsWebSeveral' : 'pages.hostsWeb')
  const list = multiHost
    ? group('host', t('hosts.connectedGroup'), { count: 1 + others.length })
    : group('host', t('sections.hosts'), { unlabeled: true })
  return {
    id: 'hosts',
    title: t('sections.hosts'),
    description,
    icon: ComputerIcon,
    rows: [
      {
        id: 'hosts',
        setting: 'hosts.hosts',
        description,
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'host',
        setting: 'hosts.web-host',
        item: {
          name: name || t('sections.hosts'),
          ...(host ? { description: webHostLine(t, host) } : {}),
        },
        group: list,
        layout: 'custom',
        render: () => (host ? <WebHostRow host={host} /> : <HostsLoading />),
      },
      ...others.map((other): RowDef => ({
        id: other.id,
        setting: 'hosts.hosts',
        item: { name: other.name, description: platformName(other.platform) },
        group: list,
        layout: 'custom',
        render: () => <HostRowById hostId={other.id} />,
        open: () => openSettingsItem('hosts', other.id),
      })),
      ...(folded > 0
        ? [
            {
              id: 'hosts-other-account',
              setting: 'hosts.hosts',
              group: list,
              layout: 'custom',
              render: () => <OtherAccountHosts count={folded} />,
            } satisfies RowDef,
          ]
        : []),
      ...(multiHost
        ? [
            {
              id: 'others',
              setting: 'hosts.others',
              description: t(
                isRelayPage
                  ? 'hosts.web.others.addDescriptionRelay'
                  : 'hosts.web.others.addDescription',
              ),
              group: list,
              layout: 'custom',
              render: () => <AddWebHost />,
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'device-name',
        setting: 'hosts.device-name',
        description: online
          ? t('hosts.web.nameDescription', { name })
          : t('hosts.web.nameOffline', { name }),
        group: group('self', t('hosts.web.self', { name })),
        render: () => <BrowserNameField />,
      },
      {
        id: 'forget',
        setting: 'hosts.forget',
        params: { name },
        ...(others.length > 0
          ? { description: t('hosts.web.forget.descriptionSeveral', { name }) }
          : {}),
        group: group('forget', t('hosts.web.forget.name', { name }), { unlabeled: true }),
        render: () => <ForgetHost />,
      },
    ],
    ...(multiHost ? { itemPage: (id: string) => <HostPage id={id} /> } : {}),
  }
}

/** Settings > Hosts: the hosts this computer connects to, or in a browser those it does. */
export function useHostsSection(): SectionDef {
  const desktop = useDesktopHostsSection()
  const web = useWebHostsSection()
  return isWeb ? web : desktop
}

function useDesktopHostsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'hosts')
  const hostsMetaKey = useHostsStore((s) => {
    const st = s.status
    if (!st) return ''
    const origin = mainRelayOrigin(st.relayNodes)
    const hostsPart =
      st.hosts === null
        ? 'NULL'
        : st.hosts
            .map(
              (h) =>
                `${h.id}\x1f${hostDisplayName(h)}\x1f${hostLine(t, h, origin, st.relayNodes)}\x1f${h.ssh ? '1' : '0'}`,
            )
            .join('\x1e')
    return [
      st.self.name,
      st.self.systemName ?? '',
      st.self.version ?? '',
      String(st.otherAccount ?? 0),
      hostsPart,
    ].join('\0')
  })
  const discovered = useDiscoveredHosts(active)
  const cloudOff = useCloudOff()
  const ownRelayActive = useSettingsStore((s) =>
    s.settings.remote.ownRelays.length > 0
      ? s.settings.remote.ownRelays.some((entry) => entry.enabled)
      : s.settings.remote.ownRelayEnabled && s.settings.remote.ownRelay !== null,
  )
  const workspaceCount = useSettingsStore((s) => s.settings.hostWorkspaces.length)
  // 仅在切到电脑设置页时读取主机列表与发现列表，避免打开设置即触发系统硬件探测。
  useEffect(() => {
    if (!active) return
    void loadHosts()
  }, [active])

  return useMemo(() => {
    const hasStatus = hostsMetaKey !== ''
    const parts = hasStatus ? hostsMetaKey.split('\0') : []
    const selfName = hasStatus ? parts[0]! : undefined
    const selfSystemName = hasStatus && parts[1] ? parts[1] : undefined
    const selfVersion = hasStatus && parts[2] ? parts[2] : undefined
    const folded = hasStatus ? Number(parts[3] ?? '0') : 0
    const hostsRaw = hasStatus ? (parts[4] ?? '') : ''
    const hostsNull = hasStatus && hostsRaw === 'NULL'
    const hostItems =
      hasStatus && !hostsNull && hostsRaw !== ''
        ? hostsRaw.split('\x1e').map((entry) => {
            const [id, name, description, sshFlag] = entry.split('\x1f')
            return {
              id: id ?? '',
              name: name ?? '',
              description: description ?? '',
              hasSsh: sshFlag === '1',
            }
          })
        : []
    const hasSshHosts = hostItems.some((host) => host.hasSsh)
    const list = group('hosts', t('hosts.connectedGroup'), {
      count: hasStatus ? 1 + hostItems.length : undefined,
      actions: <AddHostButton />,
      note: <HostsNote />,
    })
    const rows: RowDef[] = [
      {
        id: 'hosts',
        setting: 'hosts.hosts',
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'add-host',
        setting: 'hosts.add-host',
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'this-computer',
        setting: 'hosts.this-computer',
        item: {
          name: selfName ?? t('hosts.self.label'),
          description: [
            t('hosts.self.label'),
            selfSystemName && selfSystemName !== selfName ? selfSystemName : null,
            selfVersion ? t('hosts.version', { version: selfVersion }) : null,
          ]
            .filter((part): part is string => !!part)
            .join(' \u00b7 '),
        },
        group: list,
        layout: 'custom',
        render: () => <SelfRowFromStore />,
      },
      ...hostItems.map((host): RowDef => ({
        id: host.id,
        setting: 'hosts.hosts',
        item: {
          name: host.name,
          description: host.description,
        },
        group: list,
        layout: 'custom',
        render: () => <HostRowById hostId={host.id} />,
        open: () => openSettingsItem('hosts', host.id),
      })),
    ]
    if (folded > 0) {
      rows.push({
        id: 'hosts-other-account',
        setting: 'hosts.hosts',
        group: list,
        layout: 'custom',
        render: () => <OtherAccountHosts count={folded} />,
      })
    }
    if (hostsNull) {
      rows.push({
        id: 'hosts-loading',
        setting: 'hosts.hosts',
        group: list,
        layout: 'custom',
        render: () => <HostsLoading />,
      })
    }
    rows.push({
      id: 'this-computer-name',
      setting: 'hosts.this-computer-name',
      group: group('naming', t('hosts.naming.group')),
      render: () => <ThisComputerNameChoice label={t('hosts.naming.name')} />,
    })
    const found = discovered?.state === 'ok' ? discovered.hosts : []
    const computers =
      discovered?.state === 'ok'
        ? (discovered.computers ?? []).filter(
            // One in the list above needs no second row; one folded out of it says why.
            (computer) => computer.state !== 'added' || computer.otherAccount,
          )
        : []
    const accountTotal = found.length + computers.length
    const account = group('account-hosts', t('hosts.account.group'), {
      count: accountTotal > 0 ? accountTotal : undefined,
      actions: <AccountHostsActions signedOut={discovered?.state === 'signed_out'} />,
      note: <GroupNote>{t('hosts.account.note')}</GroupNote>,
    })
    if (!cloudOff || ownRelayActive) {
      rows.push(
        {
          id: 'account-hosts',
          setting: 'hosts.account-hosts',
          group: account,
          layout: 'custom',
          searchOnly: accountTotal > 0,
          render: () => <AccountHostsState discovered={discovered} />,
        },
        ...found.map((host): RowDef => ({
          id: `account-${host.relayId}`,
          setting: 'hosts.account-hosts',
          item: { name: host.name, description: platformName(host.platform) },
          group: account,
          layout: 'custom',
          render: () => <AccountHostRow host={host} />,
        })),
        ...computers.map((computer): RowDef => ({
          id: `account-${computer.state}-${computer.name}`,
          setting: 'hosts.account-hosts',
          item: {
            name: computer.name,
            description: t(
              computer.otherAccount
                ? 'hosts.account.computer.addedOtherAccount'
                : computer.state === 'remote_off'
                  ? 'hosts.account.computer.remoteOff'
                  : 'hosts.state.offline',
            ),
          },
          group: account,
          layout: 'custom',
          render: () => <AccountComputerRow computer={computer} />,
        })),
      )
    }
    const workspacesGroup = group('workspaces', t('hosts.workspaces.group'), {
      count: workspaceCount > 0 ? workspaceCount : undefined,
      actions: <AddWorkspaceButton />,
      note: <GroupNote>{t('hosts.workspaces.note')}</GroupNote>,
    })
    rows.push({
      id: 'workspaces',
      setting: 'hosts.workspaces',
      group: workspacesGroup,
      layout: 'custom',
      render: () => <HostWorkspacesCard />,
    })
    // Only render the SSH daemon auto-update switch when at least one SSH host exists.
    if (hasSshHosts) {
      const sshUpdates = group('ssh-updates', t('hosts.sshUpdates.group'))
      rows.push({
        id: 'auto-update-ssh-daemons',
        setting: 'hosts.auto-update-ssh-daemons',
        group: sshUpdates,
        render: () => <AutoUpdateSshDaemonsSwitch label={t('hosts.sshUpdates.autoUpdate.name')} />,
      })
    }
    return {
      id: 'hosts',
      title: t('sections.hosts'),
      description: t('pages.hosts'),
      icon: ComputerIcon,
      rows,
      itemPage: (id: string) => <HostPage id={id} />,
    }
  }, [hostsMetaKey, discovered, cloudOff, ownRelayActive, workspaceCount, t])
}
