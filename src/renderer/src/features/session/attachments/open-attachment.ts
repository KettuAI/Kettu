import type { Attachment } from '@shared/thread'
import { mapWslPathToWindows } from '@shared/wsl-path'
import { localWslDistroForHost } from '@renderer/features/files/wsl-local'
import { copyPath } from '@renderer/lib/copy-path'
import { fileUrlPath, relativePath } from '@renderer/lib/format'
import { attachmentHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { hostPlatform, isWeb } from '@renderer/lib/platform'
import { openFile } from '@renderer/stores/files'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'

/**
 * Opens a file or folder attachment: a file in the session's project in the Files pane, a local
 * or same-machine WSL 2 file/folder in this computer's file manager, and a remote host's path
 * copied to clipboard so the controlling device never tries to open a remote path locally.
 */
export async function openAttachmentPath(
  attachment: Pick<Attachment, 'type' | 'uri'> & { id?: string },
  projectPath: string | null,
  explicitHostId?: string | null,
): Promise<void> {
  const remoteHostId =
    explicitHostId ??
    (attachment.id ? attachmentHost(attachment.id) : null) ??
    (projectPath ? hostOfPath(projectPath) : null)
  const platform =
    remoteHostId !== null
      ? (otherHosts(useHostsStore.getState()).find((h) => h.id === remoteHostId)?.platform ??
        'linux')
      : hostPlatform()
  const path = attachment.uri ? fileUrlPath(attachment.uri, platform) : null
  if (!path) return
  if (attachment.type === 'file' && projectPath) {
    const inside = relativePath(path, hostPath(projectPath))
    if (inside !== path)
      return openFile(projectPath, inside.replace(/\\/g, '/'), null, { preview: true })
  }
  if (remoteHostId !== null && !isWeb) {
    const wslDistro = localWslDistroForHost(remoteHostId)
    const mapped = wslDistro ? mapWslPathToWindows(path, wslDistro) : null
    if (mapped) {
      await window.kettu.shell.showItem(mapped)
      return
    }
    await copyPath(path)
    return
  }
  await window.kettu.shell.showItem(path)
}
