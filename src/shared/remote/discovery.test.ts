import { describe, expect, it } from 'vitest'
import {
  accountComputers,
  attachClientKinds,
  discoveryNow,
  groupCodeOf,
  groupPairCode,
  newPairGroup,
  pairCode,
  pairCommit,
  parseApprover,
  parsePairGroup,
  parseDiscoveredHosts,
  parseDiscoveryEvent,
  parsePairCommit,
  parsePairConfirm,
  parsePairNonce,
  parsePairReveal,
  parseReverseGrant,
  parseReverseHost,
  revealMatches,
} from './discovery'
import vectors from './pair-code-vectors.json'
import { decodeRelayBytes, encodeRelayBytes } from './relay'

const filled = (byte: number): Uint8Array => new Uint8Array(32).fill(byte)
const bytes = (value: string): Uint8Array => decodeRelayBytes(value)!

const NONCE = 'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM'
const COMMIT = 'ZIqlxXn7MPOK90TZfW7IQMepEnekmaDXgPPnMU7KCQs'

describe('the code of a pairing with a host of the account', () => {
  it('hashes the context, the handshake hash and both nonces into six digits', async () => {
    // SHA-256 begins a3aca6ed: 2746001133 modulo a million, its leading zeros kept.
    expect(await pairCode(filled(1), filled(2), filled(3))).toBe('001133')
    expect(await pairCode(filled(1), filled(3), filled(2))).not.toBe('001133')
  })

  it("commits to the device's nonce with its SHA-256 and checks the reveal against it", async () => {
    expect(await pairCommit(filled(3))).toBe(COMMIT)
    expect(await revealMatches(COMMIT, filled(3))).toBe(true)
    expect(await revealMatches(COMMIT, filled(4))).toBe(false)
    expect(await revealMatches('short', filled(3))).toBe(false)
  })
})

describe('the codes in the test vectors other apps check against', () => {
  it("gives each exchange's code", async () => {
    for (const vector of vectors.single) {
      const { hash, hostNonce, deviceNonce, code } = vector
      expect(await pairCode(bytes(hash), bytes(hostNonce), bytes(deviceNonce))).toBe(code)
    }
  })

  it("gives a batch's code over its computers in order", async () => {
    for (const vector of vectors.group) {
      const parts = vector.hosts.map((host) => ({
        relayId: host.relayId,
        hash: bytes(host.hash),
        hostNonce: bytes(host.hostNonce),
        deviceNonce: bytes(host.deviceNonce),
      }))
      expect(await groupPairCode(parts)).toBe(vector.code)
      expect(await groupPairCode([...parts].reverse())).not.toBe(vector.code)
      const transcripts = new Map(vector.hosts.map((host) => [host.relayId, host]))
      const hosts = vector.hosts.map((host) => host.relayId)
      expect(await groupCodeOf(hosts, transcripts)).toBe(vector.code)
      expect(await groupCodeOf([...hosts, 'a'.repeat(26)], transcripts)).toBeNull()
    }
  })
})

describe('a batch of computers connected to with one code', () => {
  const [a, b, c] = vectors.group[1]!.hosts.map((host) => host.relayId) as [string, string, string]

  it('takes an id of 16 bytes and 2 to 16 relay ids in order, each once', () => {
    const group = newPairGroup([c, a, b, a])
    expect(group.hosts).toEqual([a, b, c])
    expect(parsePairGroup(group)).toEqual(group)
    const { id } = group
    expect(parsePairGroup({ id, hosts: [a] })).toBeNull()
    expect(parsePairGroup({ id, hosts: [b, a] })).toBeNull()
    expect(parsePairGroup({ id, hosts: [a, a] })).toBeNull()
    expect(parsePairGroup({ id, hosts: [a, 'NOT-A-RELAY-ID'] })).toBeNull()
    const many = [...'abcdefghijklmnopq'].map((letter) => `${'a'.repeat(25)}${letter}`)
    expect(parsePairGroup({ id, hosts: many.slice(0, 16) })).not.toBeNull()
    expect(parsePairGroup({ id, hosts: many })).toBeNull()
    expect(parsePairGroup({ id: id.slice(1), hosts: [a, b] })).toBeNull()
    expect(parsePairGroup({ id, hosts: [a, b], extra: true })).toBeNull()
  })

  it('rides on the commit, which refuses a malformed one', () => {
    const group = newPairGroup([a, b])
    expect(parsePairCommit({ type: 'pair-commit', commit: COMMIT, group })).toEqual({
      type: 'pair-commit',
      commit: COMMIT,
      group,
    })
    expect(
      parsePairCommit({ type: 'pair-commit', commit: COMMIT, group: { ...group, hosts: [a] } }),
    ).toBeNull()
    expect(parsePairCommit({ type: 'pair-commit', commit: COMMIT, group: null })).toBeNull()
  })
})

