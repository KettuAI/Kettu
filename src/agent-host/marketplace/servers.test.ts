import { describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/agents'
import type { BotCarry } from '@shared/bot-tools'
import type { MarketServer } from '@shared/marketplace'
import { ALL_TRANSPORTS, libraryServers, type OwnServer } from './servers'

const router = { origin: 'http://127.0.0.1:1', token: 'token', allow: () => {} }

function remote(name: string, spec: Partial<MarketServer['spec']> = {}): MarketServer {
  return {
    id: `manual:${name}`,
    name,
    title: name,
    source: 'manual',
    version: null,
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url: `https://${name}.example/mcp`,
      headers: [],
      ...spec,
    } as MarketServer['spec'],
    agents: 'all',
    on: true,
  }
}

function names(
  servers: MarketServer[],
  options: { agentId?: AgentId; own?: OwnServer[]; taken?: string[] } = {},
): string[] {
  const { agentId = 'pi', ...rest } = options
  return libraryServers(servers, new Map(), agentId, ALL_TRANSPORTS, {
    platform: 'linux',
    router,
    ...rest,
  }).map((server) => server.name)
}

it("hands a Bot's session its own servers, which no other session gets", () => {
  const list = [remote('everyone'), { ...remote('chosen'), agents: [] as AgentId[] }]
  const given = (carry: BotCarry | null, also: string[] = []) =>
    libraryServers(list, new Map(), 'pi', ALL_TRANSPORTS, {
      platform: 'linux',
      router,
      carry,
      also,
    }).map((server) => server.name)
  const carry = { skills: new Set<string>(), mcp: new Set(['manual:chosen']), missing: [] }
  expect(given(null)).toEqual(['everyone'])
  expect(given({ ...carry, installed: true })).toEqual(['everyone', 'chosen'])
  expect(given({ ...carry, installed: false })).toEqual(['chosen'])
  // One a Workflow step names is handed whatever the Bot has.
  expect(given({ ...carry, mcp: new Set(), installed: false }, ['everyone'])).toEqual(['everyone'])
})

describe('the names servers are handed under', () => {
  it('leave out an mcp_ the agent adds itself, for an agent that does (#10025)', () => {
    const list = [remote('mcp_keenable'), remote('mcp-docs'), remote('github')]
    expect(names(list)).toEqual(['keenable', 'docs', 'github'])
    expect(names(list, { agentId: 'codex' })).toEqual(['mcp_keenable', 'mcp-docs', 'github'])
  })

  it('keep the prefix where the plain name is another server', () => {
    expect(names([remote('mcp_docs'), remote('docs')])).toEqual(['mcp_docs', 'docs'])
    expect(names([remote('mcp_kettu')], { taken: ['kettu'] })).toEqual(['mcp_kettu'])
    const own: OwnServer[] = [
      { name: 'My-Docs', endpoint: { type: 'http', url: 'https://other.example/mcp' } },
    ]
    expect(names([remote('mcp_my_docs')], { own })).toEqual(['mcp_my_docs'])
    expect(names([remote('mcp_')])).toEqual(['mcp_'])
  })
})

it('says which servers a session is not handed, and why (#10025)', () => {
  const skipped: string[] = []
  const servers = [
    remote('key', { headers: [{ name: 'X-Key', input: true, required: true, secret: true }] }),
    remote('sign', { oauth: { flow: 'browser' } }),
    { ...remote('off', { oauth: { flow: 'browser' } }), on: false },
    remote('fine'),
  ]
  const handed = libraryServers(servers, new Map(), 'pi', ALL_TRANSPORTS, {
    platform: 'linux',
    router,
    oauth: { access: () => null },
    skipped: (server, why) => skipped.push(`${server.name}: ${why}`),
  })
  expect(handed.map((server) => server.name)).toEqual(['fine'])
  expect(skipped).toEqual(['key: key', 'sign: sign-in'])
})

