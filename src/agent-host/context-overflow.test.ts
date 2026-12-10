// Context-overflow compaction capability checks across agent harnesses.

import { describe, expect, it } from 'vitest'
import { supportsCompactCommand } from './context-overflow'

describe('supportsCompactCommand', () => {
  it('recognizes DeepSeek Harness even before commands are populated', () => {
    expect(supportsCompactCommand('deepseek', [], '0.2.2-rc.5')).toBe(true)
    expect(supportsCompactCommand('deepseek~work', [], null)).toBe(true)
    expect(
      supportsCompactCommand('deepseek', [{ name: 'compact', description: 'Compact history' }]),
    ).toBe(true)
  })

  it('requires a native non-skill compact command for other harnesses', () => {
    expect(supportsCompactCommand('claude-code', [])).toBe(false)
    expect(
      supportsCompactCommand('claude-code', [{ name: 'compact', description: 'Native compact' }]),
    ).toBe(true)
    expect(
      supportsCompactCommand('claude-code', [
        { name: 'compact', description: 'Kettu skill', kind: 'skill', source: { kind: 'kettu' } },
      ]),
    ).toBe(false)
    expect(
      supportsCompactCommand('claude-code', [
        { name: 'compact', description: 'Agent skill', kind: 'skill' },
      ]),
    ).toBe(false)
    expect(
      supportsCompactCommand('claude-code', [
        { name: 'compact', description: 'Plugin command', source: { kind: 'user' } },
      ]),
    ).toBe(false)
  })

  it('keeps Antigravity version-gated compaction detection', () => {
    expect(supportsCompactCommand('antigravity', [], '1.4.0')).toBe(false)
    expect(supportsCompactCommand('antigravity', [], '1.5.16')).toBe(true)
  })
})
