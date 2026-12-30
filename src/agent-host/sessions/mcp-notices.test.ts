import { expect, it } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import { McpProblems } from '../host/mcp-problems'
import type { Live } from './live'
import { mcpNote, mcpNotices } from './mcp-notices'

it.each([
  ['project:abc', 'Review', 'Marketplace'],
  ['manual:abc', 'Marketplace', 'Review'],
])('routes held tool review for %s in the thread and agent prompt', (id, target, wrong) => {
  const problems = new McpProblems({
    handed: () => new Map([[id, { name: 'demo', how: 'router' }]]),
    server: () => ({ id, name: 'demo' }) as MarketServer,
    state: () => ({ state: 'idle' }),
    changes: () => {
      return { serverId: id, guard: 'hold', added: ['read'], changed: [], removed: [], since: 1 }
    },
    off: () => new Set(),
    mask: () => (text) => text,
  })
  const mcp = { problems: () => problems.of('session') }
  const agents = { name: () => 'Codex' }
  const deps = { mcp, agents } as unknown as Parameters<typeof mcpNotices>[2]
  const record = { agentId: 'codex' }
  const live = { id: 'session', record, mcpTold: new Map(), mcpNoticed: new Set() } as Live
  for (const text of [mcpNotices(live, null, deps)[0].description, mcpNote(live, 'turn', deps)]) {
    expect.soft(text).toContain(target)
    expect.soft(text).not.toContain(wrong)
  }
})

it('deduplicates held tools separately for global and project servers with the same name', () => {
  const held = { server: 'demo', why: 'held' as const, tools: ['read'], project: false }
  const problems = [held]
  const mcp = { problems: () => problems }
  const agents = { name: () => 'Codex' }
  const deps = { mcp, agents } as unknown as Parameters<typeof mcpNotices>[2]
  const record = { agentId: 'codex', acpSessionId: 'acp' }
  const live = { id: 'session', record, mcpTold: new Map(), mcpNoticed: new Set() } as Live

  expect(mcpNotices(live, null, deps)).toHaveLength(1)
  expect(mcpNote(live, 'first', deps)).toContain('Marketplace')

  problems.push({ ...held, project: true })
  expect(mcpNotices(live, null, deps)).toHaveLength(1)
  const note = mcpNote(live, 'second', deps)
  expect(note).toContain('Review')
  expect(note).not.toContain('Marketplace')

  expect(mcpNotices(live, null, deps)).toHaveLength(0)
  expect(mcpNote(live, 'third', deps)).toBeNull()
})
