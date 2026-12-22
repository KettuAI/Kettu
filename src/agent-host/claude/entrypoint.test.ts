import { describe, expect, it } from 'vitest'
import type { Env } from '../find-command'
import {
  applyEntrypoint,
  claudeEntrypoint,
  ENTRYPOINT_VARIABLE,
  isOfficialAnthropicEndpoint,
  KETTU_ENTRYPOINT,
  usesCustomClaudeEndpoint,
} from './entrypoint'

describe('isOfficialAnthropicEndpoint', () => {
  it('recognizes the official Anthropic HTTPS API host', () => {
    expect(isOfficialAnthropicEndpoint('https://api.anthropic.com')).toBe(true)
    expect(isOfficialAnthropicEndpoint('https://api.anthropic.com/')).toBe(true)
    expect(isOfficialAnthropicEndpoint('https://api.anthropic.com/v1')).toBe(true)
    expect(isOfficialAnthropicEndpoint('https://API.ANTHROPIC.COM:443/v1')).toBe(true)
    expect(isOfficialAnthropicEndpoint('https://api.anthropic.com./v1')).toBe(true)
  })

  it('treats non-official hosts, plain HTTP, non-443 ports, credentials, and invalid URLs as custom', () => {
    expect(isOfficialAnthropicEndpoint('')).toBe(false)
    expect(isOfficialAnthropicEndpoint('not-a-url')).toBe(false)
    expect(isOfficialAnthropicEndpoint('http://api.anthropic.com')).toBe(false)
    expect(isOfficialAnthropicEndpoint('https://api.anthropic.com:8443')).toBe(false)
    expect(isOfficialAnthropicEndpoint('https://user:pass@api.anthropic.com')).toBe(false)
    expect(isOfficialAnthropicEndpoint('https://api.anthropic.com.relay.example')).toBe(false)
    expect(isOfficialAnthropicEndpoint('https://relay.example.com/anthropic')).toBe(false)
    expect(isOfficialAnthropicEndpoint('http://127.0.0.1:3425')).toBe(false)
    expect(isOfficialAnthropicEndpoint('http://localhost:8080')).toBe(false)
  })
})

describe('usesCustomClaudeEndpoint', () => {
  it('returns false for default and official Anthropic endpoints', () => {
    expect(usesCustomClaudeEndpoint({}, {}, 'darwin')).toBe(false)
    expect(
      usesCustomClaudeEndpoint({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }, {}, 'darwin'),
    ).toBe(false)
    expect(
      usesCustomClaudeEndpoint(
        {},
        { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com/v1' } },
        'darwin',
      ),
    ).toBe(false)
  })

  it('detects custom ANTHROPIC_BASE_URL in env or settings and respects empty-string clears', () => {
    expect(
      usesCustomClaudeEndpoint({ ANTHROPIC_BASE_URL: 'https://relay.example.com' }, {}, 'darwin'),
    ).toBe(true)
    expect(
      usesCustomClaudeEndpoint(
        {},
        { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } },
        'darwin',
      ),
    ).toBe(true)
    // settings.json explicit empty string clears inherited shell ANTHROPIC_BASE_URL.
    expect(
      usesCustomClaudeEndpoint(
        { ANTHROPIC_BASE_URL: 'https://relay.example.com' },
        { env: { ANTHROPIC_BASE_URL: '' } },
        'darwin',
      ),
    ).toBe(false)
    // settings.json pointing back to official API overrides inherited shell relay URL.
    expect(
      usesCustomClaudeEndpoint(
        { ANTHROPIC_BASE_URL: 'https://relay.example.com' },
        { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } },
        'darwin',
      ),
    ).toBe(false)
  })

  it('detects non-Anthropic cloud backends and custom cloud base URLs', () => {
    for (const flag of [
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_MANTLE',
    ]) {
      expect(usesCustomClaudeEndpoint({ [flag]: '1' }, {}, 'linux')).toBe(true)
      expect(usesCustomClaudeEndpoint({}, { env: { [flag]: 'true' } }, 'linux')).toBe(true)
      expect(usesCustomClaudeEndpoint({ [flag]: '0' }, {}, 'linux')).toBe(false)
    }
    for (const variable of [
      'ANTHROPIC_BEDROCK_BASE_URL',
      'ANTHROPIC_VERTEX_BASE_URL',
      'ANTHROPIC_FOUNDRY_BASE_URL',
    ]) {
      expect(
        usesCustomClaudeEndpoint({ [variable]: 'https://gateway.corp.internal' }, {}, 'linux'),
      ).toBe(true)
    }
  })

  it('handles case-insensitive environment keys on Windows', () => {
    expect(
      usesCustomClaudeEndpoint({ anthropic_base_url: 'https://relay.example.com' }, {}, 'win32'),
    ).toBe(true)
    expect(
      usesCustomClaudeEndpoint(
        { anthropic_base_url: 'https://relay.example.com' },
        { env: { ANTHROPIC_BASE_URL: '' } },
        'win32',
      ),
    ).toBe(false)
  })
})

