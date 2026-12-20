import { describe, expect, it } from 'vitest'
import {
  autoCompactWindow,
  compactWindows,
  contextWindow,
  NO_COMPACT_WINDOWS,
  resolveContextWindow,
} from './compact-window'

describe('compactWindows and resolveContextWindow', () => {
  it('separates CLAUDE_CODE_MAX_CONTEXT_TOKENS from modelSettings autoCompactWindow (#7257)', () => {
    const windows = compactWindows(
      {
        autoCompactWindow: 272_000,
        model: 'group/ds-auto[1m]',
        modelSettings: {
          'group/ds-auto': { autoCompactWindow: 160_000 },
        },
        env: {
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        },
      },
      {},
      'darwin',
    )

    expect(windows.maxContext).toBe(1_048_576)
    expect(autoCompactWindow(windows, 'group/ds-auto[1m]')).toBe(160_000)

    // Before result, after result clamped to 160k, or after unrecognized-model 200k fallback:
    // model max stays 1M (1,048,576) and auto-compact stays 160k.
    expect(resolveContextWindow(windows, 'group/ds-auto[1m]', null)).toEqual({
      size: 1_048_576,
      autoCompactWindow: 160_000,
    })
    expect(resolveContextWindow(windows, 'group/ds-auto[1m]', 160_000)).toEqual({
      size: 1_048_576,
      autoCompactWindow: 160_000,
    })
    expect(resolveContextWindow(windows, 'group/ds-auto[1m]', 200_000)).toEqual({
      size: 1_048_576,
      autoCompactWindow: 160_000,
    })
    expect(contextWindow(windows, 'group/ds-auto[1m]', 160_000)).toBe(1_048_576)
  })

  it('follows Claude Code precedence for autoCompactWindow and honors auto override', () => {
    const settings = {
      autoCompactWindow: 272_000,
      modelSettings: {
        'group/ds-auto': { autoCompactWindow: 160_000 },
        'group/ds-open': { autoCompactWindow: 'auto' },
      },
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' },
    }
    const base = compactWindows(settings, {}, 'linux')
    expect(autoCompactWindow(base, 'group/ds-auto[1m]')).toBe(160_000)
    expect(autoCompactWindow(base, 'group/ds-other')).toBe(272_000)
    expect(autoCompactWindow(base, 'group/ds-open[1m]')).toBeNull()
    expect(resolveContextWindow(base, 'group/ds-open[1m]', 1_048_576)).toEqual({
      size: 1_048_576,
      autoCompactWindow: null,
    })

    const withEnv = compactWindows(settings, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '180000' }, 'linux')
    expect(autoCompactWindow(withEnv, 'group/ds-auto[1m]')).toBe(180_000)
    expect(autoCompactWindow(withEnv, 'group/ds-open[1m]')).toBe(180_000)
  })

  it('lets explicit empty settings.env entries clear inherited env vars, case-insensitively on Windows', () => {
    const cleared = compactWindows(
      {
        env: {
          claude_code_auto_compact_window: '',
          claude_code_max_context_tokens: '',
        },
      },
      {
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '180000',
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
      },
      'win32',
    )
    expect(cleared.env).toBeNull()
    expect(cleared.maxContext).toBeNull()
  })

  it('omits autoCompactWindow when equal to or wider than the model max context window', () => {
    const provider128k = compactWindows(
      {
        env: {
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: '128000',
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: '128000',
        },
      },
      {},
      'darwin',
    )
    expect(resolveContextWindow(provider128k, 'deepseek-chat', 1_000_000)).toEqual({
      size: 128_000,
      autoCompactWindow: null,
    })

    const wideCompact = compactWindows({ autoCompactWindow: 500_000 }, {}, 'darwin')
    expect(resolveContextWindow(wideCompact, 'claude-haiku-5-5', 200_000)).toEqual({
      size: 200_000,
      autoCompactWindow: null,
    })
    expect(resolveContextWindow(wideCompact, 'claude-opus-5', 1_000_000)).toEqual({
      size: 1_000_000,
      autoCompactWindow: 500_000,
    })
  })

  it('recovers model max context from [1m] suffix, first-party floor, or rawWindow when Claude clamps reported contextWindow', () => {
    const compactOnly = compactWindows(
      {
        modelSettings: {
          'group/ds-auto': { autoCompactWindow: 160_000 },
          'claude-haiku-5-5': { autoCompactWindow: 150_000 },
          'claude-opus-5': { autoCompactWindow: 500_000 },
        },
      },
      {},
      'darwin',
    )

    expect(resolveContextWindow(compactOnly, 'group/ds-auto[1m]', 160_000)).toEqual({
      size: 1_000_000,
      autoCompactWindow: 160_000,
    })
    expect(resolveContextWindow(compactOnly, 'claude-haiku-5-5', 150_000)).toEqual({
      size: 200_000,
      autoCompactWindow: 150_000,
    })
    expect(resolveContextWindow(compactOnly, 'claude-opus-5', 500_000, 1_000_000)).toEqual({
      size: 1_000_000,
      autoCompactWindow: 500_000,
    })
    expect(resolveContextWindow(NO_COMPACT_WINDOWS, 'claude-opus-5', 1_000_000)).toEqual({
      size: 1_000_000,
      autoCompactWindow: null,
    })
  })
})
