import { describe, expect, it } from 'vitest'
import { canonicalConfigDirKey, parseResumeQuery, sessionImportDedupeKey } from './session-import'

describe('session-import shared helpers', () => {
  it('normalizes Windows drive letters, UNC paths, extended prefixes, and trailing slashes', () => {
    expect(canonicalConfigDirKey('C:/Users/Alice/.claude/', 'win32')).toBe(
      'c:\\users\\alice\\.claude',
    )
    expect(canonicalConfigDirKey('c:\\Users\\ALICE\\.claude\\', 'win32')).toBe(
      'c:\\users\\alice\\.claude',
    )
    expect(canonicalConfigDirKey('\\\\?\\C:\\Users\\Alice\\.claude', 'win32')).toBe(
      'c:\\users\\alice\\.claude',
    )
    expect(canonicalConfigDirKey('\\\\?\\UNC\\Server\\Share\\Profile\\', 'win32')).toBe(
      '\\\\server\\share\\profile',
    )
    expect(canonicalConfigDirKey('C:\\', 'win32')).toBe('c:\\')
  })

  it('normalizes POSIX config directory paths while preserving case sensitivity', () => {
    expect(canonicalConfigDirKey('/Users/Alice/.claude///', 'darwin')).toBe('/Users/Alice/.claude')
    expect(canonicalConfigDirKey('/home/dev/.codex/', 'linux')).toBe('/home/dev/.codex')
    expect(canonicalConfigDirKey('/', 'linux')).toBe('/')
    expect(canonicalConfigDirKey(null, 'linux')).toBe('')
    expect(canonicalConfigDirKey('   ', 'linux')).toBe('')
  })

  it('produces identical canonical dedupe keys across Windows/POSIX variants of the same session', () => {
    const winA = sessionImportDedupeKey('zcode', 'C:/Users/Alice', 'zcode-sid-1', 'win32')
    const winB = sessionImportDedupeKey('zcode', 'c:\\users\\alice\\', ' zcode-sid-1 ', 'win32')
    expect(winA).toBe(winB)

    const posixA = sessionImportDedupeKey('claude-code', '/Users/alice/.claude/', 's-1', 'darwin')
    const posixB = sessionImportDedupeKey('claude-code', '/Users/alice/.claude', 's-1', 'darwin')
    expect(posixA).toBe(posixB)

    // Different configDir produces distinct key for same harness + sessionId.
    const isolated = sessionImportDedupeKey(
      'claude-code',
      '/Users/alice/.claude-work',
      's-1',
      'darwin',
    )
    expect(isolated).not.toBe(posixA)
  })

  it('parses pasted CLI resume commands across harnesses', () => {
    expect(parseResumeQuery('claude --resume abc-123')).toEqual({
      harnessHint: 'claude-code',
      sessionId: 'abc-123',
    })
    expect(parseResumeQuery('codex resume 0195f0aa-1111-2222-3333-444444444444')).toEqual({
      harnessHint: 'codex',
      sessionId: '0195f0aa-1111-2222-3333-444444444444',
    })
    expect(parseResumeQuery('zcode --resume zsid_987')).toEqual({
      harnessHint: 'zcode',
      sessionId: 'zsid_987',
    })
    expect(parseResumeQuery('opencode -s ses_42')).toEqual({
      harnessHint: 'opencode',
      sessionId: 'ses_42',
    })
    expect(parseResumeQuery('pi --session pi-session-7')).toEqual({
      harnessHint: 'pi',
      sessionId: 'pi-session-7',
    })
    expect(parseResumeQuery('cursor-agent --resume cur-99')).toEqual({
      harnessHint: 'cursor',
      sessionId: 'cur-99',
    })
    expect(parseResumeQuery('just a normal search')).toBeNull()
  })
})
