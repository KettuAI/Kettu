import { describe, expect, it } from 'vitest'
import {
  classifyHost,
  isLoopbackHostLike,
  isLoopbackOrUnspecifiedHost,
  isPrivateNetworkHost,
} from './network-host'

describe('classifyHost canonical IP and loopback alias classification', () => {
  it('classifies all loopback IPv4, IPv6, IPv4-mapped, shorthand, and localhost forms', () => {
    const loopbackCases = [
      ['127.0.0.1', '127.0.0.1', 4],
      ['127.0.0.2', '127.0.0.2', 4],
      ['127.255.255.254', '127.255.255.254', 4],
      ['127.1', '127.0.0.1', 4],
      ['127.0.1', '127.0.0.1', 4],
      ['0177.0.0.1', '127.0.0.1', 4],
      ['0x7f.0.0.1', '127.0.0.1', 4],
      ['0x7f000001', '127.0.0.1', 4],
      ['2130706433', '127.0.0.1', 4],
      ['127.0.0.1.', '127.0.0.1', 4],
      ['::1', '::1', 6],
      ['[::1]', '::1', 6],
      ['0:0:0:0:0:0:0:1', '::1', 6],
      ['[0:0:0:0:0:0:0:1]', '::1', 6],
      ['0000:0000:0000:0000:0000:0000:0000:0001', '::1', 6],
      ['::1%lo0', '::1', 6],
      ['::ffff:127.0.0.1', '127.0.0.1', 4],
      ['[::ffff:127.0.0.1]', '127.0.0.1', 4],
      ['::ffff:127.0.0.2', '127.0.0.2', 4],
      ['::ffff:7f00:1', '127.0.0.1', 4],
      ['[::ffff:7f00:1]', '127.0.0.1', 4],
      ['0:0:0:0:0:ffff:7f00:0001', '127.0.0.1', 4],
      ['localhost', null, null],
      ['LOCALHOST', null, null],
      ['localhost.', null, null],
      ['a.localhost', null, null],
      ['a.b.localhost.', null, null],
    ] as const

    for (const [input, canonicalIp, family] of loopbackCases) {
      const result = classifyHost(input)
      expect(result.kind, input).toBe('loopback')
      expect(result.canonicalIp, input).toBe(canonicalIp)
      expect(result.family, input).toBe(family)
      expect(isLoopbackHostLike(input), input).toBe(true)
      expect(isLoopbackOrUnspecifiedHost(input), input).toBe(true)
      expect(isPrivateNetworkHost(input), input).toBe(true)
    }
  })

  it('classifies all unspecified wildcard IPv4 and IPv6 representations', () => {
    const unspecifiedCases = [
      '0.0.0.0',
      '0',
      '0.0',
      '0.0.0',
      '0.0.0.1',
      '0x0',
      '::',
      '[::]',
      '::0',
      '[::0]',
      '0:0:0:0:0:0:0:0',
      '::ffff:0.0.0.0',
      '[::ffff:0:0]',
      '::ffff:0.0.0.1',
    ]

    for (const input of unspecifiedCases) {
      expect(classifyHost(input).kind, input).toBe('unspecified')
      expect(isLoopbackHostLike(input), input).toBe(false)
      expect(isLoopbackOrUnspecifiedHost(input), input).toBe(true)
      expect(isPrivateNetworkHost(input), input).toBe(true)
    }
  })

  it('distinguishes RFC1918 and ULA LAN addresses from link-local metadata, CGNAT, and public IPs', () => {
    for (const lan of [
      '10.0.0.1',
      '10.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.0.1',
      '192.168.1.50',
      '::ffff:192.168.1.50',
      '::ffff:10.0.0.5',
      'fc00::1',
      'fd12:3456:789a::1',
      'FD00:0000:0000::0001',
    ]) {
      expect(classifyHost(lan).kind, lan).toBe('private-lan')
      expect(isPrivateNetworkHost(lan), lan).toBe(true)
      expect(isLoopbackOrUnspecifiedHost(lan), lan).toBe(false)
    }

    for (const linkLocal of [
      '169.254.169.254',
      '169.254.0.1',
      '2852039166',
      '0xa9fea9fe',
      '::ffff:169.254.169.254',
      'fe80::1',
      'fe80::1%en0',
      'febf::1',
    ]) {
      expect(classifyHost(linkLocal).kind, linkLocal).toBe('link-local')
      expect(isPrivateNetworkHost(linkLocal), linkLocal).toBe(true)
    }

    for (const cgnat of ['100.64.0.1', '100.100.100.200', '::ffff:100.100.100.200']) {
      expect(classifyHost(cgnat).kind, cgnat).toBe('cgnat')
      expect(isPrivateNetworkHost(cgnat), cgnat).toBe(true)
    }

    for (const pub of [
      '8.8.8.8',
      '1.1.1.1',
      '172.15.255.255',
      '172.32.0.1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
    ]) {
      expect(classifyHost(pub).kind, pub).toBe('public')
      expect(isPrivateNetworkHost(pub), pub).toBe(false)
    }

    for (const host of ['example.com', 'nas.local', 'localhost.example.com', 'notlocalhost']) {
      expect(classifyHost(host).kind, host).toBe('hostname')
      expect(isPrivateNetworkHost(host), host).toBe(false)
    }
  })

  it('flags deprecated IPv4-compatible/SIIT/NAT64 embeddings and rejects malformed inputs safely', () => {
    expect(classifyHost('::127.0.0.1')).toMatchObject({
      kind: 'loopback',
      nonStandardIpv4Embedding: true,
    })
    expect(classifyHost('64:ff9b::169.254.169.254')).toMatchObject({
      kind: 'special',
      nonStandardIpv4Embedding: true,
    })
    expect(isPrivateNetworkHost('::192.168.1.1')).toBe(true)

    for (const bad of [
      '',
      ' 127.0.0.1',
      '127.0.0.256',
      '08.0.0.1',
      '0x100000000',
      '0x',
      '[127.0.0.1]',
      '[::1',
      ':::1',
      '1::2::3',
      'localhost..',
      'http://127.0.0.1',
      'fe80::1%',
    ]) {
      expect(classifyHost(bad).kind, bad).toBe('invalid')
      expect(isPrivateNetworkHost(bad), bad).toBe(false)
      expect(isLoopbackOrUnspecifiedHost(bad), bad).toBe(false)
    }
  })
})
