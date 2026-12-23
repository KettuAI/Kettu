import { describe, expect, it } from 'vitest'
import {
  isGeminiUntrustedFolderError,
  projectConfigSkippedMessageKind,
  sameProjectConfigSkipped,
  sortProjectConfigConsents,
  summarizeFolderConsent,
  type ProjectConfigConsentRow,
} from './project-config-consent'

describe('summarizeFolderConsent', () => {
  it('returns null when no actual decisions exist (including empty stub records)', () => {
    expect(summarizeFolderConsent(undefined, undefined)).toBeNull()
    expect(summarizeFolderConsent({ servers: {} }, undefined)).toBeNull()
    expect(summarizeFolderConsent({ servers: {}, named: { use: [], skip: [] } }, {})).toBeNull()
  })

  it('classifies allowed-only folders across MCP and harness settings', () => {
    expect(
      summarizeFolderConsent(
        { all: true, servers: { d1: true } },
        { opencode: { decision: 'use', digest: 'abc' } },
      ),
    ).toEqual({
      status: 'allowed',
      all: true,
      allowedCount: 2,
      skippedCount: 0,
      harnesses: ['opencode'],
      hasMcp: true,
    })
  })

  it('classifies skipped-only folders including legacy digest-less skip and named skip', () => {
    expect(
      summarizeFolderConsent(
        { servers: { d1: false }, earlier: { e1: false }, named: { use: [], skip: ['db'] } },
        { 'claude-code': { decision: 'skip' }, opencode: { decision: 'skip', digest: 'xyz' } },
      ),
    ).toEqual({
      status: 'skipped',
      all: false,
      allowedCount: 0,
      skippedCount: 5,
      harnesses: ['claude-code', 'opencode'],
      hasMcp: true,
    })
  })

  it('classifies mixed folders when both allowed and skipped decisions exist', () => {
    expect(
      summarizeFolderConsent(
        { servers: { d1: true } },
        { opencode: { decision: 'skip', digest: 'xyz' }, unknown: { decision: 'all' } },
      ),
    ).toEqual({
      status: 'mixed',
      all: true,
      allowedCount: 2,
      skippedCount: 1,
      harnesses: ['opencode'],
      hasMcp: true,
    })
  })
})

describe('sortProjectConfigConsents', () => {
  const row = (
    overrides: Partial<ProjectConfigConsentRow> & Pick<ProjectConfigConsentRow, 'name' | 'status'>,
  ): ProjectConfigConsentRow => ({
    folder: `/repo/${overrides.name}`,
    path: `/repo/${overrides.name}`,
    all: false,
    allowedCount: overrides.status === 'skipped' ? 0 : 1,
    skippedCount: overrides.status === 'allowed' ? 0 : 1,
    harnesses: [],
    hasMcp: true,
    ...overrides,
  })

  it('orders skipped then mixed then allowed, and alphabetically within each status', () => {
    const sorted = sortProjectConfigConsents([
      row({ name: 'zeta', status: 'allowed' }),
      row({ name: 'beta', status: 'mixed' }),
      row({ name: 'alpha', status: 'allowed' }),
      row({ name: 'delta', status: 'skipped' }),
      row({ name: 'charlie', status: 'skipped' }),
    ])
    expect(sorted.map((item) => `${item.status}:${item.name}`)).toEqual([
      'skipped:charlie',
      'skipped:delta',
      'mixed:beta',
      'allowed:alpha',
      'allowed:zeta',
    ])
  })
})

describe('sameProjectConfigSkipped & projectConfigSkippedMessageKind', () => {
  it('compares skipped views structurally including files list', () => {
    expect(sameProjectConfigSkipped(null, undefined)).toBe(true)
    expect(
      sameProjectConfigSkipped(
        { folder: '/repo', settings: true, mcpCount: 0, files: ['opencode.json'] },
        { folder: '/repo', settings: true, mcpCount: 0, files: ['opencode.json'] },
      ),
    ).toBe(true)
    expect(
      sameProjectConfigSkipped(
        { folder: '/repo', settings: true, mcpCount: 0, files: ['opencode.json'] },
        { folder: '/repo', settings: true, mcpCount: 1, files: ['opencode.json'] },
      ),
    ).toBe(false)
    expect(
      sameProjectConfigSkipped(
        { folder: '/repo', settings: true, mcpCount: 0, files: ['a'] },
        { folder: '/repo', settings: true, mcpCount: 0, files: ['b'] },
      ),
    ).toBe(false)
  })

  it('derives accurate banner message kind for settings, mcp, and both', () => {
    expect(projectConfigSkippedMessageKind({ settings: true, mcpCount: 0 })).toBe('settings')
    expect(projectConfigSkippedMessageKind({ settings: false, mcpCount: 2 })).toBe('mcp')
    expect(projectConfigSkippedMessageKind({ settings: true, mcpCount: 1 })).toBe('both')
    const instructions = { settings: true, instructions: true }
    expect(projectConfigSkippedMessageKind({ ...instructions, mcpCount: 0 })).toBe('instructions')
    expect(projectConfigSkippedMessageKind({ ...instructions, mcpCount: 1 })).toBe(
      'instructionsMcp',
    )
  })

  it('tells a declined trust in the folder apart from skipped settings', () => {
    const settings = { folder: '/repo', settings: true, mcpCount: 0 }
    const trust = { ...settings, folderTrust: true }
    expect(sameProjectConfigSkipped(settings, trust)).toBe(false)
    expect(sameProjectConfigSkipped(trust, { ...trust })).toBe(true)
    expect(projectConfigSkippedMessageKind({ ...trust, mcpCount: 2 })).toBe('folderTrust')
  })

  it('recognizes Gemini CLI untrusted folder approval errors', () => {
    expect(
      isGeminiUntrustedFolderError(
        'Cannot enable privileged approval modes in an untrusted folder.',
      ),
    ).toBe(true)
    expect(
      isGeminiUntrustedFolderError(
        'Internal error: Cannot enable privileged approval modes in an untrusted folder',
      ),
    ).toBe(true)
    expect(isGeminiUntrustedFolderError('Permission denied')).toBe(false)
    expect(isGeminiUntrustedFolderError(null)).toBe(false)
  })
})
