import { describe, expect, it } from 'vitest'
import {
  diffHostDisplayNames,
  foldedHost,
  hostDisplayName,
  hostOriginalName,
  isHostOnDemandStandby,
  isHostOnDemandWakeable,
  MAX_HOST_ALIASES,
  mergeHostAliases,
  nextRemoteHostName,
  normalizeHostDisplayName,
  parseHostPairingState,
  parseIdentityFile,
  parseHostStatus,
  parseKnownHost,
  parseSshAddress,
  parseSshManageAction,
  sshIdleTimeoutMinutes,
  sshStartupMode,
  sshTargetProblem,
  parseSshManageResult,
  parseSshPort,
  resolveHostDisplayLabel,
  sameSshAddress,
  type KnownHost,
} from './hosts'

describe('parseSshPort', () => {
  it('takes a whole number from 1 to 65535', () => {
    expect(parseSshPort(22)).toBe(22)
    expect(parseSshPort(65535)).toBe(65535)
    for (const port of [0, 65536, 22.5, -1, '22', null, Number.NaN]) {
      expect(parseSshPort(port)).toBeNull()
    }
  })
})

describe('parseIdentityFile', () => {
  it('takes an absolute path on POSIX or Windows', () => {
    expect(parseIdentityFile('/Users/lin/.ssh/id_ed25519')).toBe('/Users/lin/.ssh/id_ed25519')
    expect(parseIdentityFile('/home/lin/keys/my key')).toBe('/home/lin/keys/my key')
    expect(parseIdentityFile('C:\\Users\\lin\\.ssh\\id_rsa')).toBe('C:\\Users\\lin\\.ssh\\id_rsa')
    expect(parseIdentityFile('c:/keys/id')).toBe('c:/keys/id')
    expect(parseIdentityFile('\\\\server\\share\\id')).toBe('\\\\server\\share\\id')
  })

  it('refuses relative paths, options, control characters and long paths', () => {
    for (const file of [
      '',
      'id_rsa',
      '~/.ssh/id_rsa',
      '-oProxyCommand=x',
      'C:id_rsa',
      '/keys/id\nHost *',
      '/keys/\u0000id',
      `/${'a'.repeat(1024)}`,
      42,
      null,
    ]) {
      expect(parseIdentityFile(file)).toBeNull()
    }
    expect(parseIdentityFile(`/${'a'.repeat(1023)}`)).not.toBeNull()
  })
})

