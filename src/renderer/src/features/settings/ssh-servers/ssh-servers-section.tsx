// The SSH servers section: the master switch, then the page body with the servers on it. The
// audit log is its one subpage. The body is a single row so the section can be mounted inside
// Developer tools or as a Settings entry of its own.

import { ServerStack02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostSshState } from '@renderer/stores/ssh-vault'
import { openSettingsItem } from '@renderer/stores/view'
import type { SectionDef } from '../model'
import { SshMasterSwitch, SshServersBody } from './ssh-servers-workbench'
import './ssh-servers.css'

const SshAuditPage = lazyPart(() =>
  import('./ssh-audit-page').then((m) => ({ default: m.SshAuditPage })),
)

export function useSshServersSection(): SectionDef {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { snapshot } = useHostSshState(scope.hostId)
  const off = snapshot !== null && !snapshot.enabled
  const group = { id: 'ssh-servers', label: t('sections.ssh-servers') }
  return {
    id: 'ssh-servers',
    title: t('sections.ssh-servers'),
    description: t('pages.ssh-servers'),
    icon: ServerStack02Icon,
    itemPage: (item) => (item === 'audit' ? <SshAuditPage /> : null),
    rows: [
      {
        id: 'enabled',
        setting: 'ssh-servers.enabled',
        group,
        ...(off ? { description: t('sshServers.enabled.offDescription') } : {}),
        render: () => <SshMasterSwitch />,
      },
      {
        id: 'servers',
        setting: 'ssh-servers.servers',
        group: {
          id: 'ssh-servers-list',
          label: t('sshServers.list.title'),
          unlabeled: true,
          plain: true,
        },
        layout: 'custom',
        render: () => <SshServersBody />,
      },
      {
        id: 'audit',
        setting: 'ssh-servers.audit',
        group,
        searchOnly: true,
        open: () => openSettingsItem('ssh-servers', 'audit'),
        render: () => null,
      },
    ],
  }
}
