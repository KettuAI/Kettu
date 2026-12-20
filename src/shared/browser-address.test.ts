import { describe, expect, it } from 'vitest'
import {
  ERR_SSL_PROTOCOL_ERROR_CODE,
  defaultsToHttpHost,
  httpFallbackUrlForSslError,
  isCertErrorDescription,
  isLocalBrowserHost,
  isPrivateOrLocalIpHost,
  normalizeBrowserAddress,
} from './browser-address'

describe('normalizeBrowserAddress & private/LAN IP classification (#3536)', () => {
  it('defaults bare private, LAN, CGNAT, loopback, and link-local IPv4 addresses to http://', () => {
    const cases: [string, string][] = [
      // 10.0.0.0/8
      ['10.0.0.1', 'http://10.0.0.1/'],
      ['10.255.255.254:8080/admin?tab=1#top', 'http://10.255.255.254:8080/admin?tab=1#top'],
      // 172.16.0.0/12
      ['172.16.0.1', 'http://172.16.0.1/'],
      ['172.24.10.5:3000/api', 'http://172.24.10.5:3000/api'],
      ['172.31.255.254:9000', 'http://172.31.255.254:9000/'],
      // 192.168.0.0/16
      ['192.168.0.1', 'http://192.168.0.1/'],
      ['192.168.1.100:8080/dashboard', 'http://192.168.1.100:8080/dashboard'],
      ['192.168.255.254/status?ok=1', 'http://192.168.255.254/status?ok=1'],
      // 100.64.0.0/10 (CGNAT)
      ['100.64.0.1', 'http://100.64.0.1/'],
      ['100.100.100.100:8080/tailscale', 'http://100.100.100.100:8080/tailscale'],
      ['100.127.255.254', 'http://100.127.255.254/'],
      // 127.0.0.0/8 (loopback)
      ['127.0.0.1', 'http://127.0.0.1/'],
      ['127.0.0.2:5173/app', 'http://127.0.0.2:5173/app'],
      ['127.255.255.254', 'http://127.255.255.254/'],
      // 169.254.0.0/16 (link-local)
      ['169.254.1.1', 'http://169.254.1.1/'],
      ['169.254.169.254:8080/latest', 'http://169.254.169.254:8080/latest'],
    ]

    for (const [input, expected] of cases) {
      expect(normalizeBrowserAddress(input), input).toBe(expected)
    }
  })

  it('defaults bare private, link-local, and loopback IPv6 addresses to http://', () => {
    const cases: [string, string][] = [
      // fc00::/7 (Unique Local Address)
      ['[fc00::1]', 'http://[fc00::1]/'],
      ['[fc00::1]:8080/app?x=1', 'http://[fc00::1]:8080/app?x=1'],
      ['[fd12:3456:789a::1]:3000/status', 'http://[fd12:3456:789a::1]:3000/status'],
      ['fc00::1', 'http://[fc00::1]/'],
      ['fd12:3456::1/admin', 'http://[fd12:3456::1]/admin'],
      // fe80::/10 (Link-Local)
      ['[fe80::1]', 'http://[fe80::1]/'],
      ['[fe80::1]:8080/ui', 'http://[fe80::1]:8080/ui'],
      ['[febf::1]/info', 'http://[febf::1]/info'],
      ['fe80::1', 'http://[fe80::1]/'],
      // ::1 (loopback)
      ['[::1]', 'http://[::1]/'],
      ['[::1]:3000/test', 'http://[::1]:3000/test'],
      ['::1', 'http://[::1]/'],
      // IPv4-mapped IPv6 private LAN
      ['[::ffff:192.168.1.10]:8080/app', 'http://[::ffff:c0a8:10a]:8080/app'],
      ['[::ffff:10.0.0.5]', 'http://[::ffff:a00:5]/'],
    ]

    for (const [input, expected] of cases) {
      expect(normalizeBrowserAddress(input), input).toBe(expected)
    }
  })

  it('keeps local developer hostnames defaulting to http://', () => {
    expect(normalizeBrowserAddress('localhost')).toBe('http://localhost/')
    expect(normalizeBrowserAddress('localhost:3000/docs')).toBe('http://localhost:3000/docs')
    expect(normalizeBrowserAddress('app.localhost:5173')).toBe('http://app.localhost:5173/')
    expect(normalizeBrowserAddress('myapp.test/login')).toBe('http://myapp.test/login')
    expect(isLocalBrowserHost('localhost')).toBe(true)
    expect(isLocalBrowserHost('127.0.0.1')).toBe(true)
    expect(isLocalBrowserHost('[::1]')).toBe(true)
    expect(isLocalBrowserHost('192.168.1.1')).toBe(false)
    expect(isLocalBrowserHost('10.0.0.1')).toBe(false)
  })

  it('keeps public IPs and domain names defaulting to https://', () => {
    const cases: [string, string][] = [
      // Public IPv4 and range boundary checks
      ['8.8.8.8', 'https://8.8.8.8/'],
      ['1.1.1.1:8443/dns-query', 'https://1.1.1.1:8443/dns-query'],
      ['93.184.216.34/page', 'https://93.184.216.34/page'],
      ['11.0.0.1', 'https://11.0.0.1/'],
      ['172.15.255.255', 'https://172.15.255.255/'],
      ['172.32.0.1:8080', 'https://172.32.0.1:8080/'],
      ['192.167.1.1', 'https://192.167.1.1/'],
      ['192.169.1.1', 'https://192.169.1.1/'],
      ['100.63.255.255', 'https://100.63.255.255/'],
      ['100.128.0.1', 'https://100.128.0.1/'],
      ['169.253.1.1', 'https://169.253.1.1/'],
      ['169.255.1.1', 'https://169.255.1.1/'],
      // Public IPv6
      ['[2001:4860:4860::8888]', 'https://[2001:4860:4860::8888]/'],
      ['[2606:4700:4700::1111]:8443/dns', 'https://[2606:4700:4700::1111]:8443/dns'],
      ['2001:4860:4860::8888', 'https://[2001:4860:4860::8888]/'],
      ['[::ffff:8.8.8.8]', 'https://[::ffff:808:808]/'],
      // Domains (including numeric-looking labels and non-.test private suffixes)
      ['example.com', 'https://example.com/'],
      ['api.example.com:8443/v1', 'https://api.example.com:8443/v1'],
      ['10.com', 'https://10.com/'],
      ['192.168.com', 'https://192.168.com/'],
      ['router.lan', 'https://router.lan/'],
      ['printer.local', 'https://printer.local/'],
    ]

    for (const [input, expected] of cases) {
      expect(normalizeBrowserAddress(input), input).toBe(expected)
    }

    expect(isPrivateOrLocalIpHost('8.8.8.8')).toBe(false)
    expect(isPrivateOrLocalIpHost('2001:4860:4860::8888')).toBe(false)
    expect(isPrivateOrLocalIpHost('example.com')).toBe(false)
    expect(isPrivateOrLocalIpHost('localhost')).toBe(false)
    expect(defaultsToHttpHost('192.168.1.1')).toBe(true)
    expect(defaultsToHttpHost('8.8.8.8')).toBe(false)
    expect(defaultsToHttpHost('example.com')).toBe(false)
  })

  it('preserves explicit https:// and http:// schemes and rejects disallowed schemes', () => {
    expect(normalizeBrowserAddress('https://192.168.1.1')).toBe('https://192.168.1.1/')
    expect(normalizeBrowserAddress('https://192.168.1.1:8443/login?next=%2F')).toBe(
      'https://192.168.1.1:8443/login?next=%2F',
    )
    expect(normalizeBrowserAddress('https://[fc00::1]:8443/app')).toBe('https://[fc00::1]:8443/app')
    expect(normalizeBrowserAddress('https://127.0.0.1:3000/')).toBe('https://127.0.0.1:3000/')
    expect(normalizeBrowserAddress('http://8.8.8.8:8080/')).toBe('http://8.8.8.8:8080/')
    expect(normalizeBrowserAddress('http://example.com/docs')).toBe('http://example.com/docs')

    for (const rejected of [
      '',
      '   ',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hi',
      'blob:https://example.com/1',
      'chrome://settings',
      'chrome-extension://abc/index.html',
      'devtools://devtools/bundled/inspector.html',
      'view-source:https://example.com',
      'about:blank',
      'kettu-app://index.html',
      'ftp://192.168.1.1/file',
    ]) {
      expect(normalizeBrowserAddress(rejected), rejected).toBeNull()
    }
  })

  it('offers http:// fallback only for ERR_SSL_PROTOCOL_ERROR on explicit https:// private/local IPs', () => {
    expect(
      httpFallbackUrlForSslError(
        'https://192.168.1.50:8080/app?tab=1#top',
        'ERR_SSL_PROTOCOL_ERROR',
      ),
    ).toBe('http://192.168.1.50:8080/app?tab=1#top')
    expect(
      httpFallbackUrlForSslError('https://10.0.0.5/status', 'net::ERR_SSL_PROTOCOL_ERROR'),
    ).toBe('http://10.0.0.5/status')
    expect(
      httpFallbackUrlForSslError(
        'https://[fc00::1]:8080/ui',
        'UNKNOWN',
        ERR_SSL_PROTOCOL_ERROR_CODE,
      ),
    ).toBe('http://[fc00::1]:8080/ui')
    expect(httpFallbackUrlForSslError('https://100.64.1.2:9000/', 'ERR_SSL_PROTOCOL_ERROR')).toBe(
      'http://100.64.1.2:9000/',
    )
    expect(httpFallbackUrlForSslError('https://127.0.0.1:3000/', 'ERR_SSL_PROTOCOL_ERROR')).toBe(
      'http://127.0.0.1:3000/',
    )

    // Never offer HTTP downgrade for public IPs, domains, non-HTTPS URLs, or other error codes.
    expect(httpFallbackUrlForSslError('https://8.8.8.8:8443/', 'ERR_SSL_PROTOCOL_ERROR')).toBeNull()
    expect(
      httpFallbackUrlForSslError('https://[2001:4860:4860::8888]/', 'ERR_SSL_PROTOCOL_ERROR'),
    ).toBeNull()
    expect(httpFallbackUrlForSslError('https://example.com/', 'ERR_SSL_PROTOCOL_ERROR')).toBeNull()
    expect(
      httpFallbackUrlForSslError('https://intranet.local/', 'ERR_SSL_PROTOCOL_ERROR'),
    ).toBeNull()
    expect(
      httpFallbackUrlForSslError('http://192.168.1.50:8080/', 'ERR_SSL_PROTOCOL_ERROR'),
    ).toBeNull()
    expect(
      httpFallbackUrlForSslError('https://192.168.1.50:8443/', 'ERR_CERT_AUTHORITY_INVALID', -202),
    ).toBeNull()
    expect(
      httpFallbackUrlForSslError('https://192.168.1.50:8080/', 'ERR_CONNECTION_REFUSED', -102),
    ).toBeNull()
  })

  it('classifies Chromium certificate error descriptions and codes', () => {
    expect(isCertErrorDescription('ERR_CERT_AUTHORITY_INVALID')).toBe(true)
    expect(isCertErrorDescription('net::ERR_CERT_COMMON_NAME_INVALID')).toBe(true)
    expect(isCertErrorDescription('ERR_CERT_DATE_INVALID', -201)).toBe(true)
    expect(isCertErrorDescription('UNKNOWN', -202)).toBe(true)
    expect(isCertErrorDescription('ERR_SSL_PROTOCOL_ERROR', -107)).toBe(false)
    expect(isCertErrorDescription('ERR_CONNECTION_REFUSED', -102)).toBe(false)
  })

  it('preserves the current page scheme on unedited Enter and same-host or path-only edits (#7182)', () => {
    const current = 'https://localhost:8443/a'

    // Unedited submit keeps the current full URL and scheme.
    expect(normalizeBrowserAddress('localhost:8443/a', current)).toBe('https://localhost:8443/a')
    expect(normalizeBrowserAddress('  localhost:8443/a  ', current)).toBe(
      'https://localhost:8443/a',
    )

    // Path, query, and fragment edits on the same host & port inherit https://.
    expect(normalizeBrowserAddress('localhost:8443/b', current)).toBe('https://localhost:8443/b')
    expect(normalizeBrowserAddress('LOCALHOST:8443/b?x=1#top', current)).toBe(
      'https://localhost:8443/b?x=1#top',
    )
    expect(normalizeBrowserAddress('localhost:8443?tab=2', current)).toBe(
      'https://localhost:8443/?tab=2',
    )
    expect(normalizeBrowserAddress('localhost:8443#sec', current)).toBe(
      'https://localhost:8443/#sec',
    )
    expect(normalizeBrowserAddress('localhost:8443', current)).toBe('https://localhost:8443/')

    // Root-relative path-only input inherits scheme, host, and port without allowing host confusion.
    expect(normalizeBrowserAddress('/b', current)).toBe('https://localhost:8443/b')
    expect(normalizeBrowserAddress('/b?x=1#sec', current)).toBe('https://localhost:8443/b?x=1#sec')
    expect(normalizeBrowserAddress('/\\evil.com', current)).not.toBe('http://evil.com/')

    // Explicit scheme always overrides, and changing host or port uses default scheme rules.
    expect(normalizeBrowserAddress('http://localhost:8443/a', current)).toBe(
      'http://localhost:8443/a',
    )
    expect(normalizeBrowserAddress('https://localhost:3000/b', 'http://localhost:3000/a')).toBe(
      'https://localhost:3000/b',
    )
    expect(normalizeBrowserAddress('localhost:3000/b', current)).toBe('http://localhost:3000/b')
    expect(normalizeBrowserAddress('127.0.0.1:8443/b', current)).toBe('http://127.0.0.1:8443/b')
    expect(normalizeBrowserAddress('example.com/b', current)).toBe('https://example.com/b')

    // Local HTTPS on default port 443, private LAN HTTPS, IPv6 loopback HTTPS, and public HTTP.
    expect(normalizeBrowserAddress('localhost/b', 'https://localhost/a')).toBe(
      'https://localhost/b',
    )
    expect(normalizeBrowserAddress('localhost:443/b', 'https://localhost/a')).toBe(
      'https://localhost/b',
    )
    expect(normalizeBrowserAddress('localhost:80/b', 'https://localhost/a')).toBe(
      'http://localhost/b',
    )
    expect(normalizeBrowserAddress('192.168.1.50:8443/logs', 'https://192.168.1.50:8443/app')).toBe(
      'https://192.168.1.50:8443/logs',
    )
    expect(normalizeBrowserAddress('[::1]:8443/b', 'https://[::1]:8443/a')).toBe(
      'https://[::1]:8443/b',
    )
    expect(normalizeBrowserAddress('example.com/a', 'http://example.com/a')).toBe(
      'http://example.com/a',
    )
    expect(normalizeBrowserAddress('example.com/b', 'http://example.com/a')).toBe(
      'http://example.com/b',
    )
    expect(normalizeBrowserAddress('other.com/b', 'http://example.com/a')).toBe(
      'https://other.com/b',
    )

    // Disallowed schemes remain refused even when a current page URL is present.
    expect(normalizeBrowserAddress('javascript:alert(1)', current)).toBeNull()
    expect(normalizeBrowserAddress('file:///etc/passwd', current)).toBeNull()
    expect(normalizeBrowserAddress('ftp://localhost:8443/a', current)).toBeNull()
  })
})
