import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HARNESS_IDS } from '@shared/agents'
import { scopeOfLevel } from '@shared/bot-grants'
import type { Platform } from '@shared/platform'
import type { ToolKind } from '@shared/thread'
import {
  askingModeForScope,
  prepareScopeCheck,
  resolvedScopeAnswer,
  scopeAnswer,
  withinResolvedScope,
  withinScope,
  type ScopeFs,
} from './scope'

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

  it('starts each scope in one mode for every harness', () => {
    const levels = ['read', 'edit', 'commands'] as const
    const modes = Object.fromEntries(
      HARNESS_IDS.map((id) => [id, levels.map((level) => askingModeForScope(id, level))]).filter(
        ([, values]) => (values as (string | null)[]).some(Boolean),
      ),
    )
    expect(modes).toEqual({
      'claude-code': ['default', 'default', 'default'],
      codex: ['read-only', 'workspace-write', 'workspace-write'],
      codebuddy: ['default', 'default', 'default'],
      antigravity: ['default', 'default', 'default'],
      grok: ['default', 'default', 'default'],
      pi: ['default', 'default', 'default'],
      omp: ['plan', 'default', 'default'],
      deepseek: ['read-only', 'workspace-write', 'workspace-write'],
      opencode: ['plan', 'build', 'build'],
      zcode: ['plan', 'edit', 'build'],
      trae: ['plan', 'default', 'default'],
      doubao: ['plan', 'default', 'default'],
      'gitlab-duo': ['plan', 'build', 'build'],
      cline: ['plan', null, null],
      'fake-agent': ['ask', 'ask', 'ask'],
    })
  })
})

describe('withinScope .git segment protection across case variations and nested repos', () => {
  it('blocks .git, .GIT, and .Git writes on darwin and win32 while keeping ordinary filenames allowed', () => {
    for (const kind of ['edit', 'delete', 'move'] as const) {
      for (const target of [
        '/work/app/.git',
        '/work/app/.git/config',
        '/work/app/.GIT/config',
        '/work/app/.Git/hooks/post-checkout',
        '.GIT/hooks/pre-commit',
      ]) {
        expect(
          withinScope(
            { level: 'commands', web: true },
            '/work/app',
            { toolKind: kind, locations: [target] },
            'darwin',
          ),
          `darwin ${kind} ${target}`,
        ).toBe(false)
      }
      for (const target of [
        'C:\\work\\app\\.git',
        'C:\\work\\app\\.git\\config',
        'C:\\work\\app\\.GIT\\hooks\\post-checkout',
        'C:\\work\\app\\.Git\\HEAD',
        'C:\\work\\app\\.git.\\config',
        'C:\\work\\app\\.git \\config',
      ]) {
        expect(
          withinScope(
            { level: 'commands', web: true },
            'C:\\work\\app',
            { toolKind: kind, locations: [target] },
            'win32',
          ),
          `win32 ${kind} ${target}`,
        ).toBe(false)
      }
    }

    // Ordinary files whose names only contain ".git" as a substring remain editable.
    for (const allowed of [
      '/work/app/.gitignore',
      '/work/app/.gitattributes',
      '/work/app/.github/workflows/ci.yml',
      '/work/app/my.git.txt',
      '/work/app/bare.git/README.md',
    ]) {
      expect(
        withinScope(
          { level: 'edit', web: false },
          '/work/app',
          { toolKind: 'edit', locations: [allowed] },
          'darwin',
        ),
        `darwin allow ${allowed}`,
      ).toBe(true)
    }
    for (const allowed of [
      'C:\\work\\app\\.gitignore',
      'C:\\work\\app\\my.git.txt',
      'C:\\work\\app\\.github\\workflows\\ci.yml',
    ]) {
      expect(
        withinScope(
          { level: 'edit', web: false },
          'C:\\work\\app',
          { toolKind: 'edit', locations: [allowed] },
          'win32',
        ),
        `win32 allow ${allowed}`,
      ).toBe(true)
    }

    // Reads inside .git remain allowed; non-darwin/non-win32 platforms stay case-sensitive for non-.git names.
    expect(
      withinScope(
        { level: 'read', web: false },
        '/work/app',
        { toolKind: 'read', locations: ['/work/app/.GIT/config'] },
        'darwin',
      ),
    ).toBe(true)
    expect(
      withinScope(
        { level: 'edit', web: false },
        '/work/app',
        { toolKind: 'edit', locations: ['/work/app/.GIT/config'] },
        'linux',
      ),
    ).toBe(true)
  })

  it('blocks nested .git writes under both projectPath and writeRoots on all platforms', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(
        withinScope(
          { level: 'commands', web: true },
          '/workspace',
          { toolKind: 'edit', locations: ['/workspace/subrepo/.git/config'] },
          platform,
        ),
      ).toBe(false)
      expect(
        withinScope(
          { level: 'commands', web: true },
          '/workspace',
          { toolKind: 'delete', locations: ['/workspace/packages/child/.git'] },
          platform,
        ),
      ).toBe(false)
      expect(
        withinScope(
          { level: 'commands', web: true },
          '/workspace',
          { toolKind: 'edit', locations: ['/shared/extra/nested/.git/hooks/post-checkout'] },
          platform,
          ['/shared/extra'],
          { writeRoots: ['/shared/extra'] },
        ),
      ).toBe(false)
      expect(
        withinScope(
          { level: 'commands', web: true },
          '/workspace',
          { toolKind: 'edit', locations: ['/shared/extra/nested/src/index.ts'] },
          platform,
          ['/shared/extra'],
          { writeRoots: ['/shared/extra'] },
        ),
      ).toBe(true)
    }
    expect(
      withinScope(
        { level: 'commands', web: true },
        '/workspace',
        { toolKind: 'edit', locations: ['/shared/extra/nested/.GIT/config'] },
        'darwin',
        ['/shared/extra'],
        { writeRoots: ['/shared/extra'] },
      ),
    ).toBe(false)
    expect(
      withinScope(
        { level: 'commands', web: true },
        'C:\\workspace',
        { toolKind: 'edit', locations: ['C:\\shared\\subrepo\\.Git\\config'] },
        'win32',
        ['C:\\shared'],
        { writeRoots: ['C:\\shared'] },
      ),
    ).toBe(false)
  })

  it('rejects malformed or ambiguous locations fail-closed', () => {
    expect(
      withinScope(
        { level: 'edit', web: false },
        '/work/app',
        { toolKind: 'edit', locations: [''] },
        'darwin',
      ),
    ).toBe(false)
    expect(
      withinScope(
        { level: 'edit', web: false },
        '/work/app',
        { toolKind: 'edit', locations: ['file://evil.host/work/app/a.ts'] },
        'darwin',
      ),
    ).toBe(false)
    expect(
      withinScope(
        { level: 'edit', web: false },
        'C:\\work\\app',
        { toolKind: 'edit', locations: ['\\Windows\\System32\\drivers\\etc\\hosts'] },
        'win32',
      ),
    ).toBe(false)
    expect(
      withinScope(
        { level: 'edit', web: false },
        'C:\\work\\app',
        { toolKind: 'edit', locations: ['C:relative.txt'] },
        'win32',
      ),
    ).toBe(false)
  })
})

