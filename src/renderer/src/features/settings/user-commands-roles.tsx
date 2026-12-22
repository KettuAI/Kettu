// Settings › Agents › Custom commands: compact single-row card for user-authored slash commands.

import { useTranslation } from 'react-i18next'
import type { GroupDef, RowDef } from './model'
import { CommandsFolderRow } from './user-commands-roles-view'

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
      layout: 'custom',
      render: () => <CommandsFolderRow />,
    },
  ]
}
