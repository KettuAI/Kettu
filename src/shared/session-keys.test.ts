import { describe, expect, it } from 'vitest'
import {
  explicitHostOfProjectPath,
  hostOfSessionKey,
  isScopedSessionKey,
  rawSessionId,
  SESSION_HOST_PREFIX,
  sessionKey,
} from './session-keys'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)
const SHARED_ID = '4f0d6c2e-6a1b-4c55-9a7e-0f3b8f2d9c11'

describe('host-scoped session keys', () => {
  it('keeps local session IDs bare and scopes remote session IDs with kettu-host:<hostId>:', () => {
    expect(SESSION_HOST_PREFIX).toBe('kettu-host:')
    expect(sessionKey(null, SHARED_ID)).toBe(SHARED_ID)
    expect(hostOfSessionKey(SHARED_ID)).toBeNull()
    expect(isScopedSessionKey(SHARED_ID)).toBe(false)
    expect(rawSessionId(SHARED_ID)).toBe(SHARED_ID)

    const keyA = sessionKey(HOST_A, SHARED_ID)
    const keyB = sessionKey(HOST_B, SHARED_ID)
    expect(keyA).toBe(`kettu-host:${HOST_A}:${SHARED_ID}`)
    expect(keyB).toBe(`kettu-host:${HOST_B}:${SHARED_ID}`)
    expect(keyA).not.toBe(keyB)
    expect(hostOfSessionKey(keyA)).toBe(HOST_A)
    expect(hostOfSessionKey(keyB)).toBe(HOST_B)
    expect(isScopedSessionKey(keyA)).toBe(true)
    expect(rawSessionId(keyA)).toBe(SHARED_ID)
    expect(rawSessionId(keyB)).toBe(SHARED_ID)
  })

  it('is idempotent when re-scoping or stripping nested prefixes', () => {
    const keyA = sessionKey(HOST_A, SHARED_ID)
    expect(sessionKey(HOST_A, keyA)).toBe(keyA)
    expect(sessionKey(HOST_B, keyA)).toBe(`kettu-host:${HOST_B}:${SHARED_ID}`)
    expect(sessionKey(null, keyA)).toBe(SHARED_ID)
    expect(rawSessionId(`kettu-host:${HOST_A}:${keyA}`)).toBe(SHARED_ID)
  })

  it('handles empty and malformed keys safely without throwing or mangling', () => {
    expect(sessionKey(HOST_A, '')).toBe('')
    expect(sessionKey(null, '')).toBe('')
    expect(hostOfSessionKey('')).toBeNull()
    expect(hostOfSessionKey('kettu-host:')).toBeNull()
    expect(hostOfSessionKey('kettu-host::abc')).toBeNull()
    expect(hostOfSessionKey(`kettu-host:${HOST_A}:`)).toBeNull()
    expect(rawSessionId('kettu-host:')).toBe('kettu-host:')
    expect(rawSessionId(`kettu-host:${HOST_A}:`)).toBe(`kettu-host:${HOST_A}:`)
  })

  it('distinguishes empty project paths (unknown host) from explicit local and remote paths', () => {
    expect(explicitHostOfProjectPath(null)).toBeUndefined()
    expect(explicitHostOfProjectPath(undefined)).toBeUndefined()
    expect(explicitHostOfProjectPath('')).toBeUndefined()
    expect(explicitHostOfProjectPath('/Users/dev/project')).toBeNull()
    expect(explicitHostOfProjectPath('C:\\Users\\dev\\project')).toBeNull()
    expect(explicitHostOfProjectPath(`kettu-host:${HOST_A}:/srv/project`)).toBe(HOST_A)
    expect(explicitHostOfProjectPath(`kettu-host:${HOST_A}:`)).toBe(HOST_A)
  })
})