describe('parseSshAddress', () => {
  it('takes a target with each option absent or valid', () => {
    expect(parseSshAddress({ target: ' lin@dev-box ' })).toEqual({ target: 'lin@dev-box' })
    expect(
      parseSshAddress({ target: 'lin@10.0.0.12', sshPort: 2222, identityFile: '/k/id' }),
    ).toEqual({ target: 'lin@10.0.0.12', sshPort: 2222, identityFile: '/k/id' })
  })

  it('takes every way to write a host, and refuses an empty user or host', () => {
    for (const target of [
      'dev-box',
      'lin@dev-box',
      'lin@corp@dev-box',
      '::1',
      'lin@fe80::1%en0',
      'ssh://lin@dev-box:2222',
    ]) {
      expect(parseSshAddress({ target })).toEqual({ target })
    }
    expect(parseSshAddress({ target: 'lin@[::1]' })).toEqual({ target: 'lin@::1' })
    expect(parseSshAddress({ target: 'lin@[::1]:22' })).toEqual({
      target: 'lin@::1',
      sshPort: 22,
    })
    expect(parseSshAddress({ target: '[::1]:2222' })).toEqual({ target: '::1', sshPort: 2222 })
    expect(parseSshAddress({ target: 'lin@[fe80::1%en0]:2222' })).toEqual({
      target: 'lin@fe80::1%en0',
      sshPort: 2222,
    })
    expect(parseSshAddress({ target: 'lin@[::1]', sshPort: 2222 })).toEqual({
      target: 'lin@::1',
      sshPort: 2222,
    })
    expect(parseSshAddress({ target: 'lin@[::1]:22', sshPort: 2222 })).toBeNull()
    for (const target of ['lin@[::1]:0', 'lin@[::1]:99999', 'lin@[::1]:x', 'lin@[::1]:']) {
      expect(parseSshAddress({ target }), target).toBeNull()
      expect(sshTargetProblem(target), target).toBe('port')
    }
    for (const target of [
      '@dev',
      'lin@',
      '@',
      ':22',
      'lin@:22',
      'lin@[]:22',
      'lin@[::1]junk',
      'lin@[::1',
      'lin@::1]',
      'lin@[host]:22',
      'ssh://',
      'ssh://@dev',
    ]) {
      expect(parseSshAddress({ target }), target).toBeNull()
    }
  })

  it('checks an ssh:// address as the other ways to write one', () => {
    for (const target of [
      'ssh://dev-box',
      'ssh://dev-box/',
      'ssh://lin@dev-box',
      'ssh://dev-box:1',
      'ssh://lin@dev-box:65535/',
      'ssh://[::1]',
      'ssh://lin@[fe80::1%25en0]:2222/',
      'ssh://lin@corp@dev-box',
    ]) {
      expect(parseSshAddress({ target }), target).toEqual({ target })
      expect(sshTargetProblem(target), target).toBeNull()
    }
    for (const target of [
      'ssh://lin@dev-box:notaport',
      'ssh://lin@dev-box:99999',
      'ssh://dev-box:0',
      'ssh://dev-box:',
      'ssh://dev-box:/',
      'ssh://[::1]:x',
    ]) {
      expect(parseSshAddress({ target }), target).toBeNull()
      expect(sshTargetProblem(target), target).toBe('port')
    }
    for (const target of [
      'ssh://',
      'ssh:///',
      'ssh://@dev-box',
      'ssh://lin@',
      'ssh://lin@:22',
      'ssh://:22',
      'ssh://[]:22',
      'ssh://::1',
      'ssh://fe80::1',
      'ssh://[::1',
      'ssh://[::1]x',
      'ssh://dev-box:22:22',
      'ssh://lin:pw@dev-box',
      'ssh://dev-box/path',
      'ssh://dev-box:22/path',
      'ssh://dev-box//',
      'ssh://dev-box?x',
    ]) {
      expect(parseSshAddress({ target }), target).toBeNull()
      expect(sshTargetProblem(target), target).toBe('target')
    }
  })

  it('refuses a bad target or a bad option', () => {
    for (const value of [
      null,
      'lin@dev-box',
      { target: '-oProxyCommand=x' },
      { target: 'dev box' },
      { target: 'dev', sshPort: 0 },
      { target: 'dev', sshPort: '22' },
      { target: 'dev', sshPort: null },
      { target: 'dev', identityFile: 'id_rsa' },
      { target: 'dev', identityFile: null },
    ]) {
      expect(parseSshAddress(value)).toBeNull()
    }
  })
})

describe('sameSshAddress', () => {
  it('matches the target and the port, whichever key file logs in', () => {
    expect(sameSshAddress({ target: 'dev' }, { target: 'dev', identityFile: '/k/id' })).toBe(true)
    expect(sameSshAddress({ target: 'dev' }, { target: 'dev', sshPort: 2222 })).toBe(false)
    expect(sameSshAddress({ target: 'dev' }, { target: 'lab' })).toBe(false)
  })
})

