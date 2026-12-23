// The one way the file, program and Git calls find what a plugin names, made from the host's parts.

import type { PluginHostParts } from '../host/plugin-domains'
import { PlacePaths, type PlacePathsOptions } from './place-paths'
import { PluginPlaces, type PlacesParts } from './places'
import { ProtectedPaths } from './protected-paths'

export interface PlaceEngine {
  places: PluginPlaces
  paths: PlacePaths
}

export function placeEngine(
  parts: () => Pick<
    PluginHostParts,
    'platform' | 'homeDir' | 'userDataPath' | 'projects' | 'sessions' | 'agents' | 'env'
  > &
    Pick<PlacesParts, 'plugins'>,
  options: PlacePathsOptions = {},
): PlaceEngine {
  const { platform, homeDir, userDataPath } = parts()
  const closed = new ProtectedPaths({
    platform,
    home: homeDir,
    userDataPath,
    env: () => parts().env.agentEnv(),
    agentFolders: () => {
      const { agents } = parts()
      return agents.ids().flatMap((id) => agents.configFolder(id) ?? [])
    },
    projectFolders: () => {
      const { projects } = parts()
      return projects.named().flatMap(({ path }) => [path, ...(projects.find(path)?.folders ?? [])])
    },
  })
  return { places: new PluginPlaces(parts), paths: new PlacePaths(platform, closed, options) }
}
