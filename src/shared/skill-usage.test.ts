import { describe, expect, it } from 'vitest'
import type { ThreadEntry, ToolEntry } from './thread'
import {
  RECENT_UPDATE_WINDOW_MS,
  SKILL_UNUSED_THRESHOLD_MS,
  evaluateSkillUsage,
  extractUsedSkillNamesFromEntry,
  isHarnessSkillUsageObservable,
  isWithinRecentUpdateWindow,
} from './skill-usage'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0)

function toolEntry(overrides: Partial<ToolEntry>): ToolEntry {
  return {
    kind: 'tool',
    id: 't1',
    title: 'Tool',
    toolKind: 'other',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

describe('isHarnessSkillUsageObservable', () => {
  it('treats observable harnesses as trackable and Codex as unobservable', () => {
    expect(isHarnessSkillUsageObservable('claude-code')).toBe(true)
    expect(isHarnessSkillUsageObservable('opencode')).toBe(true)
    expect(isHarnessSkillUsageObservable('pi')).toBe(true)
    expect(isHarnessSkillUsageObservable('antigravity')).toBe(true)
    expect(isHarnessSkillUsageObservable('gemini')).toBe(true)
    expect(isHarnessSkillUsageObservable('codex')).toBe(false)
    expect(isHarnessSkillUsageObservable('codex~work')).toBe(false)
  })
})

describe('extractUsedSkillNamesFromEntry', () => {
  const known = new Set(['pdf', 'frontend-design', 'gh-cli', 'release-notes'])

  it('extracts Claude Code Skill tool calls including plugin-qualified names', () => {
    const direct = toolEntry({
      title: 'Load skill: frontend-design',
      rawInput: JSON.stringify({ skill: 'frontend-design' }),
    })
    expect(extractUsedSkillNamesFromEntry(direct, known)).toEqual(['frontend-design'])

    const qualified = toolEntry({
      title: 'Load skill: kettu:pdf',
      rawInput: JSON.stringify({ skill: 'kettu:pdf' }),
    })
    expect(extractUsedSkillNamesFromEntry(qualified, known)).toEqual(['pdf'])
  })

  it('extracts OpenCode localized Skill tool titles', () => {
    const en = toolEntry({ title: "Load skill 'gh-cli'", toolKind: 'read' })
    const zh = toolEntry({ title: "加载技能 'release-notes'", toolKind: 'read' })
    expect(extractUsedSkillNamesFromEntry(en, known)).toEqual(['gh-cli'])
    expect(extractUsedSkillNamesFromEntry(zh, known)).toEqual(['release-notes'])
  })

  it('extracts Kettu read_skill MCP calls from structured output and rawInput', () => {
    const structured = toolEntry({
      title: 'read_skill',
      structured: { name: 'pdf', folder: '/tmp/skills/pdf', text: '# PDF' },
    })
    expect(extractUsedSkillNamesFromEntry(structured, known)).toEqual(['pdf'])

    const rawOnly = toolEntry({
      title: 'kettu:read_skill',
      rawInput: JSON.stringify({ name: 'frontend-design' }),
    })
    expect(extractUsedSkillNamesFromEntry(rawOnly, known)).toEqual(['frontend-design'])

    // Unrelated tools with a `name` parameter must not falsely trigger skill usage.
    const unrelated = toolEntry({
      title: 'create_file',
      rawInput: JSON.stringify({ name: 'pdf' }),
    })
    expect(extractUsedSkillNamesFromEntry(unrelated, known)).toEqual([])
  })

  it('extracts SKILL.md reads from tool locations', () => {
    const entry = toolEntry({
      title: 'Read SKILL.md',
      toolKind: 'read',
      locations: [{ path: '/Users/dev/.kettu/marketplace/skills/hash/frontend-design/SKILL.md' }],
    })
    expect(extractUsedSkillNamesFromEntry(entry, known)).toEqual(['frontend-design'])
  })

  it('extracts user-level skill invocations (Pi XML, /skill:, leading slash, $skill)', () => {
    const piXml: ThreadEntry = {
      kind: 'user',
      id: 'u1',
      content: [{ type: 'text', text: '<skill name="pdf" location="/tmp/pdf/SKILL.md">\n...' }],
    }
    expect(extractUsedSkillNamesFromEntry(piXml, known)).toEqual(['pdf'])

    const piSlash: ThreadEntry = {
      kind: 'user',
      id: 'u2',
      content: [{ type: 'text', text: 'Please run /skill:gh-cli on this repo' }],
    }
    expect(extractUsedSkillNamesFromEntry(piSlash, known)).toEqual(['gh-cli'])

    const slash: ThreadEntry = {
      kind: 'user',
      id: 'u3',
      content: [{ type: 'text', text: '/kettu:release-notes draft for v1.2' }],
    }
    expect(extractUsedSkillNamesFromEntry(slash, known)).toEqual(['release-notes'])

    const dollar: ThreadEntry = {
      kind: 'user',
      id: 'u4',
      content: [{ type: 'text', text: 'Use $frontend-design to polish the hero.' }],
    }
    expect(extractUsedSkillNamesFromEntry(dollar, known)).toEqual(['frontend-design'])

    // Unknown skill names are ignored.
    const unknown: ThreadEntry = {
      kind: 'user',
      id: 'u5',
      content: [{ type: 'text', text: '/not-a-skill hello' }],
    }
    expect(extractUsedSkillNamesFromEntry(unknown, known)).toEqual([])
  })
})

describe('evaluateSkillUsage', () => {
  it('marks recently used enabled skills as used and not in the 30-day filter', () => {
    const res = evaluateSkillUsage(
      { id: 's1', on: true, agents: 'all' },
      { lastUsedAt: NOW - 5 * DAY, firstSeenAt: NOW - 40 * DAY, disabledAt: null },
      ['claude-code'],
      NOW,
    )
    expect(res).toEqual({
      observable: true,
      kind: 'used',
      unusedIn30Days: false,
      lastUsedAt: NOW - 5 * DAY,
      disabledAt: null,
    })
  })

  it('marks enabled skills unused for >= 30 days as stale and included in the 30-day filter', () => {
    const res = evaluateSkillUsage(
      { id: 's1', on: true, agents: 'all' },
      {
        lastUsedAt: NOW - SKILL_UNUSED_THRESHOLD_MS,
        firstSeenAt: NOW - 60 * DAY,
        disabledAt: null,
      },
      ['claude-code', 'codex'],
      NOW,
    )
    expect(res.kind).toBe('stale')
    expect(res.unusedIn30Days).toBe(true)
  })

  it('distinguishes newly installed never-used skills from never-used skills tracked >= 30 days', () => {
    const fresh = evaluateSkillUsage(
      { id: 's1', on: true, agents: 'all' },
      { lastUsedAt: null, firstSeenAt: NOW - 3 * DAY, disabledAt: null },
      ['claude-code'],
      NOW,
    )
    expect(fresh.kind).toBe('never_fresh')
    expect(fresh.unusedIn30Days).toBe(false)

    const stale = evaluateSkillUsage(
      { id: 's1', on: true, agents: 'all' },
      { lastUsedAt: null, firstSeenAt: NOW - 35 * DAY, disabledAt: null },
      ['claude-code'],
      NOW,
    )
    expect(stale.kind).toBe('never_stale')
    expect(stale.unusedIn30Days).toBe(true)
  })

  it('shows nothing and excludes from 30-day filter when only unobservable harnesses receive the skill', () => {
    const codexOnlyHost = evaluateSkillUsage(
      { id: 's1', on: true, agents: 'all' },
      { lastUsedAt: null, firstSeenAt: NOW - 60 * DAY, disabledAt: null },
      ['codex'],
      NOW,
    )
    expect(codexOnlyHost).toEqual({
      observable: false,
      kind: 'unknown',
      unusedIn30Days: false,
      lastUsedAt: null,
      disabledAt: null,
    })

    const codexScopedSkill = evaluateSkillUsage(
      { id: 's2', on: true, agents: ['codex'] },
      { lastUsedAt: NOW - 45 * DAY, firstSeenAt: NOW - 60 * DAY, disabledAt: null },
      ['claude-code', 'codex'],
      NOW,
    )
    expect(codexScopedSkill.observable).toBe(false)
    expect(codexScopedSkill.kind).toBe('unknown')
    expect(codexScopedSkill.unusedIn30Days).toBe(false)
  })

  it('marks disabled skills as off and keeps them out of the 30-day unused filter', () => {
    const off = evaluateSkillUsage(
      { id: 's1', on: false, agents: 'all' },
      { lastUsedAt: NOW - 60 * DAY, firstSeenAt: NOW - 90 * DAY, disabledAt: NOW - 18 * DAY },
      ['claude-code'],
      NOW,
    )
    expect(off.kind).toBe('off')
    expect(off.unusedIn30Days).toBe(false)
    expect(off.disabledAt).toBe(NOW - 18 * DAY)
  })
})

describe('isWithinRecentUpdateWindow', () => {
  it('accepts timestamps within the last 7 days and rejects older or invalid values', () => {
    expect(isWithinRecentUpdateWindow(NOW - 2 * DAY, NOW)).toBe(true)
    expect(isWithinRecentUpdateWindow(NOW - RECENT_UPDATE_WINDOW_MS, NOW)).toBe(true)
    expect(isWithinRecentUpdateWindow(NOW - RECENT_UPDATE_WINDOW_MS - 1, NOW)).toBe(false)
    expect(isWithinRecentUpdateWindow(null, NOW)).toBe(false)
    expect(isWithinRecentUpdateWindow(undefined, NOW)).toBe(false)
  })
})
