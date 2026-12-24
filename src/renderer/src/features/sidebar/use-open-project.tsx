import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useState, type ReactNode } from 'react'
import { newSession, openProjectDialog } from '@renderer/app/actions'

const HostFolderDialog = lazySoon(() =>
  import('@renderer/features/session/new-session/host-folder-dialog').then((module) => ({
    default: module.HostFolderDialog,
  })),
)

/**
 * Open project for `hostId`: this computer's asks for a folder in the system's dialog, as the menu
 * does; another host's browses that host's folders. The project opens in a new session either way;
 * `dialog` mounts where the opener lives.
 */
export function useOpenProject(hostId: string | null): { open: () => void; dialog: ReactNode } {
  // Null until the host's folders are first asked for, so the dialog mounts only then.
  const [browsing, setBrowsing] = useState<boolean | null>(null)
  return {
    open: () => (hostId === null ? void openProjectDialog() : setBrowsing(true)),
    dialog:
      hostId !== null && browsing !== null ? (
        <PartBoundary>
          <HostFolderDialog
            hostId={hostId}
            open={browsing}
            onOpenChange={setBrowsing}
            onOpened={(path) => {
              setBrowsing(false)
              newSession(path)
            }}
            onNoProject={() => {
              setBrowsing(false)
              newSession(null, true, hostId)
            }}
          />
        </PartBoundary>
      ) : null,
  }
}
