// Settings > Agents > Commands & Roles (D4): hook returning RowDefs for user-authored commands
// and roles from the host's local folders.

import { useTranslation } from 'react-i18next'
import type { GroupDef, RowDef } from './model'
import { RowLine, RowShell } from './rows'
import { CommandsFolderControl, RolesFolderControl } from './user-commands-roles-view'

export function useUserCommandsRolesRows(): RowDef[] {
  const { t } = useTranslation('settings')
  const group: GroupDef = {
    id: 'commands-and-roles',
    label: t('agents.groups.commandsAndRoles'),
  }
  return [
    {
      id: 'user-commands',
      setting: 'agents.user-commands',
      group,
      layout: 'block',
      render: (text) => (
        <RowShell>
          <RowLine text={text} />
          <CommandsFolderControl />
        </RowShell>
      ),
    },
    {
      id: 'user-roles',
      setting: 'agents.user-roles',
      group,
      layout: 'block',
      render: (text) => (
        <RowShell>
          <RowLine text={text} />
          <RolesFolderControl />
        </RowShell>
      ),
    },
  ]
}
