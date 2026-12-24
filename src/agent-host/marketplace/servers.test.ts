import { describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/agents'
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
