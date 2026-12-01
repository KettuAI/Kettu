// Settings › SSH Servers section definition hook.

import { ServerStack02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { openSettingsItem } from '@renderer/stores/view'
import type { SectionDef } from '../model'
import { SshAuditPage } from './ssh-audit-page'
import { SshCredentialsPage } from './ssh-credentials-page'
import { SshMasterSwitch, SshServersWorkbench } from './ssh-servers-workbench'

export function useSshServersSection(): SectionDef {
  const { t } = useTranslation('settings')
  return {
    id: 'ssh-servers',
    title: t('sections.ssh-servers'),
    description: t('pages.ssh-servers'),
    icon: ServerStack02Icon,
    itemPage: (item) => {
      if (item === 'credentials') return <SshCredentialsPage />
      if (item === 'audit') return <SshAuditPage />
      return null
    },
    rows: [
      {
        id: 'enabled',
        setting: 'ssh-servers.enabled',
        group: { id: 'ssh-master', label: t('sshServers.groups.general'), unlabeled: true },
        render: () => <SshMasterSwitch />,
      },
      {
        id: 'servers',
        setting: 'ssh-servers.servers',
        group: {
          id: 'ssh-workbench',
          label: t('sshServers.groups.servers'),
          plain: true,
          unlabeled: true,
        },
        layout: 'custom',
        render: () => <SshServersWorkbench />,
      },
      {
        id: 'credentials',
        setting: 'ssh-servers.credentials',
        searchOnly: true,
        open: () => openSettingsItem('ssh-servers', 'credentials'),
        render: () => null,
      },
      {
        id: 'audit',
        setting: 'ssh-servers.audit',
        searchOnly: true,
        open: () => openSettingsItem('ssh-servers', 'audit'),
        render: () => null,
      },
    ],
  }
}
