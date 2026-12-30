import { expect, it, onTestFinished } from 'vitest'
import type { Locale } from '@shared/locale'
import type { MarketServer } from '@shared/marketplace'
import { McpProblems } from '../host/mcp-problems'
import { currentLocale, setLocale } from '../i18n'
import type { Live } from './live'
import { mcpNote, mcpNotices } from './mcp-notices'

it.each([
  ['en', 'project:abc', 'Review', 'Marketplace'],
  ['en', 'manual:abc', 'Marketplace', 'Review'],
  ['zh-CN', 'project:abc', '「查看」', '市场'],
  ['zh-CN', 'manual:abc', '市场', '「查看」'],
] as const)('routes held tool review in %s for %s', (locale, id, target, wrong) => {
  const previous = currentLocale() as Locale
  onTestFinished(() => {
    setLocale(previous)
  })
  setLocale(locale)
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
  const record = { agentId: 'codex', acpSessionId: 'acp' }
  const live = { id: 'session', record, mcpTold: new Map(), mcpNoticed: new Set() } as Live

  const notices = mcpNotices(live, null, deps)
  expect(notices).toHaveLength(1)
  expect(notices[0].description).toContain(target)
  expect(notices[0].description).not.toContain(wrong)

  const note = mcpNote(live, 'turn', deps)
  const project = id === 'project:abc'
  expect(note).toContain(project ? 'Review' : 'Marketplace')
  expect(note).not.toContain(project ? 'Marketplace' : 'Review')
})

it('deduplicates held tools separately for global and project servers with the same name', () => {
  const held = {
    server: 'demo',
    why: 'held' as const,
    tools: ['read'],
    serverId: 'manual:abc',
    batch: 'first',
    project: false,
  }
  const problems = [held]
  const mcp = { problems: () => problems }
  const agents = { name: () => 'Codex' }
  const deps = { mcp, agents } as unknown as Parameters<typeof mcpNotices>[2]
  const record = { agentId: 'codex', acpSessionId: 'acp' }
  const live = { id: 'session', record, mcpTold: new Map(), mcpNoticed: new Set() } as Live

  expect(mcpNotices(live, null, deps)).toHaveLength(1)
  expect(mcpNote(live, 'first', deps)).toContain('Marketplace')

  problems.push({ ...held, serverId: 'project:abc', project: true })
  expect(mcpNotices(live, null, deps)).toHaveLength(1)
  const note = mcpNote(live, 'second', deps)
  expect(note).toContain('Review')
  expect(note).not.toContain('Marketplace')

  expect(mcpNotices(live, null, deps)).toHaveLength(0)
  expect(mcpNote(live, 'third', deps)).toBeNull()
})