describe('parseKnownHost with an SSH route', () => {
  it('keeps a saved host whose address Add host would not take now', () => {
    const ssh = { target: 'ssh://lin@dev-box/path', port: 47821 }
    expect(parseKnownHost({ ...host, ssh })).toEqual({ ...host, ssh })
  })

  const host: KnownHost = {
    id: '0123456789abcdef0123456789abcdef',
    publicKey: 'AAAA',
    name: 'Dev box',
    platform: 'linux',
    version: '0.1.10',
    addresses: [],
    deviceName: 'Mac',
    addedAt: 1,
    lastOnlineAt: null,
    removed: false,
  }

  it('keeps the port and the key file a machine typed by hand was added with', () => {
    const ssh = { target: 'lin@10.0.0.12', port: 47821, sshPort: 2222, identityFile: '/k/id' }
    expect(parseKnownHost({ ...host, ssh })).toEqual({ ...host, ssh })
    expect(parseKnownHost({ ...host, ssh: { target: 'dev', port: 47821 } })).toEqual({
      ...host,
      ssh: { target: 'dev', port: 47821 },
    })
  })

  it('refuses a route with a bad port, key file or untrimmed target', () => {
    for (const ssh of [
      { target: 'dev', port: 47821, sshPort: 70000 },
      { target: 'dev', port: 47821, identityFile: 'relative' },
      { target: ' dev', port: 47821 },
      { target: 'dev', port: 0 },
    ]) {
      expect(parseKnownHost({ ...host, ssh })).toBeNull()
    }
  })

  it('keeps valid clientId and prior-name aliases, and rejects malformed ones', () => {
    const family = '550e8400-e29b-41d4-a716-446655440000'
    expect(
      parseKnownHost({
        ...host,
        name: 'mini',
        clientId: family,
        aliases: ['Miyuu-mini.local', 'mini', 'miyuu-mini.local'],
      }),
    ).toEqual({
      ...host,
      name: 'mini',
      clientId: family,
      aliases: ['Miyuu-mini.local'],
    })
    expect(parseKnownHost({ ...host, clientId: 'bad id' })).toBeNull()
    expect(parseKnownHost({ ...host, aliases: ['ok', 'bad\u0007name'] })).toBeNull()
    expect(
      parseKnownHost({
        ...host,
        aliases: Array.from({ length: MAX_HOST_ALIASES + 1 }, (_, i) => `old-${i}`),
      }),
    ).toBeNull()
  })

  it('keeps a valid custom displayName and rejects malformed ones', () => {
    expect(parseKnownHost({ ...host, displayName: 'WSL Ubuntu' })).toEqual({
      ...host,
      displayName: 'WSL Ubuntu',
    })
    for (const bad of [
      '',
      '   ',
      ' leading',
      'trailing ',
      'bad\u0007name',
      'bad\u007fname',
      'a'.repeat(65),
      123,
      null,
    ]) {
      expect(parseKnownHost({ ...host, displayName: bad })).toBeNull()
    }
  })

  it('keeps the device id a host connects as and rejects malformed ones', () => {
    const named = { ...host, deviceId: 'ab'.repeat(16) }
    expect(parseKnownHost(named)).toEqual(named)
    for (const bad of ['', 'not an id', 7, null]) {
      expect(parseKnownHost({ ...host, deviceId: bad })).toBeNull()
    }
  })

  it('keeps a valid systemName and rejects malformed ones', () => {
    expect(parseKnownHost({ ...host, systemName: 'AmigoerdeMac-Mini.local' })).toEqual({
      ...host,
      systemName: 'AmigoerdeMac-Mini.local',
    })
    for (const bad of ['', 'bad\u0007name', 'a'.repeat(257), 123, null]) {
      expect(parseKnownHost({ ...host, systemName: bad })).toBeNull()
    }
  })

  it('keeps a valid per-host relayRoute and rejects unknown values while keeping omitted backward compatible', () => {
    expect(parseKnownHost(host)).toEqual(host)
    for (const relayRoute of ['auto', 'own', 'official'] as const) {
      expect(parseKnownHost({ ...host, relayRoute })).toEqual({ ...host, relayRoute })
    }
    for (const bad of ['', 'direct', 'kettu', 'main', 123, null]) {
      expect(parseKnownHost({ ...host, relayRoute: bad })).toBeNull()
    }
  })
})

describe('hostDisplayName and normalizeHostDisplayName', () => {
  it('prefers displayName when set and falls back to hostname when absent', () => {
    expect(hostDisplayName({ name: 'SuGerady', displayName: 'WSL Ubuntu' })).toBe('WSL Ubuntu')
    expect(hostDisplayName({ name: 'SuGerady' })).toBe('SuGerady')
    expect(hostDisplayName({ name: 'SuGerady', displayName: undefined })).toBe('SuGerady')
  })

  it('trims, strips control chars, caps length, and returns null for blank input', () => {
    expect(normalizeHostDisplayName('  WSL\u0007 Ubuntu  ')).toBe('WSL Ubuntu')
    expect(normalizeHostDisplayName('   ')).toBeNull()
    expect(normalizeHostDisplayName('')).toBeNull()
    expect(normalizeHostDisplayName(null)).toBeNull()
    expect(normalizeHostDisplayName('x'.repeat(80))).toBe('x'.repeat(64))
  })
})