describe('the discovery messages', () => {
  it('reads each well-formed message', () => {
    expect(parsePairCommit({ type: 'pair-commit', commit: COMMIT })).toEqual({
      type: 'pair-commit',
      commit: COMMIT,
    })
    expect(parsePairNonce({ type: 'pair-nonce', nonce: NONCE })).not.toBeNull()
    expect(parsePairReveal({ type: 'pair-reveal', nonce: NONCE })).not.toBeNull()
    expect(parsePairConfirm({ type: 'pair-confirm' })).toEqual({ type: 'pair-confirm' })
  })

  it('refuses other types, other lengths, padding and fields of more', () => {
    expect(parsePairCommit({ type: 'pair-reveal', commit: COMMIT })).toBeNull()
    expect(parsePairCommit({ type: 'pair-commit', commit: NONCE.slice(0, 40) })).toBeNull()
    expect(parsePairCommit({ type: 'pair-commit', commit: `${COMMIT}=` })).toBeNull()
    expect(parsePairCommit({ type: 'pair-commit', commit: `${COMMIT}AA` })).toBeNull()
    expect(parsePairCommit({ type: 'pair-commit', commit: COMMIT, extra: 1 })).toBeNull()
    expect(parsePairNonce({ type: 'pair-nonce', nonce: 7 })).toBeNull()
    expect(parsePairReveal({ type: 'pair-reveal' })).toBeNull()
    expect(parsePairReveal([{ type: 'pair-reveal', nonce: NONCE }])).toBeNull()
    expect(parsePairConfirm({ type: 'pair-confirm', code: '123456' })).toBeNull()
    expect(parsePairConfirm(null)).toBeNull()
  })

  it("checks a request's events and the listed hosts where they cross a process", () => {
    const confirm = {
      requestId: 1,
      request: {
        state: 'confirm',
        device: { name: 'Laptop', model: 'MacBook Air', kind: 'desktop', platform: 'macOS 26' },
        code: '001133',
        startedAt: 1,
        expiresAt: 2,
        deviceConfirmed: false,
        transcript: { hash: NONCE, hostNonce: NONCE, deviceNonce: COMMIT },
      },
    }
    expect(parseDiscoveryEvent({ ...confirm, request: { ...confirm.request } })).toBeNull()
    const known = {
      ...confirm,
      request: { ...confirm.request, device: { ...confirm.request.device, known: false } },
    }
    expect(parseDiscoveryEvent(known)).toEqual(known)
    expect(
      parseDiscoveryEvent({ ...known, request: { ...known.request, code: '1133' } }),
    ).toBeNull()
    expect(
      parseDiscoveryEvent({ requestId: 2, request: { state: 'closed', reason: 'added' } }),
    ).not.toBeNull()
    expect(
      parseDiscoveryEvent({ requestId: 2, request: { state: 'closed', reason: 'gone' } }),
    ).toBeNull()

    const host = {
      relayId: 'eh7ddx5bksrgcytl7bkai36se4',
      publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
      name: 'Studio',
      platform: 'darwin',
    }
    expect(parseDiscoveredHosts({ state: 'ok', hosts: [host] })).toEqual({
      state: 'ok',
      hosts: [host],
    })
    expect(
      parseDiscoveredHosts({ state: 'ok', hosts: [{ ...host, clientId: 'fam-studio_1' }] }),
    ).toEqual({
      state: 'ok',
      hosts: [{ ...host, clientId: 'fam-studio_1' }],
    })
    for (const bad of ['', 'has space', 'x'.repeat(65), 'bad/id', 123, null]) {
      expect(parseDiscoveredHosts({ state: 'ok', hosts: [{ ...host, clientId: bad }] })).toEqual({
        state: 'ok',
        hosts: [host],
      })
    }
    expect(parseDiscoveredHosts({ state: 'signed_out' })).toEqual({ state: 'signed_out' })
    expect(parseDiscoveredHosts({ state: 'ok', hosts: [{ ...host, relayId: 'x' }] })).toBeNull()
  })
})

