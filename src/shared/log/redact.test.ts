import { describe, expect, it } from 'vitest'
import { createRedactor, REDACTED } from './redact'

describe('createRedactor', () => {
  const redact = createRedactor({ home: '/Users/ann', platform: 'darwin' })

  it('masks API keys, GitHub tokens, AWS keys and JWTs', () => {
    const text = [
      'key sk-ant-api03-abcdefghijklmnopqrstuv',
      'gh ghp_abcdefghijklmnopqrstuvwxyz0123',
      'pat github_pat_11ABCDEFG0123456789_abcdefghij',
      'aws AKIAABCDEFGHIJKLMNOP',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghijklmnop',
    ].join('\n')
    const out = redact(text)
    expect(out).not.toMatch(/sk-ant|ghp_|github_pat_|AKIA|eyJ/)
    expect(out.split(REDACTED)).toHaveLength(6)
  })

  it('masks authorization headers and bearer tokens', () => {
    expect(redact('Authorization: Bearer abc.def.ghi123')).toBe(`Authorization: Bearer ${REDACTED}`)
    expect(redact('authorization=token-value-123')).toBe(`authorization=${REDACTED}`)
    expect(redact('{"Authorization":"Basic dXNlcjpwYXNz"}')).toBe(
      `{"Authorization":"Basic ${REDACTED}"}`,
    )
  })

  it('masks values of secret-like names but keeps counts', () => {
    expect(redact('OPENAI_API_KEY=abc123xyz')).toBe(`OPENAI_API_KEY=${REDACTED}`)
    expect(redact('{"password":"hunter22"}')).toBe(`{"password":"${REDACTED}"}`)
    expect(redact('client_secret: s3cr3t')).toBe(`client_secret: ${REDACTED}`)
    expect(redact('{"inputTokens":1234,"maxTokens":null}')).toBe(
      '{"inputTokens":1234,"maxTokens":null}',
    )
  })

  it('masks full quoted values with spaces, punctuation, and escapes while keeping JSON valid', () => {
    const jsonWithSpaces = '{"password":"fake alpha beta gamma","api_key":"fake one two three"}'
    const redactedJson = redact(jsonWithSpaces)
    expect(redactedJson).toBe(`{"password":"${REDACTED}","api_key":"${REDACTED}"}`)
    expect(JSON.parse(redactedJson)).toEqual({ password: REDACTED, api_key: REDACTED })

    const jsonWithEscapes = JSON.stringify({
      password: 'fake "quoted" phrase with \\ slash and {braces}',
      other: 'visible text',
    })
    const redactedEscapes = redact(jsonWithEscapes)
    expect(JSON.parse(redactedEscapes)).toEqual({ password: REDACTED, other: 'visible text' })

    const nestedJsonLog = JSON.stringify({
      level: 'info',
      message: JSON.stringify({ password: 'fake alpha beta gamma', token: 'fake "q" phrase' }),
    })
    const redactedNested = redact(nestedJsonLog)
    const parsedOuter = JSON.parse(redactedNested) as { level: string; message: string }
    expect(parsedOuter.level).toBe('info')
    expect(JSON.parse(parsedOuter.message)).toEqual({ password: REDACTED, token: REDACTED })

    expect(redact('password="fake alpha beta" other=ok')).toBe(`password="${REDACTED}" other=ok`)
    expect(redact("password='fake alpha beta' other=ok")).toBe(`password='${REDACTED}' other=ok`)
    expect(redact('{"password":""}')).toBe('{"password":""}')
    expect(redact('{"password":"fake alpha beta')).toBe(`{"password":"${REDACTED}`)

    // Unquoted secret-like words ending a JSON message string keep outer JSON intact.
    for (const record of [
      '{"message":"missing password:"}',
      '{"message":"missing password:","level":"warn"}',
      '{"message":"missing token: ","level":"warn"}',
      '{"message":"missing token=","level":"warn"}',
    ]) {
      expect(redact(record)).toBe(record)
      expect(() => JSON.parse(redact(record))).not.toThrow()
    }

    // Quoted authorization headers with spaces or custom schemes mask the whole value.
    expect(redact('{"Authorization":"Custom fake alpha beta"}')).toBe(
      `{"Authorization":"${REDACTED}"}`,
    )
    expect(redact('{"Authorization":"Bearer fake alpha beta"}')).toBe(
      `{"Authorization":"Bearer ${REDACTED}"}`,
    )
  })

  it('leaves an object or array under a secret-like name to the names inside it', () => {
    const json = JSON.stringify(
      {
        output_tokens_details: { thinking_tokens: 1379 },
        apiKey: { set: false, providers: true },
        tokens: [1, 2],
        credentials: { api_key: 'abc123xyz' },
      },
      null,
      2,
    )
    for (const text of [json, JSON.stringify(JSON.parse(json))]) {
      const parsed = JSON.parse(redact(text)) as Record<string, unknown>
      expect(parsed).toEqual({
        output_tokens_details: { thinking_tokens: 1379 },
        apiKey: { set: false, providers: true },
        tokens: [1, 2],
        credentials: { api_key: REDACTED },
      })
    }
  })

  it('masks the password in a URL', () => {
    expect(redact('git clone https://ann:pa55word@example.com/repo.git')).toBe(
      `git clone https://ann:${REDACTED}@example.com/repo.git`,
    )
  })

  it('masks a private key block, even cut off', () => {
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n'
    expect(redact(`before ${key}`)).toBe(`before ${REDACTED}`)
  })

  it('masks known secrets by value', () => {
    const own = createRedactor({ secrets: () => ['pairing-code-42', 'short'] })
    expect(own('code pairing-code-42 and short')).toBe(`code ${REDACTED} and short`)
  })

  it('writes the home folder as ~ only as a whole segment', () => {
    expect(redact('/Users/ann/project and /Users/anna/x')).toBe('~/project and /Users/anna/x')
    expect(redact('"/Users/ann"')).toBe('"~"')
  })

  it('writes the home folder as ~ where a URL or an id encodes it', () => {
    expect(redact('p/notes/%2FUsers%2Fann%2Fwork')).toBe('p/notes/~%2Fwork')
    expect(redact('item=%2fUsers%2fann&x=1 and %2FUsers%2Fanna')).toBe(
      'item=~&x=1 and %2FUsers%2Fanna',
    )
  })

  it('handles Windows homes in plain and JSON-escaped text', () => {
    const win = createRedactor({ home: 'C:\\Users\\Ann', platform: 'win32' })
    expect(win('c:\\users\\ann\\code')).toBe('~\\code')
    expect(win('{"cwd":"C:\\\\Users\\\\Ann\\\\code"}')).toBe('{"cwd":"~\\\\code"}')
    expect(win('file:///C:/Users/Ann/code and C%3A%5CUsers%5CAnn%5Ccode')).toBe(
      'file:///~/code and ~%5Ccode',
    )
  })
})