describe('hostOriginalName and nextRemoteHostName', () => {
  it('returns systemName when canonically renamed, falls back to legacy alias difference, and returns null when unaliased', () => {
    expect(hostOriginalName({ name: 'amigoer', systemName: 'AmigoerdeMac-Mini.local' })).toBe(
      'AmigoerdeMac-Mini.local',
    )
    expect(hostOriginalName({ name: 'AmigoerdeMac-Mini.local', displayName: 'amigoer' })).toBe(
      'AmigoerdeMac-Mini.local',
    )
    expect(
      hostOriginalName({
        name: 'AmigoerdeMac-Mini.local',
        systemName: 'AmigoerdeMac-Mini.local',
      }),
    ).toBeNull()
    expect(hostOriginalName({ name: 'Studio' })).toBeNull()
  })

  it('computes canonical remote.name updates, promotes legacy local aliases, and resets to systemName', () => {
    expect(
      nextRemoteHostName(
        { name: 'AmigoerdeMac-Mini.local', systemName: 'AmigoerdeMac-Mini.local' },
        'amigoer',
      ),
    ).toEqual({ changed: true, value: 'amigoer' })

    expect(
      nextRemoteHostName({ name: 'amigoer', systemName: 'AmigoerdeMac-Mini.local' }, 'amigoer'),
    ).toEqual({ changed: false, value: 'amigoer' })

    // Promoting a legacy desktop-only displayName to canonical remote.name still marks changed.
    expect(
      nextRemoteHostName(
        {
          name: 'AmigoerdeMac-Mini.local',
          displayName: 'amigoer',
          systemName: 'AmigoerdeMac-Mini.local',
        },
        'amigoer',
      ),
    ).toEqual({ changed: true, value: 'amigoer' })

    // Resetting via blank input or typing systemName clears remote.name back to null.
    expect(
      nextRemoteHostName({ name: 'amigoer', systemName: 'AmigoerdeMac-Mini.local' }, ''),
    ).toEqual({ changed: true, value: null })
    expect(
      nextRemoteHostName(
        { name: 'amigoer', systemName: 'AmigoerdeMac-Mini.local' },
        'AmigoerdeMac-Mini.local',
      ),
    ).toEqual({ changed: true, value: null })
    expect(
      nextRemoteHostName(
        { name: 'AmigoerdeMac-Mini.local', systemName: 'AmigoerdeMac-Mini.local' },
        '',
      ),
    ).toEqual({ changed: false, value: null })

    // Without systemName (older host before welcome), blank input still triggers reset.
    expect(nextRemoteHostName({ name: 'amigoer' }, '')).toEqual({
      changed: true,
      value: null,
    })
  })
})

