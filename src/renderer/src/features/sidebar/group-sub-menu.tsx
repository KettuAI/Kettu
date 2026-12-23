import { Add01Icon, FolderMinusIcon, FolderTransferIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { MenuGlyph } from '@renderer/features/shell/glyph'

/** Submenu for moving a project or a Bot into an existing group, a new one, or out of its group. */
export function GroupSubMenu({
  groups,
  currentGroupId,
  disabled,
  onAssign,
  onCreateGroup,
}: {
  groups: readonly { id: string; name: string }[]
  currentGroupId: string | null
  disabled: boolean
  onAssign: (groupId: string | null) => void
  onCreateGroup: () => void
}) {
  const { t } = useTranslation('sidebar')
  const inValidGroup =
    currentGroupId !== null && groups.some((group) => group.id === currentGroupId)
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <MenuGlyph icon={FolderTransferIcon} />
        {t('project.menu.moveToGroup')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {groups.length > 0 && (
          <>
            <DropdownMenuRadioGroup
              value={inValidGroup ? currentGroupId : ''}
              onValueChange={(next) => {
                if (next && next !== currentGroupId) onAssign(next)
              }}
            >
              {groups.map((group) => (
                <DropdownMenuRadioItem key={group.id} value={group.id}>
                  <span className="truncate">{group.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
          </>
        )}
        {inValidGroup && (
          <DropdownMenuItem onClick={() => onAssign(null)}>
            <MenuGlyph icon={FolderMinusIcon} />
            {t('project.menu.removeFromGroup')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onCreateGroup}>
          <MenuGlyph icon={Add01Icon} />
          {t('project.menu.newGroup')}
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
