import { describe, expect, it } from 'vitest'
import {
  countHostMentionTokens,
  filterMentionableHosts,
  findHostMentionTokens,
  formatHostMentionInlineMarker,
  HOST_MENTION_LIMIT,
  hostMentionToken,
  isHostMentionRef,
  rebaseHostMentions,
  referencedHostMentions,
  serializeHostMentionsPrompt,
  splitHostMentionsPrompt,
  type HostMentionRef,
  type MentionableHostRow,
} from './host-mentions'

const LOCAL_MAC: HostMentionRef = {
  kind: 'host',
  id: 'h1',
  hostId: null,
  clientHostId: null,
  name: 'Amigoer',
  platform: 'darwin',
  status: 'online',
}

const REMOTE_MAC: HostMentionRef = {
  kind: 'host',
  id: 'h2',
  hostId: 'host_friend',
  clientHostId: 'host_friend',
  name: 'friendMac',
  hostName: 'friend-macbook.local',
  platform: 'darwin',
  status: 'online',
}

const LINUX_BOX: HostMentionRef = {
  kind: 'host',
  id: 'h3',
  hostId: 'host_linux',
  clientHostId: 'host_linux',
  name: 'Build Box',
  platform: 'linux',
  status: 'standby',
}

describe('host-mentions', () => {
  it('validates HostMentionRef guards strictly', () => {
    expect(isHostMentionRef(LOCAL_MAC)).toBe(true)
    expect(isHostMentionRef(REMOTE_MAC)).toBe(true)
    expect(isHostMentionRef(LINUX_BOX)).toBe(true)
    expect(isHostMentionRef({ ...REMOTE_MAC, id: 'bad id' })).toBe(false)
    expect(isHostMentionRef({ ...REMOTE_MAC, hostId: '' })).toBe(false)
    expect(isHostMentionRef({ ...REMOTE_MAC, name: '   ' })).toBe(false)
    expect(isHostMentionRef({ ...REMOTE_MAC, platform: 'macos' })).toBe(false)
    expect(isHostMentionRef({ ...REMOTE_MAC, status: 'bogus' })).toBe(false)
    expect(isHostMentionRef(null)).toBe(false)
  })

  it('finds and counts inline tokens and enforces HOST_MENTION_LIMIT', () => {
    const refs = Array.from({ length: 10 }, (_, i) => ({
      ...REMOTE_MAC,
      id: `h${i + 1}`,
      hostId: `host_${i + 1}`,
      name: `Host ${i + 1}`,
    }))
    const text = refs.map((r) => hostMentionToken(r.id)).join(' ')
    const byId = new Map(refs.map((r) => [r.id, r]))
    expect(findHostMentionTokens(text, (id) => byId.get(id) ?? null)).toHaveLength(10)
    expect(countHostMentionTokens(text, (id) => byId.get(id) ?? null)).toBe(10)
    expect(referencedHostMentions(text, refs)).toHaveLength(HOST_MENTION_LIMIT)
  })

  it('serializes single and multiple computers and round-trips losslessly', () => {
    const input = `Run integration tests on ${hostMentionToken('h2')} and package on ${hostMentionToken('h1')}.`
    const serialized = serializeHostMentionsPrompt(input, [LOCAL_MAC, REMOTE_MAC])

    expect(serialized).toContain('[@friendMac]')
    expect(serialized).toContain('[@Amigoer]')
    expect(serialized).toContain('`host`: `host_friend`')
    expect(serialized).toContain('`host`: `local`')
    expect(serialized).toContain('`platform`: `darwin`')
    expect(serialized).toContain('`hostName`: `friend-macbook.local`')

    const parsed = splitHostMentionsPrompt(serialized, 'h', {
      composerHostId: null,
      selfHostId: 'host_self',
    })
    expect(parsed).not.toBeNull()
    expect(parsed!.hosts).toHaveLength(2)
    expect(parsed!.hosts[0]).toMatchObject({
      hostId: 'host_friend',
      clientHostId: 'host_friend',
      name: 'friendMac',
      hostName: 'friend-macbook.local',
      platform: 'darwin',
      status: 'online',
    })
    expect(parsed!.hosts[1]).toMatchObject({
      hostId: null,
      clientHostId: null,
      name: 'Amigoer',
      platform: 'darwin',
      status: 'online',
    })
    expect(parsed!.text).toBe(
      `Run integration tests on ${hostMentionToken('h1')} and package on ${hostMentionToken('h2')}.`,
    )
  })

  it('deduplicates repeated mentions of the same computer and disambiguates identical display names', () => {
    const dupA: HostMentionRef = {
      ...REMOTE_MAC,
      id: 'a1',
      hostId: 'host_a',
      name: 'Dev Mac',
    }
    const dupB: HostMentionRef = {
      ...REMOTE_MAC,
      id: 'b1',
      hostId: 'host_b',
      name: 'Dev Mac',
    }
    const serialized = serializeHostMentionsPrompt(
      `Compare ${hostMentionToken('a1')}, ${hostMentionToken('a1')}, and ${hostMentionToken('b1')}`,
      [dupA, dupB],
    )
    expect(serialized).toContain('[@Dev Mac]')
    expect(serialized).toContain('[@Dev Mac #2]')

    const parsed = splitHostMentionsPrompt(serialized)
    expect(parsed).not.toBeNull()
    expect(parsed!.hosts).toHaveLength(2)
    expect(parsed!.hosts[0]?.hostId).toBe('host_a')
    expect(parsed!.hosts[1]?.hostId).toBe('host_b')
    expect(parsed!.text).toBe(
      `Compare ${hostMentionToken('h1')}, ${hostMentionToken('h1')}, and ${hostMentionToken('h2')}`,
    )
  })

  it('returns null from splitHostMentionsPrompt for ordinary text', () => {
    expect(splitHostMentionsPrompt('Hello [@friendMac]')).toBeNull()
    expect(formatHostMentionInlineMarker(REMOTE_MAC)).toBe('[@friendMac]')
  })

  it('rebases host mentions across composer host perspectives and drops unaddressable local refs', () => {
    const text = `Check ${hostMentionToken('h1')} and ${hostMentionToken('h2')}`
    const fromLocal = { composerHostId: null, selfHostId: 'host_self' }
    const toFriend = { composerHostId: 'host_friend', selfHostId: 'host_self' }
    const rebased = rebaseHostMentions(text, [LOCAL_MAC, REMOTE_MAC], fromLocal, toFriend)
    expect(rebased.text).toBe(text)
    expect(rebased.refs).toHaveLength(2)
    expect(rebased.refs[0]?.hostId).toBe('host_self')
    expect(rebased.refs[0]?.clientHostId).toBeNull()
    expect(rebased.refs[1]?.hostId).toBeNull()
    expect(rebased.refs[1]?.clientHostId).toBe('host_friend')

    const dropped = rebaseHostMentions(text, [LOCAL_MAC, REMOTE_MAC], fromLocal, {
      composerHostId: 'host_friend',
      selfHostId: null,
    })
    expect(dropped.refs).toHaveLength(1)
    expect(dropped.refs[0]?.id).toBe('h2')
    expect(dropped.text).toBe(`Check  and ${hostMentionToken('h2')}`)
  })

  it('sorts selectable computers ahead of offline ones and matches aliases and platforms', () => {
    const rows: MentionableHostRow[] = [
      {
        key: 'host_off',
        hostId: 'host_off',
        clientHostId: 'host_off',
        name: 'Alpha Offline',
        platform: 'linux',
        status: 'offline',
        isCurrent: false,
        isLocal: false,
        selectable: false,
        disabledReason: 'offline',
      },
      {
        key: 'host_friend',
        hostId: 'host_friend',
        clientHostId: 'host_friend',
        name: 'friendMac',
        platform: 'darwin',
        status: 'online',
        isCurrent: false,
        isLocal: false,
        selectable: true,
      },
      {
        key: 'local',
        hostId: null,
        clientHostId: null,
        name: 'Amigoer',
        platform: 'darwin',
        status: 'online',
        isCurrent: true,
        isLocal: true,
        selectable: true,
      },
      {
        key: 'host_wsl',
        hostId: 'host_wsl',
        clientHostId: 'host_wsl',
        name: 'Ubuntu Dev',
        platform: 'linux',
        status: 'standby',
        isCurrent: false,
        isLocal: false,
        selectable: true,
        aliases: ['Ubuntu-24.04'],
      },
    ]

    const empty = filterMentionableHosts(rows, '')
    expect(empty.map((r) => r.key)).toEqual(['local', 'host_friend', 'host_wsl', 'host_off'])

    expect(filterMentionableHosts(rows, 'friend').map((r) => r.key)).toEqual(['host_friend'])
    expect(filterMentionableHosts(rows, '本机').map((r) => r.key)).toEqual(['local'])
    expect(filterMentionableHosts(rows, 'ubuntu-24').map((r) => r.key)).toEqual(['host_wsl'])
    expect(filterMentionableHosts(rows, 'linux').map((r) => r.key)).toEqual([
      'host_wsl',
      'host_off',
    ])
  })
})
