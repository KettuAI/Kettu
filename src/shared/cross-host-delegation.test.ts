import { describe, expect, it } from 'vitest'
import {
  resolveDelegatedTargetHostId,
  resolveRemoteDispatchTargetHostId,
} from './cross-host-delegation'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)
const HOST_C = 'c'.repeat(32)
const SELF_HOST = '1'.repeat(32)

describe('cross-host delegation target host perspective translation (#7686)', () => {
  it('resolves wire targetHostId for remote-to-local delegations to selfHostId instead of null', () => {
    expect(
      resolveRemoteDispatchTargetHostId({
        originHostId: HOST_A,
        targetHostId: null,
        selfHostId: SELF_HOST,
      }),
    ).toBe(SELF_HOST)

    // Never fall back to null when selfHostId is unavailable or collides with originHostId,
    // because null tells the remote origin host to execute locally on itself.
    expect(
      resolveRemoteDispatchTargetHostId({
        originHostId: HOST_A,
        targetHostId: null,
        selfHostId: null,
      }),
    ).toBeUndefined()
    expect(
      resolveRemoteDispatchTargetHostId({
        originHostId: HOST_A,
        targetHostId: null,
        selfHostId: '   ',
      }),
    ).toBeUndefined()
    expect(
      resolveRemoteDispatchTargetHostId({
        originHostId: HOST_A,
        targetHostId: null,
        selfHostId: HOST_A,
      }),
    ).toBeUndefined()
  })

  it('preserves local-to-remote, local-to-local, remote-to-other-remote, and remote-to-self mappings', () => {
    expect(
      resolveRemoteDispatchTargetHostId({
        originHostId: null,
        targetHostId: HOST_B,
        selfHostId: SELF_HOST,
      }),
    ).toBe(HOST_B)
    expect(
      resolveRemoteDispatchTargetHostId({
        originHostId: null,
        targetHostId: null,
        selfHostId: SELF_HOST,
      }),
    ).toBeNull()
    expect(
      resolveRemoteDispatchTargetHostId({
        originHostId: HOST_A,
        targetHostId: HOST_B,
        selfHostId: SELF_HOST,
      }),
    ).toBe(HOST_B)
    expect(
      resolveRemoteDispatchTargetHostId({
        originHostId: HOST_A,
        targetHostId: HOST_A,
        selfHostId: SELF_HOST,
      }),
    ).toBeNull()
  })

  it('translates recorded RemoteDelegationEntry targetHostId back into the desktop perspective', () => {
    // Recorded on hostA targeting this desktop (SELF_HOST) -> local (null).
    expect(
      resolveDelegatedTargetHostId({
        originHostId: HOST_A,
        recordedTargetHostId: SELF_HOST,
        selfHostId: SELF_HOST,
      }),
    ).toBeNull()

    // Recorded on hostA targeting hostA itself (null) -> HOST_A.
    expect(
      resolveDelegatedTargetHostId({
        originHostId: HOST_A,
        recordedTargetHostId: null,
        selfHostId: SELF_HOST,
      }),
    ).toBe(HOST_A)

    // Recorded on hostA targeting a third host -> unchanged, even when unpaired locally.
    expect(
      resolveDelegatedTargetHostId({
        originHostId: HOST_A,
        recordedTargetHostId: HOST_B,
        selfHostId: SELF_HOST,
      }),
    ).toBe(HOST_B)
    expect(
      resolveDelegatedTargetHostId({
        originHostId: HOST_A,
        recordedTargetHostId: HOST_C,
        selfHostId: null,
      }),
    ).toBe(HOST_C)

    // Recorded locally -> unchanged.
    expect(
      resolveDelegatedTargetHostId({
        originHostId: null,
        recordedTargetHostId: HOST_B,
        selfHostId: SELF_HOST,
      }),
    ).toBe(HOST_B)
    expect(
      resolveDelegatedTargetHostId({
        originHostId: null,
        recordedTargetHostId: null,
        selfHostId: SELF_HOST,
      }),
    ).toBeNull()
  })
})
