import { describe, expect, it } from 'vitest'
import { parseInlineCodeWebUrl } from './inline-code-url'

describe('parseInlineCodeWebUrl', () => {
  it('accepts explicit http(s) URLs for public domains, localhost, LAN IPv4, and IPv6', () => {
    expect(parseInlineCodeWebUrl('http://192.168.10.12')).toBe('http://192.168.10.12/')
    expect(parseInlineCodeWebUrl('http://192.168.10.12:8080/admin?tab=1#top')).toBe(
      'http://192.168.10.12:8080/admin?tab=1#top',
    )
    expect(parseInlineCodeWebUrl('http://10.0.0.5/health')).toBe('http://10.0.0.5/health')
    expect(parseInlineCodeWebUrl('http://172.16.0.1:9000')).toBe('http://172.16.0.1:9000/')
    expect(parseInlineCodeWebUrl('http://localhost:5173')).toBe('http://localhost:5173/')
    expect(parseInlineCodeWebUrl('http://localhost')).toBe('http://localhost/')
    expect(parseInlineCodeWebUrl('http://app.localhost:3000/dashboard')).toBe(
      'http://app.localhost:3000/dashboard',
    )
    expect(parseInlineCodeWebUrl('http://127.0.0.1:4173')).toBe('http://127.0.0.1:4173/')
    expect(parseInlineCodeWebUrl('http://0.0.0.0:3000')).toBe('http://0.0.0.0:3000/')
    expect(parseInlineCodeWebUrl('http://[::1]:3000')).toBe('http://[::1]:3000/')
    expect(parseInlineCodeWebUrl('http://[::1]')).toBe('http://[::1]/')
    expect(parseInlineCodeWebUrl('http://[2001:db8::1]/status?ok=1#s')).toBe(
      'http://[2001:db8::1]/status?ok=1#s',
    )
    expect(parseInlineCodeWebUrl('http://[fe80::1]:8080/')).toBe('http://[fe80::1]:8080/')
    expect(parseInlineCodeWebUrl('https://example.com')).toBe('https://example.com/')
    expect(parseInlineCodeWebUrl('https://docs.example.com/v1/items?filter[status]=open')).toBe(
      'https://docs.example.com/v1/items?filter[status]=open',
    )
    expect(parseInlineCodeWebUrl('https://en.wikipedia.org/wiki/Category:Programming')).toBe(
      'https://en.wikipedia.org/wiki/Category:Programming',
    )
    expect(parseInlineCodeWebUrl('https://github.com/org/repo/compare/v1.0.0...v2.0.0')).toBe(
      'https://github.com/org/repo/compare/v1.0.0...v2.0.0',
    )
    expect(parseInlineCodeWebUrl('http://nas.local:5000')).toBe('http://nas.local:5000/')
    expect(parseInlineCodeWebUrl('HTTP://EXAMPLE.COM:80/path')).toBe('http://example.com/path')
    expect(parseInlineCodeWebUrl('HTTPS://example.com:443/path')).toBe('https://example.com/path')
    expect(parseInlineCodeWebUrl('  http://192.168.10.12  ')).toBe('http://192.168.10.12/')
  })

  it('reuses bareHostUrl() for bare localhost:port and IP:port addresses', () => {
    expect(parseInlineCodeWebUrl('localhost:3000')).toBe('http://localhost:3000/')
    expect(parseInlineCodeWebUrl('app.localhost:5173/preview')).toBe(
      'http://app.localhost:5173/preview',
    )
    expect(parseInlineCodeWebUrl('127.0.0.1:4173')).toBe('http://127.0.0.1:4173/')
    expect(parseInlineCodeWebUrl('192.168.10.12:8080')).toBe('http://192.168.10.12:8080/')
    expect(parseInlineCodeWebUrl('192.168.10.12:8080/api?a=1#top')).toBe(
      'http://192.168.10.12:8080/api?a=1#top',
    )
    expect(parseInlineCodeWebUrl('192.168.10.12:80')).toBe('http://192.168.10.12/')
    expect(parseInlineCodeWebUrl('[::1]:3000')).toBe('http://[::1]:3000/')
    expect(parseInlineCodeWebUrl('  192.168.10.12:8080  ')).toBe('http://192.168.10.12:8080/')
  })

  it('rejects bare portless IPs, bare hosts, and non-IP bare host:port identifiers', () => {
    for (const value of [
      '',
      '   ',
      '192.168.10.12',
      '127.0.0.1',
      '0.0.0.0',
      'localhost',
      '[::1]',
      'example.com',
      'example.com:8080',
      'src/app.tsx',
      'src/app.tsx:42',
      './index.html',
      '/etc/hosts',
    ]) {
      expect(parseInlineCodeWebUrl(value), value).toBeNull()
    }
  })

  it('rejects commands, assignments, multi-URL spans, whitespace, control chars, and backslashes', () => {
    for (const value of [
      'curl http://192.168.10.12',
      'open http://localhost:5173',
      'URL=http://localhost:5173',
      'API_URL=https://api.example.com',
      '--url=http://localhost:3000',
      'http://a.example.com http://b.example.com',
      'http://a.example.com,http://b.example.com',
      'http://exam\tple.com',
      'http://192.168.10.12\nhttp://192.168.10.13',
      'http://localhost:3000\x00',
      'http://localhost:3000\x1f',
      'http://example.com\\path',
      'http:\\\\localhost:3000',
      'localhost:3000 extra',
      'HOST=192.168.10.12:8080',
    ]) {
      expect(parseInlineCodeWebUrl(value), value).toBeNull()
    }
  })

  it('rejects placeholders, template variables, wildcards, and invalid ports before parsing', () => {
    for (const value of [
      'http://<host>:8080',
      'https://example.com/<id>',
      '<http://192.168.10.12>',
      'http://${HOST}',
      'http://${HOST}:${PORT}',
      'http://example.com/{id}',
      'http://example.com/{{id}}',
      'localhost:3000/{id}',
      '192.168.10.12:8080/users/{id}',
      'http://localhost:PORT',
      'localhost:PORT',
      'http://$HOST:8080',
      'http://%HOST%:8080',
      'http://%s.example.com',
      'http://*.example.com',
      'http://192.168.1.*',
      'http://YOUR_HOST:8080',
      'http://localhost:',
      'http://localhost:0',
      'http://localhost:08080',
      'http://localhost:65536',
      'http://[::1]:',
      'http://[::1]:PORT',
      'http://[host]:3000',
      'http://192.168.10.12:8080:80',
      '192.168.10.12:8080:80',
      '192.168.10.12:8000-8010',
    ]) {
      expect(parseInlineCodeWebUrl(value), value).toBeNull()
    }
  })

  it('rejects embedded credentials including empty userinfo', () => {
    for (const value of [
      'http://user:pass@localhost:3000',
      'https://user:pass@example.com/app',
      'http://user@example.com',
      'http://:pass@example.com',
      'http://@localhost:3000',
      'http://:@localhost:3000',
      'https://trusted.com@evil.com',
      'user@localhost:3000',
      'user:pass@192.168.10.12:8080',
    ]) {
      expect(parseInlineCodeWebUrl(value), value).toBeNull()
    }
  })

  it('rejects non-HTTP(S) schemes, malformed URLs, shorthand IPs, quotes, and oversized spans', () => {
    for (const value of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'file:///etc/passwd',
      'file://localhost/tmp/a.txt',
      'data:text/html,<script>alert(1)</script>',
      'ws://localhost:3000',
      'wss://example.com/socket',
      'ssh://git@github.com',
      'ftp://example.com/file',
      'mailto:user@example.com',
      'http:localhost:3000',
      'https:example.com',
      'http:///localhost:3000',
      'http://',
      'https://',
      'http://:8080',
      'http://12345',
      'http://127.1',
      'http://0x7f000001',
      'http://0177.0.0.1',
      'http://192.168.10.12.',
      'http://%61.com',
      'http://example\u3002com',
      'http://example.com\u200b',
      'http://foo..bar',
      'http://-foo.com',
      'http://foo-.com',
      '"http://localhost:3000"',
      "'http://192.168.10.12'",
      '`http://localhost:3000`',
      `https://example.com/${'a'.repeat(8_200)}`,
    ]) {
      expect(parseInlineCodeWebUrl(value), value).toBeNull()
    }
  })
})
