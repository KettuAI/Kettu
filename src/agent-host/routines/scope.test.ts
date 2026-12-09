import { describe, expect, it } from 'vitest'
import { scopeOfLevel } from '@shared/bot-grants'
import type { ToolKind } from '@shared/thread'
import { askingModeForScope, scopeAnswer } from './scope'

const ALLOW = [
  { id: 'allow', kind: 'allow_once' as const },
  { id: 'deny', kind: 'reject_once' as const },
]

function answer(
  level: 'read' | 'write' | 'commands',
  toolKind: ToolKind,
  locations: string[],
  readRoots: string[] = [],
): string | null {
  return scopeAnswer(
    scopeOfLevel(level),
    '/work/app',
    { toolKind, locations, options: ALLOW },
    'darwin',
    readRoots,
  )
}

describe('the gate a Bot session runs behind, per level', () => {
  it('allows only what the level covers inside the granted folder', () => {
    expect(answer('read', 'read', ['/work/app/a.ts'])).toBe('allow')
    expect(answer('read', 'edit', ['/work/app/a.ts'])).toBeNull()
    expect(answer('read', 'execute', ['/work/app'])).toBeNull()

    expect(answer('write', 'edit', ['/work/app/a.ts'])).toBe('allow')
    expect(answer('write', 'delete', ['/work/app/a.ts'])).toBe('allow')
    expect(answer('write', 'execute', ['/work/app'])).toBeNull()

    expect(answer('commands', 'execute', ['/work/app'])).toBe('allow')
    expect(answer('commands', 'edit', ['/work/app/.git/config'])).toBeNull()
    // The network is not a grant.
    expect(answer('read', 'fetch', [])).toBe('allow')
  })

  it('never lets a level reach outside the granted folder', () => {
    expect(answer('commands', 'edit', ['/work/other/a.ts'])).toBeNull()
    expect(answer('commands', 'read', ['/work/other/a.ts'])).toBeNull()
    expect(answer('commands', 'edit', ['../other/a.ts'])).toBeNull()
  })

  it('lets reads, and only reads, reach the other folders the Bot is granted', () => {
    const roots = ['/work/docs']
    expect(answer('commands', 'read', ['/work/docs/spec.md'], roots)).toBe('allow')
    expect(answer('commands', 'search', ['/work/docs'], roots)).toBe('allow')
    expect(answer('commands', 'edit', ['/work/docs/spec.md'], roots)).toBeNull()
    expect(answer('commands', 'execute', ['/work/docs'], roots)).toBeNull()
    expect(answer('commands', 'read', ['/work/docs-private/x'], roots)).toBeNull()
  })

  it('allows outside reads and searches when allowOutsideReads is set, without opening edits or commands', () => {
    const check = (
      level: 'read' | 'edit' | 'commands',
      toolKind: ToolKind,
      locations: string[],
      web = false,
    ) =>
      scopeAnswer(
        { level, web },
        '/work/app',
        { toolKind, locations, options: ALLOW },
        'darwin',
        [],
        { allowOutsideReads: true },
      )

    expect(check('read', 'read', ['/work/other/PAPER_TRACKER.md'])).toBe('allow')
    expect(check('read', 'search', ['/work/other'])).toBe('allow')
    expect(check('read', 'search', [])).toBe('allow')
    expect(check('commands', 'read', ['../other/PAPER_TRACKER.md'])).toBe('allow')
    // 仍须严格拦截项目外写/删/执行、项目内 .git 修改以及未开启 web 的 fetch。
    expect(check('commands', 'edit', ['/work/other/PAPER_TRACKER.md'])).toBeNull()
    expect(check('commands', 'delete', ['/work/other/PAPER_TRACKER.md'])).toBeNull()
    expect(check('commands', 'move', ['/work/other/a.md', '/work/other/b.md'])).toBeNull()
    expect(check('commands', 'execute', ['/work/other'])).toBeNull()
    expect(check('commands', 'edit', ['/work/app/.git/config'])).toBeNull()
    expect(check('read', 'fetch', [], false)).toBeNull()
    expect(check('read', 'other', ['/work/other/x'])).toBeNull()
  })

  it('allows reads, edits, deletes and commands inside writeRoots subdirectories while still protecting .git and read-only scope (#4281)', () => {
    const check = (
      level: 'read' | 'edit' | 'commands',
      toolKind: ToolKind,
      locations: string[],
      writeRoots: string[] = ['/home/hong/Share/ideas'],
    ) =>
      scopeAnswer(
        { level, web: true },
        '/home/hong/.kettu/bots/b1/workspace',
        { toolKind, locations, options: ALLOW },
        'linux',
        ['/home/hong/Share/ideas'],
        { writeRoots },
      )

    expect(check('commands', 'read', ['/home/hong/Share/ideas/sub/plan.md'])).toBe('allow')
    expect(check('commands', 'edit', ['/home/hong/Share/ideas/sub/plan.md'])).toBe('allow')
    expect(check('commands', 'delete', ['/home/hong/Share/ideas/sub/old.md'])).toBe('allow')
    expect(check('commands', 'execute', ['/home/hong/Share/ideas/sub'])).toBe('allow')
    // Must still block .git writes, sibling prefixes, and writes under a read-only scope.
    expect(check('commands', 'edit', ['/home/hong/Share/ideas/.git/config'])).toBeNull()
    expect(check('commands', 'edit', ['/home/hong/Share/ideas-other/a.md'])).toBeNull()
    expect(check('read', 'edit', ['/home/hong/Share/ideas/sub/plan.md'])).toBeNull()
    expect(check('read', 'read', ['/home/hong/Share/ideas/sub/plan.md'])).toBe('allow')
  })
})

describe('askingModeForScope', () => {
  it('maps ranked and OpenCode harnesses to their asking mode and returns null for unranked ACP harnesses', () => {
    expect(askingModeForScope('claude-code', 'read')).toBe('default')
    expect(askingModeForScope('codex', 'read')).toBe('read-only')
    expect(askingModeForScope('codex', 'edit')).toBe('workspace-write')
    expect(askingModeForScope('antigravity', 'read')).toBe('default')
    expect(askingModeForScope('antigravity~work', 'commands')).toBe('default')
    expect(askingModeForScope('grok', 'read')).toBe('default')
    expect(askingModeForScope('grok', 'commands')).toBe('default')
    expect(askingModeForScope('deepseek', 'read')).toBe('read-only')
    expect(askingModeForScope('deepseek', 'commands')).toBe('workspace-write')
    expect(askingModeForScope('opencode', 'read')).toBe('plan')
    expect(askingModeForScope('opencode', 'edit')).toBe('build')
    expect(askingModeForScope('pi', 'read')).toBe('default')
    expect(askingModeForScope('pi', 'commands')).toBe('default')
    expect(askingModeForScope('omp', 'read')).toBe('plan')
    expect(askingModeForScope('omp', 'edit')).toBe('default')
    expect(askingModeForScope('omp', 'commands')).toBe('default')
    expect(askingModeForScope('gemini', 'read')).toBeNull()
    expect(askingModeForScope('cline', 'commands')).toBeNull()
  })
})
