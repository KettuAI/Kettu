import { useState } from 'react'
import { Add01Icon, FolderAddIcon, Layers01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { newSession, openProjectDialog } from '@renderer/app/actions'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { Glyph } from '@renderer/features/shell/glyph'
import { openBotEditor } from '@renderer/stores/view'

/**
 * Open project at the end of a group's title: this computer's asks for a folder in the system's
 * dialog, as the menu does; another host's browses that host's folders. The project opens in a
 * new session either way.
 */
export function AddProjectButton({ hostId = null }: { hostId?: string | null }) {
  const { t } = useTranslation('sidebar')
  // Null until the host's folders are first asked for, so the dialog mounts only then.
  const [browsing, setBrowsing] = useState<boolean | null>(null)
  const label = t('nav.openProject')
  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label={label}
        title={label}
        onClick={() => (hostId === null ? void openProjectDialog() : setBrowsing(true))}
        className="ui-as-chat-row__tool kettu-add-project"
      >
        <Glyph icon={FolderAddIcon} size={15} />
      </button>
      {hostId !== null && browsing !== null && (
        <HostFolders hostId={hostId} open={browsing} onOpenChange={setBrowsing} />
      )}
    </>
  )
}

/**
 * The + at the end of a host's title while every host is shown: a menu that opens a project on
 * the host or makes a new Bot living there.
 */
export function HostAddButton({
  hostId,
  hostName,
  onCreateGroup,
}: {
  hostId: string | null
  hostName: string
  onCreateGroup?: () => void
}) {
  const { t } = useTranslation(['sidebar', 'bots'])
  const [open, setOpen] = useState(false)
  const [browsing, setBrowsing] = useState<boolean | null>(null)
  const label = t('sidebar:hosts.addOn', { host: hostName })
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              tabIndex={-1}
              aria-label={label}
              title={label}
              className="ui-as-chat-row__tool kettu-add-project"
            />
          }
        >
          <Glyph icon={Add01Icon} size={14} />
        </DropdownMenuTrigger>
        {open && (
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onClick={() => (hostId === null ? void openProjectDialog() : setBrowsing(true))}
            >
              <Glyph icon={FolderAddIcon} size={15} />
              {t('sidebar:nav.openProject')}
            </DropdownMenuItem>
            {onCreateGroup && (
              <DropdownMenuItem onClick={onCreateGroup}>
                <Glyph icon={Layers01Icon} size={15} />
                {t('sidebar:projectGroup.menu.newGroup')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => openBotEditor(null, { hostId })}>
              <Glyph icon={Add01Icon} size={15} />
              {t('bots:sidebar.newOn')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        )}
      </DropdownMenu>
      {hostId !== null && browsing !== null && (
        <HostFolders hostId={hostId} open={browsing} onOpenChange={setBrowsing} />
      )}
    </>
  )
}

/** Another host's folders, to open one of them as a project in a new session. */
function HostFolders({
  hostId,
  open,
  onOpenChange,
}: {
  hostId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <HostFolderDialog
      hostId={hostId}
      open={open}
      onOpenChange={onOpenChange}
      onOpened={(path) => {
        onOpenChange(false)
        newSession(path)
      }}
      onNoProject={() => {
        onOpenChange(false)
        newSession(null, true, hostId)
      }}
    />
  )
}
