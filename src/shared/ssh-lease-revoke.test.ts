import { describe, expect, it, vi } from 'vitest'
import {
  resolveSshLeaseHostId,
  revokeSshAccessLease,
  type SshLeaseRevokeRequester,
} from './ssh-lease-revoke'

const REMOTE_HOST = 'a'.repeat(32)
const OTHER_HOST = 'b'.repeat(32)

describe('resolveSshLeaseHostId', () => {
  it('prefers the summary host id when present', () => {
    expect(resolveSshLeaseHostId(REMOTE_HOST, null)).toBe(REMOTE_HOST)
    expect(resolveSshLeaseHostId(REMOTE_HOST, OTHER_HOST)).toBe(REMOTE_HOST)
  })

  it('falls back to the learned session host when summary host is null', () => {
    expect(resolveSshLeaseHostId(null, REMOTE_HOST)).toBe(REMOTE_HOST)
  })

  it('returns null for local sessions when both are null', () => {
    expect(resolveSshLeaseHostId(null, null)).toBeNull()
  })
})

describe('revokeSshAccessLease', () => {
  it('routes revocation to the paired remote hostId rather than local host', async () => {
    const request = vi.fn<SshLeaseRevokeRequester>().mockResolvedValue({ revoked: 1 })
    const refreshLeases = vi.fn<(hostId: string | null) => Promise<void>>().mockResolvedValue()

    const result = await revokeSshAccessLease({
      hostId: REMOTE_HOST,
      leaseId: 'lease-remote-1',
      request,
      refreshLeases,
    })

    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(REMOTE_HOST, 'ssh.revokeLease', {
      leaseId: 'lease-remote-1',
    })
    expect(refreshLeases).not.toHaveBeenCalled()
    expect(result).toEqual({ status: 'revoked', hostId: REMOTE_HOST, revoked: 1 })
  })

  it('routes local session lease revocation to null hostId', async () => {
    const request = vi.fn<SshLeaseRevokeRequester>().mockResolvedValue({ revoked: 1 })

    const result = await revokeSshAccessLease({
      hostId: null,
      leaseId: 'lease-local-1',
      request,
    })

    expect(request).toHaveBeenCalledWith(null, 'ssh.revokeLease', { leaseId: 'lease-local-1' })
    expect(result).toEqual({ status: 'revoked', hostId: null, revoked: 1 })
  })

  it('reports not_revoked instead of success when host returns { revoked: 0 } and refreshes leases', async () => {
    const request = vi.fn<SshLeaseRevokeRequester>().mockResolvedValue({ revoked: 0 })
    const refreshLeases = vi.fn<(hostId: string | null) => Promise<void>>().mockResolvedValue()

    const result = await revokeSshAccessLease({
      hostId: REMOTE_HOST,
      leaseId: 'lease-stale-1',
      request,
      refreshLeases,
    })

    expect(request).toHaveBeenCalledWith(REMOTE_HOST, 'ssh.revokeLease', {
      leaseId: 'lease-stale-1',
    })
    expect(refreshLeases).toHaveBeenCalledTimes(1)
    expect(refreshLeases).toHaveBeenCalledWith(REMOTE_HOST)
    expect(result).toEqual({ status: 'not_revoked', hostId: REMOTE_HOST, revoked: 0 })
  })

  it('treats non-positive or non-finite revoked counts as not_revoked', async () => {
    const refreshLeases = vi.fn<(hostId: string | null) => Promise<void>>().mockResolvedValue()
    for (const badCount of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const request = vi.fn<SshLeaseRevokeRequester>().mockResolvedValue({ revoked: badCount })
      const result = await revokeSshAccessLease({
        hostId: REMOTE_HOST,
        leaseId: 'lease-bad-count',
        request,
        refreshLeases,
      })
      expect(result).toEqual({ status: 'not_revoked', hostId: REMOTE_HOST, revoked: 0 })
    }
    expect(refreshLeases).toHaveBeenCalledTimes(3)
  })

  it('keeps not_revoked outcome even when refreshLeases rejects', async () => {
    const request = vi.fn<SshLeaseRevokeRequester>().mockResolvedValue({ revoked: 0 })
    const refreshLeases = vi
      .fn<(hostId: string | null) => Promise<void>>()
      .mockRejectedValue(new Error('host temporarily unreachable'))

    const result = await revokeSshAccessLease({
      hostId: REMOTE_HOST,
      leaseId: 'lease-stale-2',
      request,
      refreshLeases,
    })

    expect(refreshLeases).toHaveBeenCalledWith(REMOTE_HOST)
    expect(result).toEqual({ status: 'not_revoked', hostId: REMOTE_HOST, revoked: 0 })
  })

  it('returns failed when the remote revocation RPC rejects', async () => {
    const rpcError = new Error('remote host offline')
    const request = vi.fn<SshLeaseRevokeRequester>().mockRejectedValue(rpcError)
    const refreshLeases = vi.fn<(hostId: string | null) => Promise<void>>().mockResolvedValue()

    const result = await revokeSshAccessLease({
      hostId: REMOTE_HOST,
      leaseId: 'lease-offline-1',
      request,
      refreshLeases,
    })

    expect(request).toHaveBeenCalledWith(REMOTE_HOST, 'ssh.revokeLease', {
      leaseId: 'lease-offline-1',
    })
    expect(refreshLeases).not.toHaveBeenCalled()
    expect(result).toEqual({ status: 'failed', hostId: REMOTE_HOST, error: rpcError })
  })

  it('trims leaseId and skips RPC when leaseId is blank', async () => {
    const request = vi.fn<SshLeaseRevokeRequester>().mockResolvedValue({ revoked: 1 })

    const blank = await revokeSshAccessLease({
      hostId: REMOTE_HOST,
      leaseId: '   ',
      request,
    })
    expect(blank).toEqual({ status: 'not_revoked', hostId: REMOTE_HOST, revoked: 0 })
    expect(request).not.toHaveBeenCalled()

    const trimmed = await revokeSshAccessLease({
      hostId: REMOTE_HOST,
      leaseId: '  lease-trim-1  ',
      request,
    })
    expect(request).toHaveBeenCalledWith(REMOTE_HOST, 'ssh.revokeLease', {
      leaseId: 'lease-trim-1',
    })
    expect(trimmed).toEqual({ status: 'revoked', hostId: REMOTE_HOST, revoked: 1 })
  })
})
