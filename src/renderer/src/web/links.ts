// Which of the page's links a call of `window.kettu` goes over: the home host's, or the one of the
// other computer that the call names.

import { parseArtifactRef } from '@shared/artifacts'
import type { HostLink, LinkError } from '@shared/remote/link'

/** The link to another computer by its host id, null for one the page does not know. */
export type OtherLink = (hostId: string) => HostLink | null

export function otherLink(others: OtherLink | undefined, hostId: string): HostLink {
  const link = others?.(hostId)
  if (link) return link
  const error: LinkError = {
    name: 'PortRequestError',
    code: 'host_offline',
    message: 'The host is not connected',
  }
  throw error
}

/** Where an artifact is kept, by how the window names it, and its id there. */
export function artifactAt(
  home: HostLink,
  others: OtherLink | undefined,
  ref: string,
): { link: HostLink; id: string } {
  const named = parseArtifactRef(ref)
  if (!named || named.hostId === null) return { link: home, id: ref }
  return { link: otherLink(others, named.hostId), id: named.id }
}
