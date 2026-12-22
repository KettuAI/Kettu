// The link out of its project the user opened, for the dialog that says where it leads.

import { create } from 'zustand'
import type { ProjectLinkTarget } from '@shared/files'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'

export interface FolderLinkAsk {
  /** The project the panel shows, and the folder of it that holds the link. */
  projectPath: string
  root: string
  link: Extract<ProjectLinkTarget, { kind: 'outside' }>
  /** The link leads elsewhere than when the user chose to add its folder. */
  changed: boolean
}

export const useFolderLinkStore = create<{ ask: FolderLinkAsk | null }>()(() => ({ ask: null }))

let latest = 0

/**
 * Says where the link at `path` of the folder `root` leads, for a user who opened it. False when
 * there is nothing to add to what the pane says itself, as with a host too old to tell.
 */
export async function explainFolderLink(
  projectPath: string,
  root: string,
  path: string,
  changed = false,
): Promise<boolean> {
  const turn = ++latest
  let found: ProjectLinkTarget
  try {
    found = await host('files.linkTarget', { projectPath: root, path })
  } catch (error) {
    if (errorCode(error) !== 'unknown_method') console.warn('Could not follow a link', error)
    return false
  }
  // Another link was opened meanwhile, and it is the one to speak of.
  if (turn !== latest) return true
  if (found.kind === 'outside') {
    useFolderLinkStore.setState({ ask: { projectPath, root, link: found, changed } })
    return true
  }
  if (found.kind === 'missing' || found.kind === 'loop') {
    toast(
      i18n.t(found.kind === 'loop' ? 'files:folderLink.loop' : 'files:folderLink.missing', {
        path,
      }),
    )
    return true
  }
  return false
}
