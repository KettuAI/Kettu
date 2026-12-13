import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BrowserOrigins, BrowserOriginStore } from './origins'

describe('BrowserOrigins strictPermissions gating', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kettu-origins-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('allows external http(s) origins without asking when Strict permissions is off, and restores gating when on or for strict sessions', async () => {
    const store = await BrowserOriginStore.load(tmpDir)
    let strict = false
    const origins = new BrowserOrigins(store, {
      asked: () => {},
      settled: () => {},
      changed: () => {},
      strictPermissions: () => strict,
    })
    origins.setProject('sess-1', '/repo/app')

    // Default relaxed mode: external http(s) opens without origin confirmation card.
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(false)

    // Untrusted/external-channel session explicitly flagged strict still asks even when global switch is off.
    origins.setStrictOrigins('sess-ext', true)
    expect(origins.needsAsking('sess-ext', 'https://example.com/docs')).toBe(true)
    expect(origins.needsAsking('sess-ext', 'http://localhost:3000')).toBe(false)

    // Turning Strict permissions on restores origin cards for normal sessions.
    strict = true
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(true)
    expect(origins.needsAsking('sess-1', 'http://127.0.0.1:5173')).toBe(false)

    // Explicit per-session override from agent host updates immediately.
    origins.setStrictOrigins('sess-1', false)
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(false)
    origins.setStrictOrigins('sess-1', true)
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(true)

    // Closing cleans up per-session strict flag.
    origins.close('sess-1')
    strict = false
    expect(origins.needsAsking('sess-1', 'https://example.com/docs')).toBe(false)
  })
})
