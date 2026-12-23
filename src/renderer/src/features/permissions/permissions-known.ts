import { hostPermissionsKnown } from '@shared/permission-effects'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { isWeb } from '@renderer/lib/platform'

/** Whether a host's permissions can be explained; an older remote one may follow other rules. */
export function usePermissionsKnown(hostId: string | null): boolean {
  const version = useProjectHostVersion(hostId)
  return (hostId === null && !isWeb) || hostPermissionsKnown(version)
}