describe('resolveHostDisplayLabel and diffHostDisplayNames', () => {
  const HOST_A = 'a'.repeat(32)
  const HOST_B = 'b'.repeat(32)

  it('prefers live paired host displayName over stale fallback and updates when alias is cleared', () => {
    const renamed = {
      self: { name: 'MacBook' },
      hosts: [{ id: HOST_A, name: 'mac', displayName: 'wcc-dev' }],
      kept: [{ id: HOST_A, name: 'mac' }],
    }
    expect(resolveHostDisplayLabel(renamed, HOST_A, 'mac')).toBe('wcc-dev')

    const cleared = {
      self: { name: 'MacBook' },
      hosts: [{ id: HOST_A, name: 'mac' }],
      kept: [{ id: HOST_A, name: 'wcc-dev' }],
    }
    expect(resolveHostDisplayLabel(cleared, HOST_A, 'wcc-dev')).toBe('mac')
  })

  it('resolves local self name and remote-hosted Bot selfTarget via homeHostId', () => {
    const source = {
      self: { name: 'Studio Mac' },
      hosts: [
        { id: HOST_A, name: 'mac', displayName: 'wcc-dev' },
        { id: HOST_B, name: 'gpu-1', displayName: 'GPU Box' },
      ],
    }
    // Local Bot (homeHostId = null): hostId = null resolves local self.name.
    expect(resolveHostDisplayLabel(source, null, 'Old Local')).toBe('Studio Mac')
    // Remote-hosted Bot on HOST_A: its selfTarget (hostId = null) resolves HOST_A's live displayName.
    expect(resolveHostDisplayLabel(source, null, 'mac', HOST_A)).toBe('wcc-dev')
    // Remote-hosted Bot targeting another locally known paired host resolves that host's displayName.
    expect(resolveHostDisplayLabel(source, HOST_B, 'gpu-1', HOST_A)).toBe('GPU Box')
    // Unknown remote target falls back cleanly to the reported fallback name.
    expect(resolveHostDisplayLabel(source, 'c'.repeat(32), 'other-box', HOST_A)).toBe('other-box')
    // Undefined hostId (e.g. SSH endpoint or legacy ask without hostId) preserves fallback untouched.
    expect(resolveHostDisplayLabel(source, undefined, 'deploy@prod.example.com', HOST_A)).toBe(
      'deploy@prod.example.com',
    )
    expect(resolveHostDisplayLabel(source, undefined, 'deploy@prod.example.com', null)).toBe(
      'deploy@prod.example.com',
    )
  })

  it('uses kept cache only before live hosts load and falls back cleanly when removed or empty', () => {
    const booting = {
      self: null,
      hosts: null,
      kept: [{ id: HOST_A, name: 'wcc-dev' }],
    }
    expect(resolveHostDisplayLabel(booting, HOST_A, 'mac')).toBe('wcc-dev')
    expect(resolveHostDisplayLabel(booting, null, 'This computer')).toBe('This computer')

    // Once live hosts have loaded, removed hosts must not resurrect from stale kept cache.
    const removed = {
      self: { name: 'Studio Mac' },
      hosts: [],
      kept: [{ id: HOST_A, name: 'stale-kept' }],
    }
    expect(resolveHostDisplayLabel(removed, HOST_A, 'fallback-host')).toBe('fallback-host')
    expect(resolveHostDisplayLabel(removed, HOST_A, '   ')).toBe('')
  })

  it('diffs host display names and reports only existing hosts whose effective name changed', () => {
    const previous = new Map<string, string>([
      [HOST_A, 'mac'],
      [HOST_B, 'GPU Box'],
    ])
    const current = [
      { id: HOST_A, name: 'mac', displayName: 'wcc-dev' },
      { id: HOST_B, name: 'gpu-1', displayName: 'GPU Box' },
      { id: 'c'.repeat(32), name: 'newly-added' },
    ]
    expect(diffHostDisplayNames(previous, current)).toEqual([
      { hostId: HOST_A, hostName: 'wcc-dev' },
    ])
  })
})

describe('mergeHostAliases', () => {
  it('deduplicates case-insensitively, drops the current name and caps to MAX_HOST_ALIASES', () => {
    expect(mergeHostAliases('mini', undefined, ['mini', 'MINI', ''])).toBeUndefined()
    expect(
      mergeHostAliases('mini', ['old-1', 'Miyuu-mini.local'], ['Miyuu-mini.local', 'mini']),
    ).toEqual(['Miyuu-mini.local', 'old-1'])
    const many = Array.from({ length: MAX_HOST_ALIASES + 4 }, (_, i) => `old-${i}`)
    expect(mergeHostAliases('current', many, ['newest'])).toEqual([
      'newest',
      ...many.slice(0, MAX_HOST_ALIASES - 1),
    ])
  })
})

