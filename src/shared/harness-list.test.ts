import { describe, expect, it } from 'vitest'
import { matchesHarnessQuery, sortHarnessesByName, type HarnessListEntry } from './harness-list'

describe('sortHarnessesByName', () => {
  it('sorts harnesses A-Z by display name without mutating the input', () => {
    const input: HarnessListEntry[] = [
      { harnessId: 'zcode', harnessName: 'ZCode' },
      { harnessId: 'qoder-cn', harnessName: 'Qoder CN' },
      { harnessId: 'claude-code', harnessName: 'Claude Code' },
      { harnessId: 'qoder', harnessName: 'Qoder CLI' },
      { harnessId: 'amp', harnessName: 'Amp' },
    ]
    const snapshot = [...input]

    const sorted = sortHarnessesByName(input, 'en')

    expect(sorted.map((item) => item.harnessId)).toEqual([
      'amp',
      'claude-code',
      'qoder',
      'qoder-cn',
      'zcode',
    ])
    expect(input).toEqual(snapshot)
  })

  it('ignores case and accents and applies natural numeric sorting', () => {
    const input: HarnessListEntry[] = [
      { harnessId: 'agent-10', harnessName: 'Agent 10' },
      { harnessId: 'agent-2', harnessName: 'agent 2' },
      { harnessId: 'echo', harnessName: 'Echo' },
      { harnessId: 'eclair', harnessName: 'Éclair' },
      { harnessId: 'beta', harnessName: 'beta' },
    ]

    const sorted = sortHarnessesByName(input, 'en')

    expect(sorted.map((item) => item.harnessId)).toEqual([
      'agent-2',
      'agent-10',
      'beta',
      'echo',
      'eclair',
    ])
  })

  it('falls back to harness id when display names tie', () => {
    const input: HarnessListEntry[] = [
      { harnessId: 'tool-b', harnessName: 'Same Name' },
      { harnessId: 'tool-a', harnessName: 'same name' },
      { harnessId: 'tool-10', harnessName: 'Same Name' },
      { harnessId: 'tool-2', harnessName: 'Same Name' },
    ]

    const sorted = sortHarnessesByName(input, 'en')

    expect(sorted.map((item) => item.harnessId)).toEqual(['tool-2', 'tool-10', 'tool-a', 'tool-b'])
  })

  it('does not reorder items when status fields change', () => {
    type ItemWithStatus = HarnessListEntry & { hasUpdate: boolean; installing: boolean }
    const before: ItemWithStatus[] = [
      { harnessId: 'codex', harnessName: 'Codex', hasUpdate: false, installing: false },
      { harnessId: 'amp', harnessName: 'Amp', hasUpdate: false, installing: false },
      { harnessId: 'pi', harnessName: 'Pi', hasUpdate: false, installing: false },
    ]
    const after: ItemWithStatus[] = [
      { harnessId: 'codex', harnessName: 'Codex', hasUpdate: true, installing: false },
      { harnessId: 'amp', harnessName: 'Amp', hasUpdate: false, installing: false },
      { harnessId: 'pi', harnessName: 'Pi', hasUpdate: true, installing: true },
    ]

    expect(sortHarnessesByName(before, 'zh-CN').map((item) => item.harnessId)).toEqual([
      'amp',
      'codex',
      'pi',
    ])
    expect(sortHarnessesByName(after, 'zh-CN').map((item) => item.harnessId)).toEqual([
      'amp',
      'codex',
      'pi',
    ])
  })
})

describe('matchesHarnessQuery', () => {
  const qoderCn: HarnessListEntry = { harnessId: 'qoder-cn', harnessName: 'Qoder CN' }
  const claudeCode: HarnessListEntry = { harnessId: 'claude-code', harnessName: 'Claude Code' }

  it('matches everything when the query is empty or whitespace', () => {
    expect(matchesHarnessQuery(qoderCn, '')).toBe(true)
    expect(matchesHarnessQuery(qoderCn, '   ')).toBe(true)
  })

  it('matches substrings anywhere in harness name or id case-insensitively', () => {
    expect(matchesHarnessQuery(qoderCn, 'DER')).toBe(true)
    expect(matchesHarnessQuery(qoderCn, 'qoder-cn')).toBe(true)
    expect(matchesHarnessQuery(qoderCn, '  cn  ')).toBe(true)
    expect(matchesHarnessQuery(claudeCode, 'code')).toBe(true)
    expect(matchesHarnessQuery(claudeCode, 'claude-code')).toBe(true)
    expect(matchesHarnessQuery(claudeCode, 'qoder')).toBe(false)
  })
})
