import { describe, expect, it } from 'vitest'
import {
  formatMcpTerminalError,
  isSensitiveUrlParam,
  MCP_PREVIEW_SECRET_PLACEHOLDER,
  redactMcpPreviewUrl,
  redactMcpPreviewUrlsInText,
} from './mcp-terminal'

describe('formatMcpTerminalError', () => {
  it('extracts human-readable messages from PortClient plain rejection objects without [object Object]', () => {
    const portRejection = {
      name: 'PortRequestError',
      code: 'unavailable',
      message: 'Invalid TOML at line 4, column 12: Expected "]"',
    }
    expect(formatMcpTerminalError(portRejection)).toBe(
      'Invalid TOML at line 4, column 12: Expected "]"',
    )
    expect(formatMcpTerminalError(portRejection)).not.toContain('[object Object]')
  })

  it('handles Error instances, nested error/cause/data payloads, and opaque top-level messages', () => {
    expect(formatMcpTerminalError(new Error('Permission denied'))).toBe('Permission denied')

    const nestedError = {
      name: 'PortRequestError',
      code: 'internal',
      message: 'Internal error',
      data: { reason: 'invalid-toml', line: 7, column: 3 },
    }
    expect(formatMcpTerminalError(nestedError)).toBe('Invalid TOML at line 7, column 3')

    const opaqueWithCause = {
      message: '[object Object]',
      cause: { detail: 'Codex config.toml could not be written' },
    }
    expect(formatMcpTerminalError(opaqueWithCause)).toBe('Codex config.toml could not be written')

    const codeOnly = { name: 'PortRequestError', code: 'EACCES', message: '' }
    expect(formatMcpTerminalError(codeOnly)).toBe('EACCES')

    const reasonWithLine = { message: 'invalid-toml', reason: 'invalid-toml', line: 5 }
    expect(formatMcpTerminalError(reasonWithLine)).toBe('Invalid TOML at line 5')
  })

  it('strips Electron IPC prefixes and never produces [object Object] for unknown or circular objects', () => {
    expect(
      formatMcpTerminalError({
        message: "Error invoking remote method 'market.mcpTerminalOn': HostError: Invalid TOML",
      }),
    ).toBe('Invalid TOML')

    const circular: Record<string, unknown> = {}
    circular.self = circular

    for (const value of [{}, { foo: 'bar' }, circular, null, undefined, '[object Object]']) {
      const formatted = formatMcpTerminalError(value)
      expect(formatted).toBe('Unknown error')
      expect(formatted).not.toContain('[object Object]')
    }

    expect(formatMcpTerminalError(['First failure', { message: 'Second failure' }])).toBe(
      'First failure; Second failure',
    )
  })

  it('redacts sensitive URL credentials and query params if an error message contains a URL', () => {
    const formatted = formatMcpTerminalError({
      name: 'PortRequestError',
      code: 'unavailable',
      message:
        'Failed to reach https://alice:hunter2@mcp.example.com/sse?api_key=sk-secret&mode=read',
    })
    expect(formatted).toBe(
      `Failed to reach https://${MCP_PREVIEW_SECRET_PLACEHOLDER}@mcp.example.com/sse?api_key=${MCP_PREVIEW_SECRET_PLACEHOLDER}&mode=read`,
    )
    expect(formatted).not.toContain('alice')
    expect(formatted).not.toContain('hunter2')
    expect(formatted).not.toContain('sk-secret')
  })
})

describe('URL preview secret redaction', () => {
  it('detects sensitive query parameter names across casing and separators without over-matching benign names', () => {
    const sensitive = [
      'api_key',
      'apikey',
      'API_KEY',
      'apiKey',
      'X-API-Key',
      'key',
      'token',
      'access_token',
      'accessToken',
      'token2',
      'auth',
      'authorization',
      'secret',
      'client_secret',
      'clientSecret',
      'password',
      'passwd',
      'pwd',
      'sig',
      'signature',
      'bearer',
      'credential',
      'hmac',
      'jwt',
      'pat',
      'cookie',
      'mysecret',
      'mytoken',
    ]
    for (const name of sensitive) {
      expect(isSensitiveUrlParam(name), `expected ${name} to be sensitive`).toBe(true)
    }

    const benign = [
      'mode',
      'region',
      'version',
      'project',
      'format',
      'author',
      'monkey',
      'keyboard',
    ]
    for (const name of benign) {
      expect(isSensitiveUrlParam(name), `expected ${name} to be non-sensitive`).toBe(false)
    }
  })

  it('redacts sensitive query params, userinfo credentials, and fragment secrets while keeping non-sensitive params', () => {
    const raw =
      'https://alice:hunter2@mcp.example.com/sse?api_key=secret1&token=secret2&mode=read&client_secret=secret3#access_token=fragsecret&tab=1'
    const redacted = redactMcpPreviewUrl(raw)

    expect(redacted).toBe(
      'https://***@mcp.example.com/sse?api_key=***&token=***&mode=read&client_secret=***#access_token=***&tab=1',
    )
    for (const leaked of ['alice', 'hunter2', 'secret1', 'secret2', 'secret3', 'fragsecret']) {
      expect(redacted).not.toContain(leaked)
    }
  })

  it('redacts single-token userinfo, password-only userinfo, and secret-shaped values under innocuous param names', () => {
    expect(redactMcpPreviewUrl('https://tok-secret@mcp.example.com/mcp')).toBe(
      'https://***@mcp.example.com/mcp',
    )
    expect(redactMcpPreviewUrl('https://:pass-secret@mcp.example.com/mcp')).toBe(
      'https://***@mcp.example.com/mcp',
    )
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345678'
    expect(
      redactMcpPreviewUrl(
        `https://mcp.example.com/mcp?p1=sk-1234567890abcdef123456&p2=${jwt}&safe=ok`,
      ),
    ).toBe('https://mcp.example.com/mcp?p1=***&p2=***&safe=ok')
  })

  it('returns clean URLs unchanged and handles malformed URLs via fallback redaction', () => {
    const clean = 'https://mcp.example.com/mcp?mode=read&version=2'
    expect(redactMcpPreviewUrl(clean)).toBe(clean)

    const malformed =
      'https://alice:hunter2@mcp.example.com:badport/sse?api_key=my_secret&mode=read'
    const redactedMalformed = redactMcpPreviewUrl(malformed)
    expect(redactedMalformed).toBe('https://***@mcp.example.com:badport/sse?api_key=***&mode=read')
    expect(redactedMalformed).not.toContain('hunter2')
    expect(redactedMalformed).not.toContain('my_secret')

    const plainText = '  plain-non-url  '
    expect(redactMcpPreviewUrl(plainText)).toBe(plainText)
  })

  it('redacts URLs embedded inside command arguments and free-form text', () => {
    const arg = '--url=https://user:pw@mcp.example.com/sse?api_key=sk-live-secret&region=us'
    expect(redactMcpPreviewUrlsInText(arg)).toBe(
      '--url=https://***@mcp.example.com/sse?api_key=***&region=us',
    )
    expect(redactMcpPreviewUrlsInText('npx -y @example/server --port 3000')).toBe(
      'npx -y @example/server --port 3000',
    )
  })
})