describe('parseHostStatus', () => {
  const host = {
    id: '0123456789abcdef0123456789abcdef',
    publicKey: 'AAAA',
    name: 'Studio',
    platform: 'darwin',
    version: '0.1.20',
    addresses: [],
    deviceName: 'Mac',
    addedAt: 1,
    lastOnlineAt: null,
    removed: false,
  }
  const connection = (value: unknown) => parseHostStatus({ ...host, connection: value })?.connection

  it('keeps that a host is online through its owner’s relay', () => {
    expect(connection({ state: 'online', relay: 'https://relay.example.com', own: true })).toEqual({
      state: 'online',
      relay: 'https://relay.example.com',
      own: true,
    })
    expect(connection({ state: 'online', relay: 'https://relay.kettu.sh' })).toEqual({
      state: 'online',
      relay: 'https://relay.kettu.sh',
    })
    expect(connection({ state: 'online', relay: 'https://relay.kettu.sh', own: 'yes' })).toEqual({
      state: 'online',
      relay: 'https://relay.kettu.sh',
    })
  })

  it('keeps the relay region a host is reached through', () => {
    const relay = 'https://relay.kettu.sh'
    expect(connection({ state: 'online', relay, region: 'Tokyo' })).toEqual({
      state: 'online',
      relay,
      region: 'Tokyo',
    })
    for (const region of ['', 'x'.repeat(65), 'Tokyo\nHong Kong', 'Tokyo\u0085', 42]) {
      expect(connection({ state: 'online', relay, region })).toEqual({ state: 'online', relay })
    }
  })

  it('keeps valid welcome features on online connections and drops malformed ones', () => {
    const relay = 'https://relay.kettu.sh'
    expect(
      connection({
        state: 'online',
        relay,
        features: ['load', 'session-scope', 'load', '', 'bad\nfeat', 123],
      }),
    ).toEqual({
      state: 'online',
      relay,
      features: ['load', 'session-scope'],
    })
    expect(connection({ state: 'online', relay, features: [] })).toEqual({
      state: 'online',
      relay,
    })
  })

  it('keeps retrying on offline connections only when strictly true', () => {
    expect(connection({ state: 'offline', retrying: true })).toEqual({
      state: 'offline',
      retrying: true,
    })
    expect(connection({ state: 'offline', relay: 'unreachable', retrying: true })).toEqual({
      state: 'offline',
      relay: 'unreachable',
      retrying: true,
    })
    expect(connection({ state: 'offline', retrying: 'yes' })).toEqual({ state: 'offline' })
  })

  it('keeps sshPaused on offline connections only for known pause reasons', () => {
    expect(connection({ state: 'offline', sshPaused: 'idle' })).toEqual({
      state: 'offline',
      sshPaused: 'idle',
    })
    expect(connection({ state: 'offline', sshPaused: 'bogus' })).toEqual({ state: 'offline' })
  })

  it('keeps sshFailure on offline connections only for known problems and strips control chars', () => {
    expect(
      connection({
        state: 'offline',
        sshFailure: { problem: 'auth', detail: 'Permission denied\n\u0007(publickey)' },
      }),
    ).toEqual({
      state: 'offline',
      sshFailure: { problem: 'auth', detail: 'Permission denied (publickey)' },
    })
    expect(connection({ state: 'offline', sshFailure: { problem: 'unknown_reason' } })).toEqual({
      state: 'offline',
    })
  })
})

describe('foldedHost', () => {
  it("folds a host of another account than this computer's, and one that turned it away", () => {
    expect(foldedHost({ account: 'acc_b' }, 'acc_a')).toBe(true)
    expect(foldedHost({ account: 'acc_a' }, 'acc_a')).toBe(false)
    expect(foldedHost({ account: null }, 'acc_a')).toBe(false)
    expect(foldedHost({}, 'acc_a')).toBe(false)
    expect(foldedHost({ account: null, otherAccount: 'acc_a' }, 'acc_a')).toBe(true)
    expect(foldedHost({ account: null, otherAccount: 'acc_a' }, 'acc_c')).toBe(false)
  })

  it('folds nothing while this computer is signed in to no account', () => {
    expect(foldedHost({ account: 'acc_b' }, null)).toBe(false)
    expect(foldedHost({ account: 'acc_b', otherAccount: 'acc_a' }, null)).toBe(false)
  })
})

