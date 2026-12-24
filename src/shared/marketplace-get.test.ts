import { describe, expect, it } from 'vitest'
import {
  asksBeforeGetting,
  emptyGetQueue,
  enqueueGets,
  getVerb,
  settleGet,
  skillTrust,
  type GetFacts,
} from './marketplace-get'

const skill = (over: Partial<Extract<GetFacts, { kind: 'skill' }>> = {}): GetFacts => ({
  kind: 'skill',
  source: 'catalog',
  trust: 'official',
  allowedTools: 0,
  ...over,
})

const plugin = (over: Partial<Extract<GetFacts, { kind: 'plugin' }>> = {}): GetFacts => ({
  kind: 'plugin',
  source: 'kettu',
  native: false,
  script: false,
  mcp: false,
  allowances: 0,
  ...over,
})

describe('asksBeforeGetting', () => {
  it('gets themes and avatar packs at once', () => {
    expect(asksBeforeGetting({ kind: 'theme' })).toBe(false)
    expect(asksBeforeGetting({ kind: 'avatar-pack' })).toBe(false)
  })

  it('always asks for a workflow', () => {
    expect(asksBeforeGetting({ kind: 'workflow' })).toBe(true)
  })

  it('asks for a skill with allowed-tools, from GitHub, a folder or the community', () => {
    expect(asksBeforeGetting(skill())).toBe(false)
    expect(asksBeforeGetting(skill({ trust: 'verified' }))).toBe(false)
    expect(asksBeforeGetting(skill({ source: 'kettu', trust: 'private' }))).toBe(false)
    expect(asksBeforeGetting(skill({ allowedTools: 1 }))).toBe(true)
    expect(asksBeforeGetting(skill({ trust: 'community' }))).toBe(true)
    expect(asksBeforeGetting(skill({ source: 'kettu', trust: 'community' }))).toBe(true)
    expect(asksBeforeGetting(skill({ source: 'github' }))).toBe(true)
    expect(asksBeforeGetting(skill({ source: 'local' }))).toBe(true)
  })

  it('gets only content-only Marketplace plugins at once', () => {
    expect(asksBeforeGetting(plugin())).toBe(false)
    expect(asksBeforeGetting(plugin({ script: true }))).toBe(true)
    expect(asksBeforeGetting(plugin({ mcp: true }))).toBe(true)
    expect(asksBeforeGetting(plugin({ allowances: 1 }))).toBe(true)
    expect(asksBeforeGetting(plugin({ source: 'github' }))).toBe(true)
    expect(asksBeforeGetting(plugin({ source: 'local' }))).toBe(true)
  })

  it('always asks for a native plugin', () => {
    expect(asksBeforeGetting(plugin({ native: true }))).toBe(true)
  })

  it('asks for an MCP server only when it signs in or takes keys', () => {
    expect(asksBeforeGetting({ kind: 'mcp', signIn: false, keys: false })).toBe(false)
    expect(asksBeforeGetting({ kind: 'mcp', signIn: true, keys: false })).toBe(true)
    expect(asksBeforeGetting({ kind: 'mcp', signIn: false, keys: true })).toBe(true)
  })
})

describe('getVerb', () => {
  it('says Connect only for an MCP server that signs in', () => {
    expect(getVerb({ kind: 'mcp', signIn: true }, 'row')).toBe('connect')
    expect(getVerb({ kind: 'mcp', signIn: false }, 'row')).toBe('install')
  })

  it('says View on a workflow row and Install and approve on its page', () => {
    expect(getVerb({ kind: 'workflow' }, 'row')).toBe('view')
    expect(getVerb({ kind: 'workflow' }, 'page')).toBe('installAndApprove')
  })

  it('says Use for a theme and Install for the rest, in every place', () => {
    for (const place of ['row', 'page'] as const) {
      expect(getVerb({ kind: 'theme' }, place)).toBe('use')
      expect(getVerb({ kind: 'skill' }, place)).toBe('install')
      expect(getVerb({ kind: 'plugin' }, place)).toBe('install')
      expect(getVerb({ kind: 'avatar-pack' }, place)).toBe('install')
    }
  })
})

describe('skillTrust', () => {
  it('reads the trust older hosts leave out from official', () => {
    expect(skillTrust({ official: true })).toBe('official')
    expect(skillTrust({ official: false })).toBe('community')
    expect(skillTrust({ trust: 'verified', official: false })).toBe('verified')
    expect(skillTrust({ official: false, visibility: 'private' })).toBe('private')
  })
})

describe('get queue', () => {
  const key = (item: { id: string }) => item.id

  it('keeps every item added at once, each once, in order', () => {
    const a = { id: 'a' }
    const b = { id: 'b' }
    const c = { id: 'c' }
    const queue = enqueueGets(emptyGetQueue<{ id: string }>(), [a, b, a, c], key)
    expect(queue.entries).toEqual([a, b, c])
  })

  it('never drops a waiting item when another batch arrives', () => {
    const a = { id: 'a' }
    const b = { id: 'b' }
    let queue = enqueueGets(emptyGetQueue<{ id: string }>(), [a], key)
    queue = enqueueGets(queue, [b, { id: 'a' }], key)
    expect(queue.entries.map(key)).toEqual(['a', 'b'])
    queue = settleGet(queue, a)
    expect(queue.entries).toEqual([b])
    expect(settleGet(queue, a)).toBe(queue)
  })
})