describe('the time a request has left', () => {
  const part = encodeRelayBytes(new Uint8Array(32).fill(7))
  const event = {
    requestId: 3,
    request: {
      state: 'confirm' as const,
      device: { name: 'Laptop', model: '', kind: 'desktop', platform: 'macOS 26', known: false },
      code: '123456',
      startedAt: 1_000,
      expiresAt: 121_000,
      deviceConfirmed: true,
      transcript: { hash: part, hostNonce: part, deviceNonce: part },
    },
  }

  it('crosses with the event, and an older host that says nothing of it still reads', () => {
    expect(parseDiscoveryEvent(event)).toEqual(event)
    const newer = { ...event, request: { ...event.request, remainingMs: 9_000, approved: true } }
    expect(parseDiscoveryEvent(newer)).toEqual(newer)
    for (const remainingMs of [-1, 1.5, '9000', null]) {
      const odd = { ...event, request: { ...event.request, remainingMs, approved: 'yes' } }
      expect(parseDiscoveryEvent(odd)).toEqual(event)
    }
  })

  it('is what is left when a kept request is handed on', () => {
    expect(discoveryNow(event, 101_000)?.request).toMatchObject({ remainingMs: 20_000 })
    expect(discoveryNow(event, 500_000)?.request).toMatchObject({ remainingMs: 0 })
    expect(discoveryNow(null)).toBeNull()
  })

  it('names an approver only as a whole', () => {
    expect(parseApprover({ id: 'a', name: 'Phone' })).toEqual({ id: 'a', name: 'Phone' })
    for (const bad of [null, 'Phone', { id: '', name: 'Phone' }, { name: 'Phone' }, { id: 'a' }]) {
      expect(parseApprover(bad)).toBeNull()
    }
  })
})

describe('the reverse grant', () => {
  const host = {
    relayId: 'eh7ddx5bksrgcytl7bkai36se4',
    publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
    name: 'Studio',
    platform: 'darwin',
    relays: ['https://relay.example.test'],
    version: '0.2.0',
  }

  it("takes the calling computer's own host only as a whole, reachable through its relay", () => {
    expect(parseReverseHost(host)).toEqual(host)
    expect(parseReverseHost({ ...host, extra: 1 })).toBeNull()
    expect(parseReverseHost({ ...host, relayId: 'x' })).toBeNull()
    expect(parseReverseHost({ ...host, publicKey: host.publicKey.slice(1) })).toBeNull()
    expect(parseReverseHost({ ...host, name: ' Studio' })).toBeNull()
    expect(parseReverseHost({ ...host, platform: 'Mac OS' })).toBeNull()
    expect(parseReverseHost({ ...host, relays: [] })).toBeNull()
    expect(parseReverseHost({ ...host, relays: ['https://relay.example.test/path'] })).toBeNull()
    expect(parseReverseHost({ ...host, relays: ['javascript:alert(1)'] })).toBeNull()
    expect(parseReverseHost({ ...host, version: undefined })).toBeNull()
  })

  it("keeps the pin of the owner's own relay only as a pairing code would carry it", () => {
    const pin = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc'
    const pinned = { ...host, relays: ['https://203.0.113.7:8443'], pin }
    expect(parseReverseHost(pinned)).toEqual(pinned)
    expect(parseReverseHost({ ...pinned, pin: pin.slice(4) })).toBeNull()
    expect(parseReverseHost({ ...pinned, pin: 7 })).toBeNull()
    expect(parseReverseHost({ ...pinned, relays: ['http://203.0.113.7:8443'] })).toBeNull()
  })

  it("takes the answering computer's device key, name and platform, and nothing else", () => {
    const grant = { deviceKey: host.publicKey, name: 'Laptop', platform: 'macOS 26' }
    expect(parseReverseGrant(grant)).toEqual(grant)
    expect(parseReverseGrant('unsupported')).toBeNull()
    expect(parseReverseGrant({ ...grant, deviceKey: 'AQ==' })).toBeNull()
    expect(parseReverseGrant({ ...grant, name: '' })).toBeNull()
    expect(parseReverseGrant({ ...grant, account: 'a' })).toBeNull()
  })
})

