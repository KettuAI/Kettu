// Unit tests for daemon multi-relay CLI argument parsing and multi-own-relay NO_PROXY bypass (#5930).

import { describe, expect, it } from 'vitest'
import { RELAY_LINKS_ENV, RELAY_MODE_ENV } from '@shared/remote/own-relay'
import { applyProxy } from '../agent-host/shell-env'
import { HELP, parseCommand } from './args'
import { ownRelayBypassUrls } from './proxy'
import { buildProxyReport, formatProxyReport } from './proxy-cli'
import { relayRows } from './report'

describe('daemon multi-relay CLI argument parsing (#5930)', () => {
  it('parses legacy and new relay subcommands cleanly', () => {
    expect(parseCommand(['relay'])).toEqual({ kind: 'relay' })
    expect(parseCommand(['relay', 'status'])).toEqual({ kind: 'relay' })
    expect(parseCommand(['relay', 'list'])).toEqual({ kind: 'relay-list' })
    expect(
      parseCommand(['relay', 'use', 'https://a.example.com#key=krk_1234567890123456']),
    ).toEqual({
      kind: 'relay-use',
      link: 'https://a.example.com#key=krk_1234567890123456',
    })
    expect(
      parseCommand(['relay', 'add', 'https://a.example.com#key=krk_1234567890123456']),
    ).toEqual({
      kind: 'relay-add',
      link: 'https://a.example.com#key=krk_1234567890123456',
    })
    expect(
      parseCommand([
        'relay',
        'add',
        'https://a.example.com#key=krk_1234567890123456',
        '--name',
        'Home Lab',
      ]),
    ).toEqual({
      kind: 'relay-add',
      link: 'https://a.example.com#key=krk_1234567890123456',
      name: 'Home Lab',
    })
    expect(
      parseCommand([
        'relay',
        'add',
        '--name=Office',
        'https://b.example.com#key=krk_1234567890123456',
      ]),
    ).toEqual({
      kind: 'relay-add',
      link: 'https://b.example.com#key=krk_1234567890123456',
      name: 'Office',
    })
    expect(parseCommand(['relay', 'remove', 'home'])).toEqual({
      kind: 'relay-remove',
      target: 'home',
    })
    expect(parseCommand(['relay', 'enable', 'official'])).toEqual({
      kind: 'relay-toggle',
      target: 'official',
      enabled: true,
    })
    expect(parseCommand(['relay', 'disable', 'community'])).toEqual({
      kind: 'relay-toggle',
      target: 'community',
      enabled: false,
    })
    expect(parseCommand(['relay', 'order', 'own:home', 'official', 'community'])).toEqual({
      kind: 'relay-order',
      targets: ['own:home', 'official', 'community'],
    })
    expect(parseCommand(['relay', 'mode', 'priority'])).toEqual({
      kind: 'relay-mode',
      mode: 'priority',
    })
    expect(parseCommand(['relay', 'mode', 'auto'])).toEqual({
      kind: 'relay-mode',
      mode: 'auto',
    })
    expect(parseCommand(['relay', 'kettu'])).toEqual({ kind: 'relay-set', official: true })
    expect(parseCommand(['relay', 'own', 'off'])).toEqual({ kind: 'relay-set', own: false })
    expect(parseCommand(['relay', 'off'])).toEqual({
      kind: 'relay-set',
      official: false,
      own: false,
    })
  })

  it('rejects missing or invalid relay arguments and documents new commands and env vars in HELP', () => {
    expect(parseCommand(['relay', 'add']).kind).toBe('usage')
    expect(parseCommand(['relay', 'add', '--name']).kind).toBe('usage')
    expect(parseCommand(['relay', 'remove']).kind).toBe('usage')
    expect(parseCommand(['relay', 'enable']).kind).toBe('usage')
    expect(parseCommand(['relay', 'disable']).kind).toBe('usage')
    expect(parseCommand(['relay', 'order']).kind).toBe('usage')
    expect(parseCommand(['relay', 'mode', 'fastest']).kind).toBe('usage')
    expect(parseCommand(['relay', 'list', 'extra']).kind).toBe('usage')

    expect(HELP).toContain('relay list')
    expect(HELP).toContain('relay add <link>')
    expect(HELP).toContain('relay remove <id|url>')
    expect(HELP).toContain('relay order <targets...>')
    expect(HELP).toContain('relay mode <priority|auto>')
    expect(HELP).toContain(RELAY_LINKS_ENV)
    expect(HELP).toContain(RELAY_MODE_ENV)
  })
})

describe('multi-own-relay NO_PROXY bypass (#5930)', () => {
  it('merges all enabled own-relay hosts into NO_PROXY and ProxyReport while excluding disabled entries', () => {
    const urls = ownRelayBypassUrls({
      remote: {
        ownRelayEnabled: true,
        ownRelay: { url: 'https://a.internal:4443', pin: null },
        ownRelays: [
          { id: 'a', name: null, url: 'https://a.internal:4443', pin: null, enabled: true },
          { id: 'b', name: null, url: 'https://10.20.30.40:8443', pin: null, enabled: true },
          { id: 'c', name: null, url: 'https://disabled.internal', pin: null, enabled: false },
        ],
        relayOrder: ['own:b', 'official', 'own:a', 'own:c', 'community'],
      },
    })
    expect(urls).toEqual(['https://10.20.30.40:8443', 'https://a.internal:4443'])

    const env = applyProxy(
      { PATH: '/usr/bin' },
      { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '.corp.local' },
      'linux',
      { ownRelayUrls: urls },
    )
    expect(env.NO_PROXY).toBe('.corp.local,localhost,127.0.0.1,::1,10.20.30.40,a.internal')

    const report = buildProxyReport(
      { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '.corp.local' },
      { PATH: '/usr/bin' },
      urls,
      true,
      'linux',
    )
    expect(report.ownRelayHost).toBe('10.20.30.40')
    expect(report.ownRelayHosts).toEqual(['10.20.30.40', 'a.internal'])
    const text = formatProxyReport(report, 'status')
    expect(text).toContain('10.20.30.40, a.internal')
  })
})

describe('relayRows (#14127)', () => {
  it('lists enabled own relays and omits disabled ones across states', () => {
    const o = { url: 'https://r', pinned: true, version: '1', rtt: 1, web: false, keyEnd: null }
    const c = { state: 'retrying' as const, error: 'unreachable' as const }
    const off = relayRows({ state: 'off', ownRelays: [o, { ...o, enabled: false }] })
    expect(off).toEqual([
      ['Self-hosted relay', 'https://r, connected, 1 ms, relay 1, certificate pinned'],
    ])
    const so = relayRows({ state: 'signed_out', own: { ...o, id: 'h', rtt: null, connection: c } })
    expect(so.map(([k]) => k)).toEqual(['Kettu relay', 'Self-hosted relay h'])
    expect(so[1]![1]).toContain('retrying, it cannot be reached')
    expect(relayRows({ state: 'off', ownRelays: [{ ...o, enabled: false }] })[0]![1]).toContain(
      'off, devices',
    )
  })
})
