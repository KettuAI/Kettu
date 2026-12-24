import type { RemoteDesktopHostStatus } from '@shared/remote-desktop'

type UnavailableReasonKey =
  | 'entry.offlineHint'
  | 'entry.checking'
  | 'entry.updateLocalHint'
  | 'entry.enableLocalHint'
  | 'entry.permissionLocalHint'
  | 'sidebar:work.unknown'

/** Why Remote Desktop cannot open on a host, or null when it can. */
export function unavailableReasonKey(
  status: RemoteDesktopHostStatus | null,
  unknown: boolean,
  online: boolean,
): UnavailableReasonKey | null {
  if (!online) return 'entry.offlineHint'
  if (unknown) return 'sidebar:work.unknown'
  if (!status) return 'entry.checking'
  if (!status.installed) return 'entry.updateLocalHint'
  if (!status.enabled) return 'entry.enableLocalHint'
  if (!status.permissionsReady) return 'entry.permissionLocalHint'
  return null
}