describe('parseHostPairingState', () => {
  const host = {
    id: '0123456789abcdef0123456789abcdef',
    publicKey: 'AAAA',
    name: 'Studio',
    platform: 'darwin',
    version: '0.1.25',
    addresses: [],
    deviceName: 'Mac',
    addedAt: 1,
    lastOnlineAt: null,
    removed: false,
    connection: { state: 'online', relay: 'https://relay.example.com', own: true },
  }

  it('keeps updated: true on an added state and drops non-boolean values', () => {
    expect(parseHostPairingState({ state: 'added', host, updated: true })).toMatchObject({
      state: 'added',
      updated: true,
    })
    expect(parseHostPairingState({ state: 'added', host, updated: 'yes' })).not.toHaveProperty(
      'updated',
    )
  })

  it('accepts other_host as a pairing failure reason', () => {
    expect(parseHostPairingState({ state: 'failed', reason: 'other_host' })).toEqual({
      state: 'failed',
      reason: 'other_host',
    })
  })

  it('accepts confirm with or without a valid 6-digit verification code and rejects malformed codes', () => {
    expect(parseHostPairingState({ state: 'confirm' })).toEqual({ state: 'confirm' })
    expect(parseHostPairingState({ state: 'confirm', code: '098632' })).toEqual({
      state: 'confirm',
      code: '098632',
    })
    for (const bad of ['12345', '1234567', 'abcdef', 123456, null]) {
      expect(parseHostPairingState({ state: 'confirm', code: bad })).toBeNull()
    }
  })
})

describe('parseSshManageResult', () => {
  it('accepts update_foreground and rejects unknown failure reasons', () => {
    expect(parseSshManageResult({ ok: true })).toEqual({ ok: true })
    expect(parseSshManageResult({ ok: false, reason: 'update_foreground' })).toEqual({
      ok: false,
      reason: 'update_foreground',
    })
    expect(parseSshManageResult({ ok: false, reason: 'ssh_install', detail: 'failed' })).toEqual({
      ok: false,
      reason: 'ssh_install',
      detail: 'failed',
    })
    expect(parseSshManageResult({ ok: false, reason: 'not_a_reason' })).toBeNull()
  })
})

