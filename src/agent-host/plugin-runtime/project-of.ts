// The project a plugin's call is about: named by its folder, or by its key, which is the same on
// each of the user's computers.

import type { Platform } from '@shared/platform'
import { isAbsolutePath } from '../paths'
import type { PluginProjectRefs } from './project-refs'

export interface ProjectLookup {
  find(folder: string): { path: string } | undefined
  list(): readonly { path: string; name: string }[]
}

/** The folder of the user's project that `ref` names; throws when they have none like it. */
export async function projectFolder(
  ref: string,
  projects: ProjectLookup,
  refs: Pick<PluginProjectRefs, 'of'>,
  platform: Platform,
): Promise<string> {
  if (isAbsolutePath(ref, platform)) {
    const found = projects.find(ref)
    if (found) return found.path
    throw new Error(`${ref} is not one of the user's projects on this computer`)
  }
  const folders = projects.list().map((project) => project.path)
  const at = (await refs.of(folders)).findIndex((known) => known.projectKey === ref)
  if (at >= 0) return folders[at]!
  throw new Error(`No project here has the key ${ref.slice(0, 200)}`)
}