describe('withinResolvedScope / resolvedScopeAnswer filesystem identity enforcement', () => {
  const tempDirs: string[] = []
  const platform = process.platform as Platform

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function makeFixture() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-scope-'))
    tempDirs.push(root)
    const project = path.join(root, 'project')
    const aliasProject = path.join(root, 'alias-project')
    const writeRoot = path.join(root, 'shared-write')
    const aliasWriteRoot = path.join(root, 'alias-write')
    const readRoot = path.join(root, 'shared-read')
    const outside = path.join(root, 'outside')
    const outsideSub = path.join(outside, 'sub')

    await Promise.all([
      mkdir(path.join(project, 'src'), { recursive: true }),
      mkdir(path.join(project, '.git', 'hooks'), { recursive: true }),
      mkdir(path.join(project, 'subrepo', '.git'), { recursive: true }),
      mkdir(path.join(writeRoot, 'docs'), { recursive: true }),
      mkdir(path.join(writeRoot, 'child-repo', '.git'), { recursive: true }),
      mkdir(readRoot, { recursive: true }),
      mkdir(outsideSub, { recursive: true }),
    ])
    await Promise.all([
      writeFile(path.join(project, 'src', 'app.ts'), 'export const ok = true\n'),
      writeFile(path.join(project, '.git', 'config'), '[core]\n'),
      writeFile(path.join(project, 'subrepo', '.git', 'config'), '[core]\n'),
      writeFile(path.join(writeRoot, 'docs', 'plan.md'), '# plan\n'),
      writeFile(path.join(writeRoot, 'child-repo', '.git', 'config'), '[core]\n'),
      writeFile(path.join(readRoot, 'guide.md'), '# guide\n'),
      writeFile(path.join(outside, 'secret.txt'), 'secret\n'),
      writeFile(path.join(outsideSub, 'nested.txt'), 'nested\n'),
    ])
    await Promise.all([
      symlink(project, aliasProject),
      symlink(writeRoot, aliasWriteRoot),
      symlink(path.join(outside, 'secret.txt'), path.join(project, 'escape-file')),
      symlink(outside, path.join(project, 'escape-dir')),
      symlink(outsideSub, path.join(project, 'escape-sub')),
      symlink(outside, path.join(writeRoot, 'escape-write-dir')),
      symlink(path.join(project, '.git', 'config'), path.join(project, 'git-file-link')),
      symlink(path.join(project, '.git'), path.join(project, 'git-dir-link')),
      symlink(path.join(project, 'subrepo', '.git'), path.join(project, 'nested-git-link')),
      symlink(path.join(outside, 'missing-target.txt'), path.join(project, 'dangling-link')),
      symlink(path.join(outside, 'missing-dir'), path.join(project, 'dangling-dir')),
      symlink(path.join(project, 'loop-b'), path.join(project, 'loop-a')),
      symlink(path.join(project, 'loop-a'), path.join(project, 'loop-b')),
      symlink(path.join(project, 'src', 'app.ts'), path.join(project, 'in-project-link')),
    ])

    return {
      root,
      project,
      aliasProject,
      writeRoot,
      aliasWriteRoot,
      readRoot,
      outside,
    }
  }

  it('denies symlinks escaping projectPath or writeRoots and symlinks into .git', async () => {
    const f = await makeFixture()
    const check = (toolKind: ToolKind, locations: string[], extra?: { writeRoots?: string[] }) =>
      resolvedScopeAnswer(
        { level: 'commands', web: true },
        f.project,
        { toolKind, locations, options: ALLOW },
        platform,
        [f.readRoot],
        extra,
      )

    // Escaping symlinks under projectPath are denied for both reads and edits, including new tails
    // and `<symlink>/..` traversal.
    expect(check('read', [path.join(f.project, 'escape-file')])).toBeNull()
    expect(check('edit', [path.join(f.project, 'escape-file')])).toBeNull()
    expect(check('edit', [path.join(f.project, 'escape-dir', 'new-file.txt')])).toBeNull()
    expect(check('delete', ['escape-dir/secret.txt'])).toBeNull()
    expect(
      check('edit', [`${f.project}${path.sep}escape-sub${path.sep}..${path.sep}secret.txt`]),
    ).toBeNull()
    expect(check('edit', ['escape-sub/../new-secret.txt'])).toBeNull()
    if (platform === 'darwin') {
      expect(check('edit', [path.join(f.project, '.GIT', 'config')])).toBeNull()
      expect(check('edit', [path.join(f.project, '.Git', 'hooks', 'post-checkout')])).toBeNull()
    }

    // Escaping symlinks under writeRoots are denied.
    expect(
      check('edit', [path.join(f.writeRoot, 'escape-write-dir', 'secret.txt')], {
        writeRoots: [f.writeRoot],
      }),
    ).toBeNull()
    expect(
      check('edit', [path.join(f.writeRoot, 'escape-write-dir', 'new.txt')], {
        writeRoots: [f.writeRoot],
      }),
    ).toBeNull()

    // Symlinks pointing into top-level or nested .git are denied for edits/deletes, allowed for read.
    expect(check('edit', [path.join(f.project, 'git-file-link')])).toBeNull()
    expect(check('delete', [path.join(f.project, 'git-file-link')])).toBeNull()
    expect(
      check('edit', [path.join(f.project, 'git-dir-link', 'hooks', 'post-checkout')]),
    ).toBeNull()
    expect(check('edit', [path.join(f.project, 'nested-git-link', 'config')])).toBeNull()
    expect(check('read', [path.join(f.project, 'git-file-link')])).toBe('allow')

    // Nested .git directly under writeRoots is denied.
    expect(
      check('edit', [path.join(f.writeRoot, 'child-repo', '.git', 'config')], {
        writeRoots: [f.writeRoot],
      }),
    ).toBeNull()
  })

  it('allows existing files, new files under valid ancestors, and aliased project/write roots', async () => {
    const f = await makeFixture()

    // Existing file, in-project symlink, and nested new file under existing ancestor.
    expect(
      resolvedScopeAnswer(
        { level: 'edit', web: false },
        f.project,
        { toolKind: 'edit', locations: [path.join(f.project, 'src', 'app.ts')], options: ALLOW },
        platform,
      ),
    ).toBe('allow')
    expect(
      resolvedScopeAnswer(
        { level: 'edit', web: false },
        f.project,
        { toolKind: 'edit', locations: [path.join(f.project, 'in-project-link')], options: ALLOW },
        platform,
      ),
    ).toBe('allow')
    expect(
      resolvedScopeAnswer(
        { level: 'edit', web: false },
        f.project,
        {
          toolKind: 'edit',
          locations: [path.join(f.project, 'src', 'brand-new', 'file.ts')],
          options: ALLOW,
        },
        platform,
      ),
    ).toBe('allow')
    expect(
      resolvedScopeAnswer(
        { level: 'edit', web: false },
        f.project,
        { toolKind: 'edit', locations: ['src/../src/new-via-dotdot.ts'], options: ALLOW },
        platform,
      ),
    ).toBe('allow')

    // Aliased projectPath and aliased writeRoots match canonical and alias paths alike.
    expect(
      resolvedScopeAnswer(
        { level: 'edit', web: false },
        f.aliasProject,
        { toolKind: 'edit', locations: [path.join(f.project, 'src', 'app.ts')], options: ALLOW },
        platform,
      ),
    ).toBe('allow')
    expect(
      resolvedScopeAnswer(
        { level: 'edit', web: false },
        f.aliasProject,
        {
          toolKind: 'edit',
          locations: [path.join(f.aliasProject, 'src', 'new.ts')],
          options: ALLOW,
        },
        platform,
      ),
    ).toBe('allow')
    expect(
      resolvedScopeAnswer(
        { level: 'edit', web: false },
        f.project,
        {
          toolKind: 'edit',
          locations: [path.join(f.aliasWriteRoot, 'docs', 'new-plan.md')],
          options: ALLOW,
        },
        platform,
        [f.readRoot],
        { writeRoots: [f.writeRoot] },
      ),
    ).toBe('allow')
    expect(
      resolvedScopeAnswer(
        { level: 'edit', web: false },
        f.project,
        {
          toolKind: 'edit',
          locations: [path.join(f.writeRoot, 'docs', 'plan.md')],
          options: ALLOW,
        },
        platform,
        [f.readRoot],
        { writeRoots: [f.aliasWriteRoot] },
      ),
    ).toBe('allow')
  })

  it('fails closed on dangling symlinks, symlink loops, unresolvable roots, and filesystem errors', async () => {
    const f = await makeFixture()

    expect(
      withinResolvedScope(
        { level: 'commands', web: true },
        f.project,
        { toolKind: 'edit', locations: [path.join(f.project, 'dangling-link')] },
        platform,
      ),
    ).toBe(false)
    expect(
      withinResolvedScope(
        { level: 'commands', web: true },
        f.project,
        { toolKind: 'edit', locations: [`${path.join(f.project, 'dangling-link')}${path.sep}`] },
        platform,
      ),
    ).toBe(false)
    expect(
      withinResolvedScope(
        { level: 'commands', web: true },
        f.project,
        { toolKind: 'edit', locations: [path.join(f.project, 'dangling-dir', 'new.txt')] },
        platform,
      ),
    ).toBe(false)
    expect(
      withinResolvedScope(
        { level: 'commands', web: true },
        f.project,
        { toolKind: 'edit', locations: [path.join(f.project, 'loop-a')] },
        platform,
      ),
    ).toBe(false)
    expect(
      withinResolvedScope(
        { level: 'commands', web: true },
        f.project,
        {
          toolKind: 'edit',
          locations: [
            `${f.project}${path.sep}missing-dir${path.sep}..${path.sep}src${path.sep}app.ts`,
          ],
        },
        platform,
      ),
    ).toBe(false)
    expect(
      withinResolvedScope(
        { level: 'commands', web: true },
        f.project,
        { toolKind: 'edit', locations: [path.join(f.project, 'src', 'app.ts', 'child.ts')] },
        platform,
      ),
    ).toBe(false)
    expect(
      withinResolvedScope(
        { level: 'commands', web: true },
        path.join(f.root, 'does-not-exist'),
        { toolKind: 'edit', locations: [path.join(f.root, 'does-not-exist', 'a.ts')] },
        platform,
      ),
    ).toBe(false)

    // Non-ENOENT errors such as EACCES fail closed.
    const eaccesFs: ScopeFs = {
      realpath: (target) => {
        if (target === f.project) return f.project
        const err = Object.assign(new Error('denied'), { code: 'EACCES' })
        throw err
      },
      lstat: () => {
        const err = Object.assign(new Error('denied'), { code: 'EACCES' })
        throw err
      },
    }
    expect(
      prepareScopeCheck(
        f.project,
        [path.join(f.project, 'src', 'app.ts')],
        platform,
        [],
        undefined,
        eaccesFs,
      ),
    ).toBeNull()
    expect(
      withinResolvedScope(
        { level: 'commands', web: true },
        f.project,
        { toolKind: 'edit', locations: [path.join(f.project, 'src', 'app.ts')] },
        platform,
        [],
        undefined,
        eaccesFs,
      ),
    ).toBe(false)
  })
})