describe('SSH startup mode parsing', () => {
  const baseHost: KnownHost = {
    id: '0123456789abcdef0123456789abcdef',
    publicKey: 'AAAA',
    name: 'Sandbox',
    platform: 'linux',
    version: '0.1.90',
    addresses: [],
    deviceName: 'Mac',
    addedAt: 1,
    lastOnlineAt: null,
    removed: false,
  }

  it('parses optional startup on SshRoute and defaults omitted values to on_launch', () => {
    expect(sshStartupMode(undefined)).toBe('on_launch')
    expect(sshStartupMode({ startup: undefined })).toBe('on_launch')
    for (const startup of ['on_launch', 'on_demand', 'manual'] as const) {
      const ssh = { target: 'dev@sandbox', port: 47821, startup }
      expect(parseKnownHost({ ...baseHost, ssh })?.ssh).toEqual(ssh)
      expect(sshStartupMode(ssh)).toBe(startup)
    }
    expect(
      parseKnownHost({ ...baseHost, ssh: { target: 'dev@sandbox', port: 47821, startup: 'auto' } }),
    ).toBeNull()
  })

  it('parses startup SSH management actions and rejects invalid startup values', () => {
    expect(parseSshManageAction({ kind: 'startup', startup: 'on_demand' })).toEqual({
      kind: 'startup',
      startup: 'on_demand',
    })
    expect(parseSshManageAction({ kind: 'startup', startup: 'manual' })).toEqual({
      kind: 'startup',
      startup: 'manual',
    })
    expect(parseSshManageAction({ kind: 'startup', startup: 'invalid' })).toBeNull()
    expect(parseSshManageAction({ kind: 'startup' })).toBeNull()
  })

  it('parses idleTimeoutMinutes, applies per-mode defaults, and validates idle_timeout actions', () => {
    expect(sshIdleTimeoutMinutes(undefined)).toBe(0)
    expect(sshIdleTimeoutMinutes({ startup: 'on_launch', idleTimeoutMinutes: 10 })).toBe(0)
    expect(sshIdleTimeoutMinutes({ startup: 'on_demand' })).toBe(10)
    expect(sshIdleTimeoutMinutes({ startup: 'on_demand', idleTimeoutMinutes: 0 })).toBe(0)
    expect(sshIdleTimeoutMinutes({ startup: 'on_demand', idleTimeoutMinutes: 15 })).toBe(15)
    expect(sshIdleTimeoutMinutes({ startup: 'manual' })).toBe(0)
    expect(sshIdleTimeoutMinutes({ startup: 'manual', idleTimeoutMinutes: 30 })).toBe(30)

    const ssh = {
      target: 'dev@sandbox',
      port: 47821,
      startup: 'on_demand' as const,
      idleTimeoutMinutes: 15,
    }
    expect(parseKnownHost({ ...baseHost, ssh })?.ssh).toEqual(ssh)
    for (const bad of [-1, 1.5, 1441, '10', null]) {
      expect(
        parseKnownHost({
          ...baseHost,
          ssh: { target: 'dev@sandbox', port: 47821, idleTimeoutMinutes: bad },
        }),
      ).toBeNull()
    }

    expect(parseSshManageAction({ kind: 'idle_timeout', minutes: 0 })).toEqual({
      kind: 'idle_timeout',
      minutes: 0,
    })
    expect(parseSshManageAction({ kind: 'idle_timeout', minutes: 15 })).toEqual({
      kind: 'idle_timeout',
      minutes: 15,
    })
    expect(parseSshManageAction({ kind: 'idle_timeout', minutes: -5 })).toBeNull()
    expect(parseSshManageAction({ kind: 'idle_timeout', minutes: 2000 })).toBeNull()
  })

  it('identifies standby on_demand hosts while excluding manual and manually disconnected hosts', () => {
    expect(
      isHostOnDemandStandby({
        ssh: { target: 'dev@box', port: 47821, startup: 'on_demand' },
        connection: { state: 'offline', sshPaused: 'idle' },
      }),
    ).toBe(true)
    expect(
      isHostOnDemandStandby({
        ssh: { target: 'dev@box', port: 47821, startup: 'on_demand' },
        connection: { state: 'offline', disconnected: true },
      }),
    ).toBe(false)
    expect(
      isHostOnDemandStandby({
        ssh: { target: 'dev@box', port: 47821, startup: 'manual' },
        connection: { state: 'offline', sshPaused: 'idle' },
      }),
    ).toBe(false)
    expect(
      isHostOnDemandStandby({
        wsl: { distro: 'Ubuntu', port: 47821, startup: 'on_demand' },
        connection: { state: 'offline', wslPaused: 'idle' },
      }),
    ).toBe(true)
    expect(
      isHostOnDemandStandby({
        wsl: { distro: 'Ubuntu', port: 47821, startup: 'on_demand' },
        connection: { state: 'offline', wslPaused: 'disconnected' },
      }),
    ).toBe(false)
    expect(
      isHostOnDemandStandby({
        ssh: { target: 'dev@box', port: 47821, startup: 'on_demand' },
        connection: { state: 'offline', sshFailure: { problem: 'auth' } },
      }),
    ).toBe(false)
    expect(
      isHostOnDemandWakeable({
        ssh: { target: 'dev@box', port: 47821, startup: 'on_demand' },
        connection: { state: 'offline', sshFailure: { problem: 'auth' } },
      }),
    ).toBe(true)
    expect(
      isHostOnDemandWakeable({
        ssh: { target: 'dev@box', port: 47821, startup: 'manual' },
        connection: { state: 'offline', sshFailure: { problem: 'auth' } },
      }),
    ).toBe(false)
    expect(
      isHostOnDemandWakeable({
        ssh: { target: 'dev@box', port: 47821, startup: 'on_demand' },
        connection: { state: 'offline', disconnected: true, sshFailure: { problem: 'auth' } },
      }),
    ).toBe(false)
  })
})
