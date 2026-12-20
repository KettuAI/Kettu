// Pure host routing and outcome classification for revoking a session SSH access lease.

export interface SshLeaseRevokeResponse {
  revoked: number
}

export type SshLeaseRevokeRequester = (
  hostId: string | null,
  method: 'ssh.revokeLease',
  params: { leaseId: string },
) => Promise<SshLeaseRevokeResponse>

export type RevokeSshAccessLeaseResult =
  | { status: 'revoked'; hostId: string | null; revoked: number }
  | { status: 'not_revoked'; hostId: string | null; revoked: 0 }
  | { status: 'failed'; hostId: string | null; error: unknown }

/**
 * Resolves the target host for a session's SSH lease revocation, preferring the reactive summary
 * host id and falling back to the learned session host when the summary is unavailable.
 */
export function resolveSshLeaseHostId(
  summaryHostId: string | null,
  learnedSessionHostId: string | null,
): string | null {
  return summaryHostId ?? learnedSessionHostId
}

/**
 * Revokes a single SSH access lease on the session's own host (`null` for this computer, or the
 * paired remote host id) and classifies the outcome so `{ revoked: 0 }` never reports false
 * success.
 */
export async function revokeSshAccessLease(options: {
  hostId: string | null
  leaseId: string
  request: SshLeaseRevokeRequester
  refreshLeases?: (hostId: string | null) => Promise<void>
}): Promise<RevokeSshAccessLeaseResult> {
  const leaseId = options.leaseId.trim()
  if (leaseId.length === 0) {
    return { status: 'not_revoked', hostId: options.hostId, revoked: 0 }
  }
  try {
    const response = await options.request(options.hostId, 'ssh.revokeLease', { leaseId })
    const revoked =
      typeof response?.revoked === 'number' && Number.isFinite(response.revoked)
        ? response.revoked
        : 0
    if (revoked > 0) {
      return { status: 'revoked', hostId: options.hostId, revoked }
    }
    if (options.refreshLeases) {
      try {
        await options.refreshLeases(options.hostId)
      } catch {
        // Keep the not_revoked result even if resyncing stale leases fails.
      }
    }
    return { status: 'not_revoked', hostId: options.hostId, revoked: 0 }
  } catch (error) {
    return { status: 'failed', hostId: options.hostId, error }
  }
}
