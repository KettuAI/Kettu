// Context-overflow compaction capability checks across agent harnesses.

import { describe, expect, it } from 'vitest'
import { isContextOverflowError, supportsCompactCommand } from './context-overflow'

describe('supportsCompactCommand', () => {
  it('recognizes DeepSeek Harness even before commands are populated', () => {
    expect(supportsCompactCommand('deepseek', [], '0.2.2-rc.5')).toBe(true)
    expect(supportsCompactCommand('deepseek', [], '0.3.0-rc.4')).toBe(true)
    expect(supportsCompactCommand('deepseek', [], '0.4.0-rc.1')).toBe(true)
    expect(supportsCompactCommand('deepseek~work', [], null)).toBe(true)
    expect(supportsCompactCommand('deepseek', [], '0.2.1-rc.5')).toBe(false)
    expect(supportsCompactCommand('deepseek', [], '0.2.0-rc.2')).toBe(false)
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

describe('isContextOverflowError', () => {
  it('never classifies raw or formatted inline media budget errors as context overflow', () => {
    const rawGenerate =
      'agent executor error: generating and executing: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824'
    const rawCompact =
      'agent executor error: pre-invocation hook: context summarization: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824'

    expect(isContextOverflowError({ message: rawGenerate })).toBe(false)
    expect(isContextOverflowError({ message: rawCompact })).toBe(false)
    expect(
      isContextOverflowError({
        message: 'Context limit exceeded',
        data: { details: rawGenerate },
      }),
    ).toBe(false)
    expect(
      isContextOverflowError({
        message:
          "This session's accumulated images or media attachments exceeded Google Antigravity's 24 MiB per-request inline media limit (agy 1.5.31).",
      }),
    ).toBe(false)
    expect(
      isContextOverflowError({
        message:
          '当前会话累计的图片或媒体附件超过了 Google Antigravity 单次请求的 24 MiB 内联媒体上限（agy 1.5.31）。',
      }),
    ).toBe(false)
    expect(
      isContextOverflowError({
        message: 'The input token count exceeds the maximum number of tokens allowed.',
      }),
    ).toBe(true)
  })
})
