import { describe, expect, it } from 'vitest'
import { AgentRequestError } from './connection'
import {
  isCompactCommand,
  isContextOverflowError,
  isContextWindowFull,
  supportsCompactCommand,
} from './context-overflow'
import { HostError } from './errors'

describe('context-overflow helpers', () => {
  it('detects when reported context usage reaches or exceeds 100%', () => {
    expect(isContextWindowFull(null)).toBe(false)
    expect(isContextWindowFull(undefined)).toBe(false)
    expect(isContextWindowFull({ used: 0, size: 0 })).toBe(false)
    expect(isContextWindowFull({ used: 999_999, size: 1_000_000 })).toBe(false)
    expect(isContextWindowFull({ used: 1_000_000, size: 1_000_000 })).toBe(true)
    expect(isContextWindowFull({ used: 1_120_000, size: 1_048_576 })).toBe(true)
    // Post-compaction pending usage must not be treated as full.
    expect(isContextWindowFull({ used: 1_120_000, size: 1_048_576, pending: true })).toBe(false)
  })

  it('recognizes /compact commands with optional arguments and whitespace', () => {
    expect(isCompactCommand([{ type: 'text', text: '/compact' }])).toBe(true)
    expect(isCompactCommand([{ type: 'text', text: '  /COMPACT focus on open bugs' }])).toBe(true)
    expect(isCompactCommand([{ type: 'text', text: '/compactor' }])).toBe(false)
    expect(isCompactCommand([{ type: 'text', text: 'please run /compact' }])).toBe(false)
    expect(isCompactCommand([])).toBe(false)
  })

  it('checks agent-native /compact support including Antigravity version gating', () => {
    expect(
      supportsCompactCommand('claude-code', [{ name: 'compact', description: 'Compact context' }]),
    ).toBe(true)
    // User/Kettu-sourced commands and skills are not agent-native compaction.
    expect(
      supportsCompactCommand('claude-code', [
        { name: 'compact', description: 'Custom user command', source: { kind: 'user' } },
      ]),
    ).toBe(false)
    expect(
      supportsCompactCommand('claude-code', [
        { name: 'compact', description: 'Custom skill', kind: 'skill' },
      ]),
    ).toBe(false)
    expect(supportsCompactCommand('opencode', [])).toBe(false)
    expect(supportsCompactCommand('antigravity', [], '1.5.9')).toBe(true)
    expect(supportsCompactCommand('antigravity', [], '1.5.18')).toBe(true)
    expect(supportsCompactCommand('antigravity', [], '1.5.8')).toBe(false)
    expect(supportsCompactCommand('antigravity', [], null)).toBe(false)
  })

  it('identifies provider context-overflow errors across Antigravity, Claude, Codex, and ACP', () => {
    const positive: unknown[] = [
      // Codex structured error info
      new AgentRequestError('agent_error', 'Request failed', -32603, {
        codexErrorInfo: 'contextWindowExceeded',
      }),
      // Nested inside HostError from agentError()
      new HostError('agent_error', 'Request failed', {
        code: -32603,
        data: { codexErrorInfo: 'contextWindowExceeded' },
      }),
      // Structured OpenAI code
      new HostError('agent_error', 'Invalid request', {
        data: { error: { code: 'context_length_exceeded' } },
      }),
      // Anthropic / Claude Code messages
      new Error('Prompt is too long'),
      new Error('prompt is too long: 215042 tokens > 200000 maximum'),
      new Error('input length and max_tokens exceed context limit: 198000 + 8192 > 200000'),
      // Google / Gemini / Antigravity messages
      new Error(
        'INVALID_ARGUMENT: The input token count (1062312) exceeds the maximum number of tokens allowed (1048576).',
      ),
      new Error('Request exceeds the maximum allowed tokens for this model'),
      new Error('Context window is full'),
      // OpenAI / generic ACP messages
      new Error(
        "This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens.",
      ),
      new Error('context_window_exceeded: conversation is too long'),
      new Error('Too many input tokens for this request'),
    ]
    for (const error of positive) {
      expect(isContextOverflowError(error), String(error)).toBe(true)
    }
  })

  it('rejects non-overflow errors such as rate limits, quotas, auth, closed, and attachment size', () => {
    const negative: unknown[] = [
      null,
      undefined,
      'Prompt is too long',
      new HostError('auth_required', 'Prompt is too long'),
      new HostError('agent_unavailable', 'Context window exceeded'),
      new AgentRequestError('closed', 'Context window exceeded'),
      new AgentRequestError('auth_required', 'Context window exceeded'),
      new Error(
        'RESOURCE_EXHAUSTED (code 429): Rate limit exceeded - tokens per minute limit reached',
      ),
      new Error('Too many requests: TPM limit exceeded'),
      new Error('insufficient_quota: usage limit reached for your plan'),
      new Error('Attachment is over 10 MB'),
      new Error('Internal server error'),
    ]
    for (const error of negative) {
      expect(isContextOverflowError(error), String(error)).toBe(false)
    }
  })
})
