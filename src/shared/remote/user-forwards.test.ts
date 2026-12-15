import { describe, expect, it } from 'vitest'
import {
  isLoopbackForwardHost,
  isLoopbackHost,
  isValidForwardHost,
  parseUserForwardMeta,
} from './user-forwards'

describe('user forward target validation and LAN/loopback boundaries', () => {
  it('keeps strict literal loopback check when allowLan is disabled', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(false)
    expect(isLoopbackHost('127.0.0.2')).toBe(false)

    for (const host of [
      'localhost',
      'a.localhost',
      'localhost.',
      '127.0.0.2',
      '127.1',
      '::ffff:127.0.0.1',
      '0:0:0:0:0:0:0:1',
      '192.168.1.50',
      '10.0.0.5',
      'fd00::1',
      '0.0.0.0',
      '::',
      '169.254.169.254',
      '8.8.8.8',
    ]) {
      expect(parseUserForwardMeta({ host, port: 3000 }), host).toMatchObject({
        ok: false,
        code: 'forbidden',
      })
    }
  })

  it('canonicalizes loopback aliases and identifies them via isLoopbackForwardHost when allowLan is enabled', () => {
    const cases: Array<[string, string]> = [
      ['127.0.0.1', '127.0.0.1'],
      ['::1', '::1'],
      ['127.0.0.2', '127.0.0.2'],
      ['127.1', '127.0.0.1'],
      ['0177.0.0.1', '127.0.0.1'],
      ['0x7f000001', '127.0.0.1'],
      ['2130706433', '127.0.0.1'],
      ['::ffff:127.0.0.1', '127.0.0.1'],
      ['::ffff:7f00:1', '127.0.0.1'],
      ['0:0:0:0:0:0:0:1', '::1'],
      ['localhost', 'localhost'],
      ['localhost.', 'localhost.'],
      ['sub.localhost', 'sub.localhost'],
    ]

    for (const [raw, expectedHost] of cases) {
      expect(isLoopbackForwardHost(raw), raw).toBe(true)
      expect(isValidForwardHost(raw), raw).toBe(true)
      expect(parseUserForwardMeta({ host: raw, port: 3000 }, { allowLan: true }), raw).toEqual({
        ok: true,
        target: { host: expectedHost, port: 3000 },
      })
    }
  })

  it('allows only RFC1918 / ULA private LAN IPs and hostnames when allowLan is enabled', () => {
    const allowed: Array<[string, string]> = [
      ['10.0.0.5', '10.0.0.5'],
      ['10.1', '10.0.0.1'],
      ['172.16.0.10', '172.16.0.10'],
      ['172.31.255.254', '172.31.255.254'],
      ['192.168.1.50', '192.168.1.50'],
      ['::ffff:192.168.1.50', '192.168.1.50'],
      ['fc00::1', 'fc00::1'],
      ['fd12:3456:789a::1', 'fd12:3456:789a::1'],
      ['nas.local', 'nas.local'],
      ['db.lan', 'db.lan'],
    ]

    for (const [raw, expectedHost] of allowed) {
      expect(isLoopbackForwardHost(raw), raw).toBe(false)
      expect(isValidForwardHost(raw), raw).toBe(true)
      expect(parseUserForwardMeta({ host: raw, port: 5432 }, { allowLan: true }), raw).toEqual({
        ok: true,
        target: { host: expectedHost, port: 5432 },
      })
    }
  })

  it('rejects cloud metadata, link-local, CGNAT, public IPs, and unspecified addresses under allowLan', () => {
    const forbiddenIps = [
      '169.254.169.254',
      '169.254.0.1',
      '2852039166',
      '0xa9fea9fe',
      '::ffff:169.254.169.254',
      'fe80::1',
      'febf::1',
      '100.64.0.1',
      '100.100.100.200',
      '::ffff:100.100.100.200',
      '8.8.8.8',
      '1.1.1.1',
      '93.184.216.34',
      '172.15.255.255',
      '172.32.0.1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
      '::127.0.0.1',
      '64:ff9b::127.0.0.1',
      'ff02::1',
    ]

    for (const host of forbiddenIps) {
      expect(isValidForwardHost(host), host).toBe(false)
      expect(parseUserForwardMeta({ host, port: 80 }, { allowLan: true }), host).toMatchObject({
        ok: false,
        code: 'forbidden',
      })
    }

    const invalidHosts = [
      '0.0.0.0',
      '0',
      '0.0',
      '0.0.0.1',
      '::',
      '::0',
      '[::]',
      '0:0:0:0:0:0:0:0',
      '::ffff:0.0.0.0',
      '::ffff:0:0',
      '[::1]',
      'fe80::1%en0',
      '127.0.0.256',
      '08.0.0.1',
      ' 127.0.0.1',
      'http://127.0.0.1',
    ]

    for (const host of invalidHosts) {
      expect(isValidForwardHost(host), host).toBe(false)
      expect(parseUserForwardMeta({ host, port: 80 }, { allowLan: true }), host).toMatchObject({
        ok: false,
        code: 'invalid_params',
      })
    }
  })
})
