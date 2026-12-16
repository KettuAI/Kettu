import { mkdtempSync, rmSync } from 'node:fs'
import os, { type NetworkInterfaceInfo } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import { HostClient, networkPrint } from './client'
import { HostStore } from './hosts'

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:11:22:33:44:55',
    internal,
    cidr: `${address}/24`,
  }
}

function v6(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:11:22:33:44:55',
    internal,
    scopeid: 0,
    cidr: `${address}/64`,
  }
}

describe('networkPrint (#6520)', () => {
  it('excludes link-local addresses and volatile macOS p2p/internal interfaces while preserving routable utun VPNs', () => {
    const result = networkPrint({
      lo0: [v4('127.0.0.1', true), v6('::1', true)],
      en0: [
        v4('192.168.1.42'),
        v4('169.254.12.34'),
        v6('fe80::1234:5678:9abc:def0'),
        v6('FE9F::1'),
        v6('febf::2'),
        v6('::ffff:169.254.9.8'),
        v6('2001:db8::42'),
      ],
      awdl0: [v6('fe80::aaaa:bbbb'), v4('10.10.10.1')],
      llw0: [v6('fe80::cccc:dddd'), v4('10.10.10.2')],
      anpi0: [v6('fe80::eeee:ffff'), v4('10.10.10.3')],
      anpi1: [v6('fd00::1234')],
      // Link-local-only system tunnel (e.g. Apple/IPSec noise) must drop cleanly.
      utun0: [v6('fe80::1:2:3:4')],
      utun1: [v4('169.254.88.99')],
      // Routable VPN tunnels on utun* MUST be preserved!
      utun4: [v4('100.100.1.2'), v6('fd7a:115c:a1e0::1'), v6('fe80::4')], // Tailscale
      utun5: [v4('10.66.66.2'), v6('2001:db8:1234::2')], // WireGuard
      utun6: [v4('198.18.0.1')], // Clash/Surge TUN
    })

    expect(result.split('\n')).toEqual([
      'en0 192.168.1.42',
      'en0 2001:db8::42',
      'utun4 100.100.1.2',
      'utun4 fd7a:115c:a1e0::1',
      'utun5 10.66.66.2',
      'utun5 2001:db8:1234::2',
      'utun6 198.18.0.1',
    ])
  })

  it('ignores flapping awdl/llw/anpi/link-local addresses in HostClient polling but triggers on routable utun VPN changes', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-network-print-'))
    let client: HostClient | null = null
    try {
      const logs: string[] = []
      let currentInterfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
        en0: [v4('192.168.1.10'), v6('fe80::1')],
        awdl0: [v6('fe80::1111')],
        utun0: [v6('fe80::2222')],
      }

      client = new HostClient({
        key: await generateKeyPair(),
        hosts: await HostStore.load(dir, () => {}),
        client: { kind: 'desktop', version: '0.1.78', platform: 'darwin' },
        name: () => 'Test Mac',
        changed: () => {},
        pairing: () => {},
        log: (_level, message) => logs.push(message),
        networkCheckMs: 5_000,
        networkInterfaces: () => currentInterfaces,
      })
      client.start()

      // Volatile link-local and macOS P2P/internal churn must NOT trigger a network change.
      currentInterfaces = {
        en0: [v4('192.168.1.10'), v6('fe80::9999'), v4('169.254.1.2')],
        awdl0: [v6('fe80::aaaa')],
        llw0: [v6('fe80::bbbb')],
        anpi0: [v6('fe80::cccc')],
        utun0: [v6('fe80::dddd')],
        utun2: [v6('fe80::eeee')],
      }
      await vi.advanceTimersByTimeAsync(5_000)
      expect(logs.filter((line) => line.includes('The network changed'))).toHaveLength(0)

      // Bringing up a routable utun VPN (Tailscale / WireGuard / TUN) MUST trigger a network change.
      currentInterfaces = {
        ...currentInterfaces,
        utun4: [v4('100.100.1.2'), v6('fd7a:115c:a1e0::1'), v6('fe80::4')],
      }
      await vi.advanceTimersByTimeAsync(5_000)
      expect(logs.filter((line) => line.includes('The network changed'))).toHaveLength(1)

      // Tearing down the VPN tunnel MUST also trigger a network change.
      currentInterfaces = {
        en0: [v4('192.168.1.10'), v6('fe80::abcd')],
      }
      await vi.advanceTimersByTimeAsync(5_000)
      expect(logs.filter((line) => line.includes('The network changed'))).toHaveLength(2)
    } finally {
      await client?.stop()
      rmSync(dir, { recursive: true, force: true })
      vi.useRealTimers()
    }
  })
})

afterEach(() => {
  vi.useRealTimers()
})
