// Pure helpers for locating project files on the current or a remote host.

import { hostOfPath } from '@renderer/lib/host-paths'
export {
  hostFilePath,
  isAbsolutePath,
  relativeToRoot,
  resolveFilePath,
  type ResolvedFilePath,
} from '@shared/file-location'

/** Whether `projectPath` is on this computer and reachable by local editors and the file manager. */
export function isLocalProject(projectPath: string, web: boolean): boolean {
  return !web && hostOfPath(projectPath) === null
}
