import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { fileOpened, useGroupFolder } from './project-group-actions'

const HostFolderDialog = lazySoon(() =>
  import('@renderer/features/session/new-session/host-folder-dialog').then((module) => ({
    default: module.HostFolderDialog,
  })),
)

/**
 * The folder browser of `openProjectIntoGroup`. It mounts once for the window, not in the group's
 * row: a group removed or a host that drops while a folder is chosen would take it away unsaid.
 */
export function GroupFolderDialog() {
  const { open, target } = useGroupFolder()
  if (!target) return null
  const close = () => useGroupFolder.setState({ open: false })
  return (
    <PartBoundary>
      <HostFolderDialog
        hostId={target.hostId}
        open={open}
        onOpenChange={(next) => {
          if (!next) close()
        }}
        onOpened={(path) => {
          close()
          return fileOpened(path, target)
        }}
      />
    </PartBoundary>
  )
}
