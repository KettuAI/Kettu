import type { Project } from '@shared/agent-host'
import { errorCode, hostAt } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { askToOpenFolder } from './project-folder'
import { useProjectsStore } from './projects'

/**
 * Opens a folder the user chose as a project. When it is an extra folder of a project whose own
 * folder is gone, the user is asked first, once; null when they cancelled, or moved that project
 * here, which its own dialog follows. `asking` runs before the question, to make room for it.
 */
export async function openProjectFolder(
  path: string,
  asking?: () => void,
): Promise<Project | null> {
  const { add } = useProjectsStore.getState()
  const hostId = hostOfPath(path)
  const { lost } = await hostAt(hostId, 'projects.checkOpen', { path }).catch((error: unknown) => {
    // An older host cannot tell, and opens the folder as it always did.
    if (errorCode(error) === 'unknown_method') return { lost: null }
    throw error
  })
  if (!lost) return add(path)
  asking?.()
  return (await askToOpenFolder(hostId, lost)) ? add(path, true) : null
}