describe('applyEntrypoint', () => {
  it('labels official endpoints kettu and disables Artifact tools by default', () => {
    const env: Env = {}
    applyEntrypoint(env, 'darwin')
    expect(env[ENTRYPOINT_VARIABLE]).toBe(KETTU_ENTRYPOINT)
    expect(env.CLAUDE_CODE_ARTIFACT).toBe('0')
    expect(claudeEntrypoint({}, 'darwin')).toBe(KETTU_ENTRYPOINT)
  })

  it('leaves CLAUDE_CODE_ENTRYPOINT unset for custom endpoints so the SDK uses native sdk-ts', () => {
    const env: Env = {}
    applyEntrypoint(env, 'darwin', { customEndpoint: true })
    expect(env[ENTRYPOINT_VARIABLE]).toBeUndefined()
    expect(env.CLAUDE_CODE_ARTIFACT).toBeUndefined()
  })

  it('strips inherited kettu and Claude Code client labels on custom endpoints', () => {
    for (const inherited of [
      'kettu',
      'sdk-ts',
      'sdk-cli',
      'cli',
      'mcp',
      'local-agent',
      'claude-desktop',
      'claude-vscode',
    ]) {
      const env: Env = { [ENTRYPOINT_VARIABLE]: inherited }
      applyEntrypoint(env, 'darwin', { customEndpoint: true })
      expect(env[ENTRYPOINT_VARIABLE]).toBeUndefined()
      expect(env.CLAUDE_CODE_ARTIFACT).toBeUndefined()
    }
  })

  it('strips case-variant inherited labels on Windows for custom endpoints', () => {
    const env: Env = { claude_code_entrypoint: 'kettu' }
    applyEntrypoint(env, 'win32', { customEndpoint: true })
    expect(env.claude_code_entrypoint).toBeUndefined()
    expect(env[ENTRYPOINT_VARIABLE]).toBeUndefined()
  })

  it('preserves an explicit custom user label on custom endpoints and keeps Artifact tools off unless set', () => {
    const env: Env = { [ENTRYPOINT_VARIABLE]: 'my-gateway' }
    applyEntrypoint(env, 'darwin', { customEndpoint: true })
    expect(env[ENTRYPOINT_VARIABLE]).toBe('my-gateway')
    expect(env.CLAUDE_CODE_ARTIFACT).toBe('0')

    const withArtifacts: Env = {
      [ENTRYPOINT_VARIABLE]: 'my-gateway',
      CLAUDE_CODE_ARTIFACT: '1',
    }
    applyEntrypoint(withArtifacts, 'darwin', { customEndpoint: true })
    expect(withArtifacts[ENTRYPOINT_VARIABLE]).toBe('my-gateway')
    expect(withArtifacts.CLAUDE_CODE_ARTIFACT).toBe('1')
  })
})