describe('accountComputers', () => {
  const now = 1_700_000_000_000

  it('does not leave a ghost remote_off entry after a paired host is renamed (matched by clientId)', () => {
    const computers = accountComputers({
      listed: [],
      known: [
        {
          id: '0123456789abcdef0123456789abcdef',
          name: 'mini',
          platform: 'darwin',
          account: 'acc-1',
          clientId: 'fam-mini',
        },
      ],
      clients: [
        {
          id: 'fam-mini',
          kind: 'desktop',
          name: 'Miyuu-mini.local',
          os: 'macOS 26.1',
          lastUsedAt: now - 30_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([{ name: 'mini', platform: 'darwin', state: 'added' }])
  })

  it('marks an added host that turned this account away, and only that one', () => {
    const known = (name: string, clientId: string) => ({
      id: '0123456789abcdef0123456789abcdef',
      name,
      platform: 'win32' as const,
      clientId,
    })
    const client = (name: string, id: string) => ({
      id,
      kind: 'desktop',
      name,
      os: 'Windows 11',
      lastUsedAt: now - 30_000,
      current: false,
    })
    const computers = accountComputers({
      listed: [],
      known: [
        { ...known('desk', 'fam-desk'), account: 'acc-1', otherAccount: 'acc-1' },
        { ...known('attic', 'fam-attic'), account: null, otherAccount: 'acc-1' },
        { ...known('den', 'fam-den'), account: 'acc-1', otherAccount: 'acc-2' },
        { ...known('mini', 'fam-mini'), account: 'acc-1' },
      ],
      clients: [client('attic', 'fam-attic')],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([
      { name: 'desk', platform: 'win32', state: 'added', otherAccount: true },
      { name: 'attic', platform: 'win32', state: 'added', otherAccount: true },
      { name: 'den', platform: 'win32', state: 'added' },
      { name: 'mini', platform: 'win32', state: 'added' },
    ])
    expect(parseDiscoveredHosts({ state: 'ok', hosts: [], computers })).toEqual({
      state: 'ok',
      hosts: [],
      computers,
    })
  })

  it('matches a renamed older host without clientId using its recorded aliases', () => {
    const computers = accountComputers({
      listed: [],
      known: [
        {
          id: '0123456789abcdef0123456789abcdef',
          name: 'mini',
          platform: 'darwin',
          account: 'acc-1',
          aliases: ['Miyuu-mini.local'],
        },
      ],
      clients: [
        {
          id: 'fam-mini',
          kind: 'desktop',
          name: 'Miyuu-mini.local',
          os: 'macOS 26.1',
          lastUsedAt: now - 30_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([{ name: 'mini', platform: 'darwin', state: 'added' }])
  })

  it('keeps a distinct computer using the old name when the renamed host is bound by clientId', () => {
    const computers = accountComputers({
      listed: [],
      known: [
        {
          id: '0123456789abcdef0123456789abcdef',
          name: 'mini',
          platform: 'darwin',
          account: 'acc-1',
          clientId: 'fam-mini',
          aliases: ['Studio'],
        },
      ],
      clients: [
        {
          id: 'fam-mini',
          kind: 'desktop',
          name: 'Studio',
          os: 'macOS 26.1',
          lastUsedAt: now - 10_000,
          current: false,
        },
        {
          id: 'fam-other-studio',
          kind: 'desktop',
          name: 'Studio',
          os: 'macOS 26.1',
          lastUsedAt: now - 20_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([
      { name: 'mini', platform: 'darwin', state: 'added' },
      { name: 'Studio', platform: 'darwin', state: 'remote_off' },
    ])
  })

  it('matches names case-insensitively across known hosts, listed hosts and account clients', () => {
    const computers = accountComputers({
      listed: [
        {
          relayId: 'eh7ddx5bksrgcytl7bkai36se4',
          publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
          name: 'Build-Box',
          platform: 'linux',
        },
      ],
      known: [
        {
          id: '0123456789abcdef0123456789abcdef',
          name: 'Miyuu-Mini.local',
          platform: 'darwin',
          account: 'acc-1',
        },
      ],
      clients: [
        {
          id: 'fam-linux',
          kind: 'daemon',
          name: 'build-box',
          os: 'Ubuntu 24.04',
          lastUsedAt: now - 10_000,
          current: false,
        },
        {
          id: 'fam-mac',
          kind: 'desktop',
          name: 'miyuu-mini.local',
          os: 'macOS 26.1',
          lastUsedAt: now - 10_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([{ name: 'Miyuu-Mini.local', platform: 'darwin', state: 'added' }])
  })

  it('recognizes a renamed host without stored account when matched by clientId or alias', () => {
    const computers = accountComputers({
      listed: [],
      known: [
        {
          id: '0123456789abcdef0123456789abcdef',
          name: 'mini',
          platform: 'darwin',
          aliases: ['Miyuu-mini.local'],
        },
      ],
      clients: [
        {
          id: 'fam-mini',
          kind: 'desktop',
          name: 'Miyuu-mini.local',
          os: 'macOS 26.1',
          lastUsedAt: now - 30_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([{ name: 'mini', platform: 'darwin', state: 'added' }])
  })

  it('folds away hosts belonging to another account even if their clientId or alias matches', () => {
    const computers = accountComputers({
      listed: [],
      known: [
        {
          id: '0123456789abcdef0123456789abcdef',
          name: 'mini',
          platform: 'darwin',
          account: 'acc-other',
          clientId: 'fam-mini',
          aliases: ['Miyuu-mini.local'],
        },
      ],
      clients: [
        {
          id: 'fam-mini',
          kind: 'desktop',
          name: 'Miyuu-mini.local',
          os: 'macOS 26.1',
          lastUsedAt: now - 30_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([
      { name: 'Miyuu-mini.local', platform: 'darwin', state: 'remote_off' },
    ])
  })

  it('does not let an older alias swallow another active known or listed computer', () => {
    const computers = accountComputers({
      listed: [
        {
          relayId: 'eh7ddx5bksrgcytl7bkai36se4',
          publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
          name: 'Studio',
          platform: 'darwin',
        },
      ],
      known: [
        {
          id: '0123456789abcdef0123456789abcdef',
          name: 'Mini',
          platform: 'darwin',
          account: 'acc-1',
          aliases: ['Studio', 'Workstation'],
        },
        {
          id: 'fedcba9876543210fedcba9876543210',
          name: 'Workstation',
          platform: 'linux',
          account: 'acc-1',
        },
      ],
      clients: [
        {
          id: 'fam-studio',
          kind: 'desktop',
          name: 'Studio',
          os: 'macOS 26.1',
          lastUsedAt: now - 10_000,
          current: false,
        },
        {
          id: 'fam-workstation',
          kind: 'daemon',
          name: 'Workstation',
          os: 'Linux',
          lastUsedAt: now - 10_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([
      { name: 'Mini', platform: 'darwin', state: 'added' },
      { name: 'Workstation', platform: 'linux', state: 'added' },
    ])
  })

  it('deduplicates an unpaired renamed host by clientId when the account client still has the old default hostname', () => {
    const computers = accountComputers({
      listed: [
        {
          relayId: 'eh7ddx5bksrgcytl7bkai36se4',
          publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
          name: 'company-windows',
          platform: 'win32',
          clientId: 'fam-1',
        },
      ],
      known: [],
      clients: [
        {
          id: 'fam-1',
          kind: 'desktop',
          name: 'DESKTOP-0N667TT',
          os: 'Windows 11',
          lastUsedAt: now - 15_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([])
  })

  it('keeps a distinct computer using the old hostname when a renamed listed host is bound by clientId', () => {
    const computers = accountComputers({
      listed: [
        {
          relayId: 'eh7ddx5bksrgcytl7bkai36se4',
          publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
          name: 'company-windows',
          platform: 'win32',
          clientId: 'fam-1',
        },
      ],
      known: [],
      clients: [
        {
          id: 'fam-1',
          kind: 'desktop',
          name: 'DESKTOP-0N667TT',
          os: 'Windows 11',
          lastUsedAt: now - 10_000,
          current: false,
        },
        {
          id: 'fam-2',
          kind: 'desktop',
          name: 'DESKTOP-0N667TT',
          os: 'Windows 11',
          lastUsedAt: now - 20_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([{ name: 'DESKTOP-0N667TT', platform: 'win32', state: 'remote_off' }])
  })

  it('binds listed hosts by clientId before name matching so an older relay host without clientId cannot steal another host client', () => {
    const computers = accountComputers({
      listed: [
        {
          relayId: 'fh7ddx5bksrgcytl7bkai36se4',
          publicKey: 'BQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
          name: 'DESKTOP-0N667TT',
          platform: 'win32',
        },
        {
          relayId: 'eh7ddx5bksrgcytl7bkai36se4',
          publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
          name: 'company-windows',
          platform: 'win32',
          clientId: 'fam-1',
        },
      ],
      known: [],
      clients: [
        {
          id: 'fam-1',
          kind: 'desktop',
          name: 'DESKTOP-0N667TT',
          os: 'Windows 11',
          lastUsedAt: now - 10_000,
          current: false,
        },
        {
          id: 'fam-2',
          kind: 'desktop',
          name: 'DESKTOP-0N667TT',
          os: 'Windows 11',
          lastUsedAt: now - 20_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([])
  })

  it('supersedes a known host sharing the same clientId as a listed host without dropping a distinct computer sharing the old name', () => {
    const computers = accountComputers({
      listed: [
        {
          relayId: 'eh7ddx5bksrgcytl7bkai36se4',
          publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
          name: 'company-windows',
          platform: 'win32',
          clientId: 'fam-1',
        },
      ],
      known: [
        {
          id: '0123456789abcdef0123456789abcdef',
          name: 'DESKTOP-0N667TT',
          platform: 'win32',
          account: 'acc-1',
          clientId: 'fam-1',
        },
      ],
      clients: [
        {
          id: 'fam-1',
          kind: 'desktop',
          name: 'DESKTOP-0N667TT',
          os: 'Windows 11',
          lastUsedAt: now - 10_000,
          current: false,
        },
        {
          id: 'fam-2',
          kind: 'desktop',
          name: 'DESKTOP-0N667TT',
          os: 'Windows 11',
          lastUsedAt: now - 20_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([{ name: 'DESKTOP-0N667TT', platform: 'win32', state: 'remote_off' }])
  })

  it('remains backward-compatible when listed hosts carry no clientId', () => {
    const computers = accountComputers({
      listed: [
        {
          relayId: 'eh7ddx5bksrgcytl7bkai36se4',
          publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
          name: 'Studio',
          platform: 'darwin',
        },
      ],
      known: [],
      clients: [
        {
          id: 'fam-studio',
          kind: 'desktop',
          name: 'studio',
          os: 'macOS 26.1',
          lastUsedAt: now - 10_000,
          current: false,
        },
        {
          id: 'fam-box',
          kind: 'daemon',
          name: 'Linux-Box',
          os: 'Ubuntu 24.04',
          lastUsedAt: now - 10 * 60_000,
          current: false,
        },
      ],
      account: 'acc-1',
      now,
    })
    expect(computers).toEqual([
      { name: 'Linux-Box', platform: 'linux', state: 'offline', lastSeenAt: now - 10 * 60_000 },
    ])
  })
})

describe('attachClientKinds', () => {
  it('matches host names case-insensitively and prefers the first (most recent) client', () => {
    const hosts = [
      {
        relayId: 'eh7ddx5bksrgcytl7bkai36se4',
        publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
        name: 'Build-Box',
        platform: 'linux' as const,
      },
      {
        relayId: 'fh7ddx5bksrgcytl7bkai36se4',
        publicKey: 'BQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
        name: 'Renamed',
        platform: 'darwin' as const,
      },
    ]
    const result = attachClientKinds(hosts, [
      { kind: 'desktop', name: 'build-box', current: false },
      { kind: 'daemon', name: 'Build-Box', current: false },
      { kind: 'desktop', name: 'Renamed', current: true },
    ])
    expect(result).toEqual([{ ...hosts[0], kind: 'desktop' }, hosts[1]])
  })

  it('matches renamed listed hosts by clientId first and avoids attaching another clientId kind by name', () => {
    const renamed = {
      relayId: 'eh7ddx5bksrgcytl7bkai36se4',
      publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
      name: 'company-windows',
      platform: 'win32' as const,
      clientId: 'fam-1',
    }
    const distinct = {
      relayId: 'fh7ddx5bksrgcytl7bkai36se4',
      publicKey: 'BQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
      name: 'DESKTOP-0N667TT',
      platform: 'win32' as const,
      clientId: 'fam-other',
    }
    const result = attachClientKinds(
      [renamed, distinct],
      [{ id: 'fam-1', kind: 'desktop', name: 'DESKTOP-0N667TT', current: false }],
    )
    expect(result).toEqual([{ ...renamed, kind: 'desktop' }, distinct])
  })
})
