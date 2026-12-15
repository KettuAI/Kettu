// Settings › Agents › Custom slash commands: hook returning the RowDef for user-authored commands.

import { useTranslation } from 'react-i18next'
import type { GroupDef, RowDef } from './model'
import { RowLine, RowShell } from './rows'
import { CommandsFolderControl } from './user-commands-roles-view'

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
  ]
}
