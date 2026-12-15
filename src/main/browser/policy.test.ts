import { describe, expect, it } from 'vitest'
import { isForbiddenRequest, isLocalAddress, isLocalHost } from './policy'

describe('BrowserPolicy loopback and blocked service port guard', () => {
  const SERVICE_PORT = 41234
  const EXTRA_PORT = 41235

  it('blocks local files and internal kettu schemes case-insensitively', () => {
    expect(isForbiddenRequest('file:///etc/passwd', null)).toBe(true)
    expect(isForbiddenRequest('FILE:///etc/passwd', null)).toBe(true)
    expect(isForbiddenRequest('kettu-app://index.html', null)).toBe(true)
    expect(isForbiddenRequest('KETTU-artifact://page', null)).toBe(true)
  })

  it('blocks service and extra MCP ports across all loopback and unspecified host aliases', () => {
    const blockedHosts = [
      '127.0.0.1',
      'localhost',
      'LOCALHOST',
      'a.localhost',
      'a.b.localhost',
      'localhost.',
      'a.localhost.',
      '0.0.0.0',
      '0',
      '0.0.0.1',
      '127.0.0.2',
      '127.1',
      '0177.0.0.1',
      '0x7f000001',
      '2130706433',
      '[::1]',
      '[0:0:0:0:0:0:0:1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '[::ffff:127.0.0.2]',
      '[::]',
      '[::0]',
      '[0:0:0:0:0:0:0:0]',
      '[::ffff:0.0.0.0]',
      'app.test',
      'app.test.',
    ]

    for (const host of blockedHosts) {
      expect(
        isForbiddenRequest(`http://${host}:${SERVICE_PORT}/mcp`, SERVICE_PORT, [EXTRA_PORT]),
        `http://${host}:${SERVICE_PORT}`,
      ).toBe(true)
      expect(
        isForbiddenRequest(`https://${host}:${SERVICE_PORT}/mcp`, SERVICE_PORT, [EXTRA_PORT]),
        `https://${host}:${SERVICE_PORT}`,
      ).toBe(true)
      expect(
        isForbiddenRequest(`ws://${host}:${EXTRA_PORT}/ws`, SERVICE_PORT, [EXTRA_PORT]),
        `ws://${host}:${EXTRA_PORT}`,
      ).toBe(true)
      expect(
        isForbiddenRequest(`http://${host}:${EXTRA_PORT}/mcp`, null, [EXTRA_PORT]),
        `extra-only http://${host}:${EXTRA_PORT}`,
      ).toBe(true)
    }
  })

  it('normalizes implicit and explicit default ports for http, https, ws, and wss', () => {
    expect(isForbiddenRequest('http://127.0.0.1/mcp', 80)).toBe(true)
    expect(isForbiddenRequest('http://127.0.0.1:80/mcp', 80)).toBe(true)
    expect(isForbiddenRequest('http://a.localhost./mcp', 80)).toBe(true)
    expect(isForbiddenRequest('http://[::ffff:127.0.0.1]:80/mcp', null, [80])).toBe(true)
    expect(isForbiddenRequest('ws://localhost/mcp', 80)).toBe(true)

    expect(isForbiddenRequest('https://[::1]/mcp', 443)).toBe(true)
    expect(isForbiddenRequest('https://[::1]:443/mcp', 443)).toBe(true)
    expect(isForbiddenRequest('wss://0.0.0.0/mcp', null, [443])).toBe(true)

    // Default port 80 does not collide with non-80 service ports.
    expect(isForbiddenRequest('http://127.0.0.1/mcp', SERVICE_PORT)).toBe(false)
    expect(isForbiddenRequest('https://localhost/mcp', SERVICE_PORT)).toBe(false)
  })

  it('permits non-blocked loopback ports and external hosts even on the same port', () => {
    const allowedUrls = [
      'http://127.0.0.1:3000/',
      'http://localhost:5173/',
      'http://a.localhost:3000/',
      'http://[::1]:3000/',
      'http://[::ffff:127.0.0.1]:3000/',
      `https://example.com:${SERVICE_PORT}/`,
      `http://192.168.1.20:${SERVICE_PORT}/`,
      `http://10.0.0.5:${EXTRA_PORT}/`,
      `http://8.8.8.8:${SERVICE_PORT}/`,
      `https://localhost.example.com:${SERVICE_PORT}/`,
      `https://notlocalhost:${SERVICE_PORT}/`,
    ]

    for (const url of allowedUrls) {
      expect(isForbiddenRequest(url, SERVICE_PORT, [EXTRA_PORT]), url).toBe(false)
    }
  })

  it('shares canonical local-host classification across isLocalHost and isLocalAddress', () => {
    for (const host of [
      'localhost',
      'localhost.',
      'a.localhost',
      '127.0.0.1',
      '127.0.0.2',
      '127.1',
      '0.0.0.0',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '[::ffff:7f00:1]',
      '::',
      'app.test',
      'app.test.',
    ]) {
      expect(isLocalHost(host), host).toBe(true)
    }

    for (const host of [
      'example.com',
      '192.168.1.1',
      '8.8.8.8',
      'localhost.example.com',
      '.test',
      'test',
    ]) {
      expect(isLocalHost(host), host).toBe(false)
    }

    expect(isLocalAddress(new URL('http://a.localhost.:3000/'))).toBe(true)
    expect(isLocalAddress(new URL('http://[::ffff:127.0.0.1]:3000/'))).toBe(true)
    expect(isLocalAddress(new URL('https://example.com/'))).toBe(false)
  })
})
