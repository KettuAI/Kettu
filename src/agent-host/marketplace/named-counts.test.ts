import { describe, expect, it } from 'vitest'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { NamedCounts } from './named-counts'

const local = (id: string, source: MarketServer['source'] = 'registry') => ({
  id,
  source,
  spec: { type: 'stdio' as const, command: 'npx', args: [], env: [] },
})
const remote = (id: string, source: MarketServer['source'] = 'registry') => ({
  id,
  source,
  spec: {
    type: 'http' as const,
    transport: 'streamable-http' as const,
    url: 'https://mcp.example.com/mcp',
    headers: [],
  },
})
const skill = (id: string, source: MarketSkill['source'] = 'catalog') => ({ id, source })
const nothing = { mcp: [], skills: [] }

function counts() {
  const said: string[] = []
  return { said, named: new NamedCounts((...call) => said.push(call.join(' '))) }
}

describe('NamedCounts', () => {
  it('counts a local server and a catalog skill once Kettu keeps them, and not again', () => {
    const { said, named } = counts()
    const next = { mcp: [local('io.example/one')], skills: [skill('example/skills:pdf')] }
    named.libraryChanged(nothing, next)
    named.libraryChanged(next, next)
    named.answered('io.example/one')
    expect(said).toEqual(['mcp-server io.example/one install', 'skill example/skills:pdf install'])
  })

  it('counts a remote server the first time it answers', () => {
    const { said, named } = counts()
    const next = { mcp: [remote('com.example/mcp')], skills: [] }
    named.libraryChanged(nothing, next)
    expect(said).toEqual([])
    named.answered('com.example/mcp')
    named.answered('com.example/mcp')
    expect(said).toEqual(['mcp-server com.example/mcp connect'])
  })

  it('counts nothing for a sign-in that was given up, or a server that was here before', () => {
    const { said, named } = counts()
    const next = { mcp: [remote('com.example/mcp')], skills: [] }
    named.libraryChanged(nothing, next)
    named.libraryChanged(next, nothing)
    named.answered('com.example/mcp')
    named.answered('com.example/older')
    expect(said).toEqual([])
  })

  it('never names what the user added on their own', () => {
    const { said, named } = counts()
    named.libraryChanged(nothing, {
      mcp: [local('mine', 'manual'), remote('own', 'manual'), local('kettu:1', 'kettu')],
      skills: [
        skill('local:notes', 'local'),
        skill('someone/private:notes', 'github'),
        skill('kettu:2', 'kettu'),
      ],
    })
    named.answered('own')
    expect(said).toEqual([])
  })
})
