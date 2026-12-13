// Settings › Developer tools › SSH servers section definition hook.
// Exposes one card containing the master switch and three item rows (Servers, Credentials,
// Audit log), each opening its own dedicated sub-page.

import { ServerStack02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { openSettingsItem } from '@renderer/stores/view'
import type { SectionDef } from '../model'
import { SshAuditPage } from './ssh-audit-page'
import { SshCredentialsPage } from './ssh-credentials-page'
import {
  SshDevtoolsAuditRow,
  SshDevtoolsCredentialsRow,
  SshDevtoolsServersRow,
  SshMasterSwitch,
  SshServersPage,
} from './ssh-servers-workbench'
import './ssh-servers.css'

export function useSshServersSection(): SectionDef {
  const { t } = useTranslation('settings')
  const group = { id: 'ssh-servers', label: t('sections.ssh-servers') }
  return {
    id: 'ssh-servers',
    title: t('sections.ssh-servers'),
    description: t('pages.ssh-servers'),
    icon: ServerStack02Icon,
    itemPage: (item) => {
      if (item === 'servers') return <SshServersPage />
      if (item === 'credentials') return <SshCredentialsPage />
      if (item === 'audit') return <SshAuditPage />
      return null
    },
    rows: [
      {
        id: 'enabled',
        setting: 'ssh-servers.enabled',
        group,
        render: () => <SshMasterSwitch />,
      },
      {
        id: 'servers',
        setting: 'ssh-servers.servers',
        group,
        layout: 'custom',
        open: () => openSettingsItem('ssh-servers', 'servers'),
        render: () => <SshDevtoolsServersRow />,
      },
      {
        id: 'credentials',
        setting: 'ssh-servers.credentials',
        group,
        layout: 'custom',
        open: () => openSettingsItem('ssh-servers', 'credentials'),
        render: () => <SshDevtoolsCredentialsRow />,
      },
      {
        id: 'audit',
        setting: 'ssh-servers.audit',
        group,
        layout: 'custom',
        open: () => openSettingsItem('ssh-servers', 'audit'),
        render: () => <SshDevtoolsAuditRow />,
      },
    ],
  }
}