describe("a server the agent's own configuration has too (#10855)", () => {
  const same = (name: string, of = name): OwnServer => ({
    name,
    endpoint: { type: 'http', url: `https://${of}.example/mcp` },
  })
  const give = (
    agentId: AgentId,
    servers: MarketServer[],
    options: Partial<Parameters<typeof libraryServers>[4]> = {},
  ) => {
    const handed: string[] = []
    const copies: string[] = []
    const list = libraryServers(servers, new Map(), agentId, ALL_TRANSPORTS, {
      platform: 'linux',
      router,
      handed: (server, name, how) => handed.push(`${server.name} ${how} ${name}`),
      copies: (server, names) => copies.push(`${server.name}: ${names.join(', ')}`),
      ...options,
    })
    return {
      handed,
      copies,
      list: list.map((server) => [
        server.name,
        ...((server.type === 'http' && server.replaces) || []),
      ]),
    }
  }
  const agents: AgentId[] = ['claude-code', 'codex', 'pi', 'opencode', 'gemini', 'copilot']

  it('is not handed again when Kettu asks nothing more of it', () => {
    for (const agentId of agents) {
      const { list, handed } = give(agentId, [remote('docs')], { own: [same('docs')] })
      expect(list, agentId).toEqual([])
      expect(handed, agentId).toEqual(['docs own docs'])
    }
    // Not known to run its own, so it goes on getting Kettu's.
    expect(give('cursor', [remote('docs')], { own: [same('docs')] }).list).toEqual([['docs']])
  })

  it("is Kettu's to run with tools off, held back, or a value or sign-in its own lacks", () => {
    const limited = { ...remote('docs'), toolsOff: ['write'] }
    const own = [same('docs')]
    const names = (servers: MarketServer[], more = {}) => give('pi', servers, { own, ...more }).list
    const kettus = [['docs-kettu', 'docs']]
    expect(names([limited])).toEqual(kettus)
    expect(names([remote('docs')], { holds: () => true })).toEqual(kettus)
    expect(names([remote('docs', { oauth: { flow: 'browser' } })])).toEqual(kettus)
    const headers = [{ name: 'X-Team', value: 'a' }]
    expect(names([remote('docs', { headers })])).toEqual(kettus)
    const with_ = (values: Record<string, string>) => ({ own: [{ ...same('docs'), values }] })
    expect(names([remote('docs', { headers })], with_({ 'x-team': 'b' }))).toEqual(kettus)
    expect(names([remote('docs', { headers })], with_({ 'x-team': 'a' }))).toEqual([])
  })

  it("puts Kettu's in the place of the agent's own, or says that it cannot", () => {
    const limited = [{ ...remote('docs'), toolsOff: ['write'] }]
    const own = [same('docs'), same('alias', 'docs')]
    const of = (agentId: AgentId, more = {}) => {
      const { list, copies } = give(agentId, limited, { own, ...more })
      return { list, copies }
    }
    for (const agentId of ['codex', 'pi'] as const)
      expect(of(agentId), agentId).toEqual({
        list: [['docs-kettu', 'docs', 'alias']],
        copies: [],
      })
    expect(of('claude-code')).toEqual({ list: [['docs', 'alias']], copies: [] })
    expect(of('gemini')).toEqual({ list: [['docs', 'alias']], copies: ['docs: alias'] })
    expect(of('copilot').copies).toEqual(['docs: docs, alias'])
    expect(of('cursor').copies).toEqual(['docs: docs, alias'])
    const ownMcp = { sameName: 'own', leavesOut: false } as const
    expect(of('pi', { ownMcp }).copies).toEqual(['docs: docs, alias'])
  })

  it('stays beside another server of the same name', () => {
    for (const agentId of [...agents, 'cursor'] as AgentId[]) {
      const { list } = give(agentId, [remote('docs')], { own: [same('docs', 'other')] })
      expect(list, agentId).toEqual([['docs-kettu']])
    }
    // Pi counts names that differ in - and _ as one, and one that is off still has its name.
    expect(give('pi', [remote('my-docs')], { own: [same('my_docs', 'other')] }).list).toEqual([
      ['my-docs-kettu'],
    ])
    expect(give('pi', [remote('docs')], { reservedNames: ['docs'] }).list).toEqual([['docs-kettu']])
  })
})
