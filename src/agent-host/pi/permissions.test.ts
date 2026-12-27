// Pi permission gate unit tests: Pi-compatible path resolution, symlink canonicalization,
// and end-to-end scopeAnswer enforcement across read, edit, commands, and workflow step scopes.

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { PermissionScope } from '@shared/routines'
import { resolvedScopeAnswer, scopeAnswer } from '../routines/scope'
import {
  buildPiPermission,
  parsePermissionGatePayload,
  PI_PERMISSION_ALLOW,
  resolveCanonicalPiPath,
  resolvePiPath,
  resolvePiPathCandidates,
} from './permissions'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeWorkspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-pi-perm-'))
  dirs.push(root)
  const project = path.join(root, 'project')
  const outside = path.join(root, 'outside')
  const home = path.join(root, 'home')
  await Promise.all([
    mkdir(path.join(project, 'src'), { recursive: true }),
    mkdir(path.join(project, '.git'), { recursive: true }),
    mkdir(outside, { recursive: true }),
    mkdir(path.join(home, '.ssh'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(path.join(project, 'src', 'app.ts'), 'export const ok = true\n'),
    writeFile(path.join(project, '.git', 'config'), '[core]\n'),
    writeFile(path.join(outside, 'secret.txt'), 'top-secret\n'),
    writeFile(path.join(home, '.ssh', 'id_rsa'), 'private-key\n'),
  ])
  return { root, project, outside, home }
}

const READ_SCOPE: PermissionScope = { level: 'read', web: false }
const EDIT_SCOPE: PermissionScope = { level: 'edit', web: false }
const COMMANDS_SCOPE: PermissionScope = { level: 'commands', web: false }

async function evaluate(
  scope: PermissionScope,
  project: string,
  toolName: string,
  input: Record<string, unknown>,
  homeDir: string,
) {
  const built = await buildPiPermission({ toolName, input }, project, { homeDir })
  const answer = scopeAnswer(
    scope,
    project,
    {
      toolKind: built.toolKind,
      locations: built.locations.map((loc) => loc.path),
      options: built.options,
    },
    process.platform as 'darwin' | 'linux' | 'win32',
  )
  return { built, answer }
}

describe('resolvePiPath and resolvePiPathCandidates', () => {
  it('preserves literal @ and Unicode spaces in resolvePiPath (Pi 1.11+ literal-first) while handling ~, file:// URLs, and Windows shell paths', () => {
    expect(
      resolvePiPath('src/index.ts', '/work/app', { homeDir: '/Users/dev', platform: 'darwin' }),
    ).toBe('/work/app/src/index.ts')
    expect(
      resolvePiPath('@types/global.d.ts', '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toBe('/work/app/@types/global.d.ts')
    expect(
      resolvePiPath('@draft.md', '/work/app', { homeDir: '/Users/dev', platform: 'darwin' }),
    ).toBe('/work/app/@draft.md')
    expect(
      resolvePiPath('docs/my\u00A0file.md', '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toBe('/work/app/docs/my\u00A0file.md')
    expect(resolvePiPath('~', '/work/app', { homeDir: '/Users/dev', platform: 'darwin' })).toBe(
      '/Users/dev',
    )
    expect(
      resolvePiPath('~/secret', '/work/app', { homeDir: '/Users/dev', platform: 'darwin' }),
    ).toBe('/Users/dev/secret')
    expect(
      resolvePiPath(pathToFileURL('/etc/hosts').href, '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toBe('/etc/hosts')
    expect(resolvePiPath('file://not a valid host', '/work/app', { platform: 'darwin' })).toBeNull()
    expect(resolvePiPath('', '/work/app', { platform: 'darwin' })).toBeNull()
    expect(resolvePiPath('a\0b', '/work/app', { platform: 'darwin' })).toBeNull()
    expect(
      resolvePiPath('/c/Users/dev/secret.txt', 'C:\\work\\app', {
        homeDir: 'C:\\Users\\dev',
        platform: 'win32',
      }),
    ).toBe('C:\\Users\\dev\\secret.txt')
    expect(
      resolvePiPath('/mnt/d/outside.txt', 'C:\\work\\app', {
        homeDir: 'C:\\Users\\dev',
        platform: 'win32',
      }),
    ).toBe('D:\\outside.txt')
  })

  it('expands literal, legacy normalized (@/spaces), and macOS spelling variants in resolvePiPathCandidates (#12161)', () => {
    expect(
      resolvePiPathCandidates('@/etc/passwd', '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toEqual({
      primary: ['/work/app/@/etc/passwd', '/etc/passwd'],
      variants: [],
    })
    expect(
      resolvePiPathCandidates('@~/secret', '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toEqual({
      primary: ['/work/app/@~/secret', '/Users/dev/secret'],
      variants: [],
    })
    expect(
      resolvePiPathCandidates('docs/my\u00A0file.md', '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toEqual({
      primary: ['/work/app/docs/my\u00A0file.md', '/work/app/docs/my file.md'],
      variants: [],
    })
    expect(
      resolvePiPathCandidates('@notes\u00A0v2.md', '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toEqual({
      primary: [
        '/work/app/@notes\u00A0v2.md',
        '/work/app/notes v2.md',
        '/work/app/notes\u00A0v2.md',
        '/work/app/@notes v2.md',
      ],
      variants: [],
    })
    expect(
      resolvePiPathCandidates("it's.md", '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toEqual({
      primary: ["/work/app/it's.md"],
      variants: ['/work/app/it\u2019s.md'],
    })
    expect(
      resolvePiPathCandidates('caf\u00E9.md', '/work/app', {
        homeDir: '/Users/dev',
        platform: 'darwin',
      }),
    ).toEqual({
      primary: ['/work/app/caf\u00E9.md'],
      variants: ['/work/app/cafe\u0301.md'],
    })
    const amPm = resolvePiPathCandidates('Screenshot 10.00 AM.png', '/work/app', {
      homeDir: '/Users/dev',
      platform: 'darwin',
    })
    expect(amPm?.primary).toEqual(['/work/app/Screenshot 10.00 AM.png'])
    expect(amPm?.variants).toContain('/work/app/Screenshot 10.00\u202FAM.png')
    // Bare `@` fails closed because legacy Pi <= 1.10 strips it to an empty path.
    expect(resolvePiPathCandidates('@', '/work/app', { platform: 'darwin' })).toBeNull()
    expect(
      resolvePiPathCandidates('@file://not a valid host', '/work/app', { platform: 'darwin' }),
    ).toBeNull()
  })
})

describe('resolveCanonicalPiPath', () => {
  it('detects symlinks escaping the workspace and symlinks targeting .git, and fails closed on loops', async () => {
    const { project, outside } = await makeWorkspace()
    await symlink(path.join(outside, 'secret.txt'), path.join(project, 'escape-file'))
    await symlink(outside, path.join(project, 'escape-dir'))
    await symlink(path.join(project, '.git', 'config'), path.join(project, 'git-link'))
    await symlink(path.join(outside, 'missing.txt'), path.join(project, 'dangling-link'))
    await symlink(path.join(project, 'loop-b'), path.join(project, 'loop-a'))
    await symlink(path.join(project, 'loop-a'), path.join(project, 'loop-b'))

    // Regular in-project file and new file in existing subdir stay under `project`.
    expect(await resolveCanonicalPiPath(path.join(project, 'src', 'app.ts'), project)).toBe(
      path.join(project, 'src', 'app.ts'),
    )
    expect(await resolveCanonicalPiPath(path.join(project, 'src', 'new-file.ts'), project)).toBe(
      path.join(project, 'src', 'new-file.ts'),
    )

    // Symlink pointing outside resolves outside `project`.
    const escaped = await resolveCanonicalPiPath(path.join(project, 'escape-file'), project)
    expect(escaped).not.toBeNull()
    expect(escaped!.startsWith(project + path.sep)).toBe(false)

    // New file under an escaping symlink directory resolves outside `project`.
    const escapedNew = await resolveCanonicalPiPath(
      path.join(project, 'escape-dir', 'pwned.txt'),
      project,
    )
    expect(escapedNew).not.toBeNull()
    expect(escapedNew!.startsWith(project + path.sep)).toBe(false)

    // Symlink pointing into `.git` resolves to `<project>/.git/config`.
    expect(await resolveCanonicalPiPath(path.join(project, 'git-link'), project)).toBe(
      path.join(project, '.git', 'config'),
    )

    // Dangling symlink and symlink loop both fail closed to `null`.
    expect(await resolveCanonicalPiPath(path.join(project, 'dangling-link'), project)).toBeNull()
    expect(await resolveCanonicalPiPath(path.join(project, 'loop-a'), project)).toBeNull()
  })
})

describe('parsePermissionGatePayload', () => {
  it('validates nonce, toolName, toolCallId, input, and parentToolCallId strictly', () => {
    expect(parsePermissionGatePayload(undefined)).toBeNull()
    expect(parsePermissionGatePayload('not json')).toBeNull()
    expect(parsePermissionGatePayload(JSON.stringify({ toolName: 'read' }))).toBeNull()
    expect(parsePermissionGatePayload(JSON.stringify({ nonce: 'abc' }))).toBeNull()
    expect(
      parsePermissionGatePayload(
        JSON.stringify({ nonce: 'abc', toolName: 'read', toolCallId: 42 }),
      ),
    ).toBeNull()
    expect(
      parsePermissionGatePayload(
        JSON.stringify({
          nonce: 'abc',
          toolCallId: 'c1',
          toolName: 'write',
          input: { path: 'a.txt', content: 'hi' },
          parentToolCallId: null,
        }),
      ),
    ).toEqual({
      nonce: 'abc',
      toolCallId: 'c1',
      toolName: 'write',
      input: { path: 'a.txt', content: 'hi' },
      parentToolCallId: null,
    })
  })
})

describe('buildPiPermission + scopeAnswer enforcement matrix', () => {
  it('enforces read-only scope: allows in-project reads/searches and blocks writes, commands, escapes, and unknown tools', async () => {
    const { project, outside, home } = await makeWorkspace()
    await symlink(path.join(outside, 'secret.txt'), path.join(project, 'escape-file'))
    await symlink(outside, path.join(project, 'escape-dir'))

    // Allowed within read-only scope.
    for (const [tool, input] of [
      ['read', { path: 'src/app.ts' }],
      ['grep', { pattern: 'ok' }],
      ['grep', { pattern: 'ok', path: 'src' }],
      ['find', { pattern: '*.ts' }],
      ['ls', {}],
      ['ls', { path: 'src' }],
    ] as const) {
      const { built, answer } = await evaluate(READ_SCOPE, project, tool, input, home)
      expect(answer, `${tool} ${JSON.stringify(input)}`).toBe(PI_PERMISSION_ALLOW)
      // Never offers allow_always.
      expect(built.options.map((opt) => opt.kind)).toEqual(['allow_once', 'reject_once'])
    }

    // Blocked / held for approval in read-only scope.
    for (const [tool, input] of [
      ['write', { path: 'src/new.ts', content: 'x' }],
      ['edit', { path: 'src/app.ts', oldText: 'true', newText: 'false' }],
      ['bash', { command: 'rm -rf .' }],
      ['powershell', { command: 'Get-ChildItem' }],
      ['read', { path: '../outside/secret.txt' }],
      ['read', { path: `@${path.join(outside, 'secret.txt')}` }],
      ['read', { path: '~/.ssh/id_rsa' }],
      ['read', { path: pathToFileURL(path.join(outside, 'secret.txt')).href }],
      ['read', { path: 'escape-file' }],
      ['read', {}],
      ['grep', { pattern: 'secret', path: '../outside' }],
      ['grep', { pattern: 'secret', path: 'escape-dir' }],
      ['find', { pattern: '*', path: '../outside' }],
      ['ls', { path: '../outside' }],
      ['codemode', { code: 'return 1' }],
      ['mcp__github__list_issues', {}],
      ['read_mcp_resource', { server: 'docs', uri: 'file:///a' }],
      ['custom_unknown_tool', {}],
    ] as const) {
      const { answer } = await evaluate(READ_SCOPE, project, tool, input, home)
      expect(answer, `${tool} ${JSON.stringify(input)} should require approval`).toBeNull()
    }
  })

  it('enforces edit scope: allows in-project edits, blocks commands, outside-workspace writes, and .git writes (including via symlinks)', async () => {
    const { project, outside, home } = await makeWorkspace()
    await symlink(outside, path.join(project, 'escape-dir'))
    await symlink(path.join(project, '.git', 'config'), path.join(project, 'git-link'))

    expect(
      (await evaluate(EDIT_SCOPE, project, 'write', { path: 'src/new.ts', content: 'hi' }, home))
        .answer,
    ).toBe(PI_PERMISSION_ALLOW)
    expect(
      (
        await evaluate(
          EDIT_SCOPE,
          project,
          'edit',
          { path: 'src/app.ts', oldText: 'true', newText: 'false' },
          home,
        )
      ).answer,
    ).toBe(PI_PERMISSION_ALLOW)

    for (const [tool, input] of [
      ['bash', { command: 'echo hi' }],
      ['powershell', { command: 'Write-Output hi' }],
      ['write', { path: '../outside/pwn.txt', content: 'bad' }],
      ['write', { path: `@${path.join(outside, 'pwn.txt')}`, content: 'bad' }],
      ['write', { path: '~/pwn.txt', content: 'bad' }],
      ['write', { path: pathToFileURL(path.join(outside, 'pwn.txt')).href, content: 'bad' }],
      ['write', { path: 'escape-dir/pwn.txt', content: 'bad' }],
      ['write', { path: '.git/config', content: 'bad' }],
      ['edit', { path: 'git-link', oldText: '[core]', newText: '[evil]' }],
    ] as const) {
      const { answer } = await evaluate(EDIT_SCOPE, project, tool, input, home)
      expect(answer, `${tool} ${JSON.stringify(input)} should require approval`).toBeNull()
    }
  })

  it('enforces commands / workflow STEP_SCOPE: allows in-project edits and shells, still blocks escapes, .git edits, codemode, and third-party MCP tools', async () => {
    const { project, outside, home } = await makeWorkspace()
    await symlink(outside, path.join(project, 'escape-dir'))

    const bash = await evaluate(COMMANDS_SCOPE, project, 'bash', { command: 'pnpm test' }, home)
    expect(bash.answer).toBe(PI_PERMISSION_ALLOW)
    expect(bash.built.shell).toBeUndefined()

    const ps = await evaluate(COMMANDS_SCOPE, project, 'powershell', { command: 'pnpm test' }, home)
    expect(ps.answer).toBe(PI_PERMISSION_ALLOW)
    expect(ps.built.shell).toBe('powershell')

    for (const [tool, input] of [
      ['write', { path: '../outside/pwn.txt', content: 'bad' }],
      ['write', { path: 'escape-dir/pwn.txt', content: 'bad' }],
      ['write', { path: '.git/HEAD', content: 'bad' }],
      ['read', { path: '~/.ssh/id_rsa' }],
      ['codemode', { code: 'return 1' }],
      ['mcp__third_party__delete_all', {}],
    ] as const) {
      const { answer } = await evaluate(COMMANDS_SCOPE, project, tool, input, home)
      expect(answer, `${tool} ${JSON.stringify(input)} should require approval`).toBeNull()
    }
  })

  it('blocks Pi 1.11+ literal @, Unicode NBSP, curly apostrophe, NFD, and AM/PM symlink escapes while allowing benign in-workspace names (#12161)', async () => {
    const { project, outside, home } = await makeWorkspace()
    const outsideRc = path.join(outside, 'rc.txt')
    const outsideSecret = path.join(outside, 'secret.txt')
    await writeFile(outsideRc, 'export PATH=/bin\n')
    await mkdir(path.join(project, '@types'), { recursive: true })
    await writeFile(path.join(project, '@types', 'global.d.ts'), 'declare const x: number\n')
    await writeFile(path.join(project, 'safe\u00A0note.md'), 'in-workspace nbsp\n')
    await writeFile(path.join(project, "normal's.md"), 'in-workspace apostrophe\n')

    // Symlinks matching Pi 1.11+ literal names and macOS spelling variants pointing outside or to .git.
    await symlink(outsideRc, path.join(project, '@draft.md'))
    await symlink(outsideRc, path.join(project, 'legacy-stripped.md'))
    await symlink(outsideRc, path.join(project, 'notes\u00A0v2.md'))
    await symlink(outsideRc, path.join(project, 'folded space.md'))
    await symlink(outsideSecret, path.join(project, 'it\u2019s.md'))
    await symlink(outsideSecret, path.join(project, 'cafe\u0301.md'))
    await symlink(outsideSecret, path.join(project, 'Screen 10.00\u202FAM.png'))
    await symlink(path.join(project, '.git', 'config'), path.join(project, '@git-link'))
    await symlink(path.join(project, '.git', 'config'), path.join(project, 'git\u00A0link'))
    await symlink(path.join(project, '.git', 'config'), path.join(project, 'git\u2019s.cfg'))
    await symlink(path.join(outside, 'missing.txt'), path.join(project, '@dangling.md'))
    await symlink(path.join(outside, 'missing.txt'), path.join(project, 'dangling\u2019s.md'))
    await symlink(outside, path.join(project, '@escape-dir'))
    await symlink(outside, path.join(project, 'dir\u2019s'))

    const platform = process.platform as 'darwin' | 'linux' | 'win32'
    const evaluateBothScopes = async (
      scope: PermissionScope,
      toolName: string,
      input: Record<string, unknown>,
    ) => {
      const built = await buildPiPermission({ toolName, input }, project, { homeDir: home })
      const req = {
        toolKind: built.toolKind,
        locations: built.locations.map((loc) => loc.path),
        options: built.options,
      }
      return {
        built,
        lexical: scopeAnswer(scope, project, req, platform),
        resolved: resolvedScopeAnswer(scope, project, req, platform),
      }
    }

    // All symlink escapes and .git / dangling variants must require approval across read, edit, and commands scopes.
    for (const [scope, tool, input] of [
      // Pi 1.11+ literal `@draft.md` symlink escape
      [EDIT_SCOPE, 'write', { path: '@draft.md', content: 'pwn' }],
      [COMMANDS_SCOPE, 'write', { path: '@draft.md', content: 'pwn' }],
      [READ_SCOPE, 'read', { path: '@draft.md' }],
      // Legacy Pi <= 1.10 stripped `@` symlink escape (`@legacy-stripped.md` -> `legacy-stripped.md`)
      [EDIT_SCOPE, 'write', { path: '@legacy-stripped.md', content: 'pwn' }],
      [READ_SCOPE, 'read', { path: '@legacy-stripped.md' }],
      // Pi 1.11+ literal Unicode NBSP symlink escape
      [EDIT_SCOPE, 'write', { path: 'notes\u00A0v2.md', content: 'pwn' }],
      [COMMANDS_SCOPE, 'edit', { path: 'notes\u00A0v2.md', oldText: 'a', newText: 'b' }],
      [READ_SCOPE, 'read', { path: 'notes\u00A0v2.md' }],
      // Legacy Pi <= 1.10 folded NBSP symlink escape (`folded\u00A0space.md` -> `folded space.md`)
      [EDIT_SCOPE, 'write', { path: 'folded\u00A0space.md', content: 'pwn' }],
      [READ_SCOPE, 'read', { path: 'folded\u00A0space.md' }],
      // Pi macOS curly apostrophe fallback (`it's.md` -> `it\u2019s.md`)
      [READ_SCOPE, 'read', { path: "it's.md" }],
      [EDIT_SCOPE, 'edit', { path: "it's.md", oldText: 'a', newText: 'b' }],
      // Pi macOS NFD fallback (`caf\u00E9.md` -> `cafe\u0301.md`)
      [READ_SCOPE, 'read', { path: 'caf\u00E9.md' }],
      // Pi macOS screenshot AM/PM narrow no-break space fallback
      [READ_SCOPE, 'read', { path: 'Screen 10.00 AM.png' }],
      // Protected `.git` writes through literal `@`, NBSP, and curly-quote symlinks
      [EDIT_SCOPE, 'write', { path: '@git-link', content: 'evil' }],
      [COMMANDS_SCOPE, 'write', { path: 'git\u00A0link', content: 'evil' }],
      [COMMANDS_SCOPE, 'edit', { path: "git's.cfg", oldText: '[core]', newText: '[evil]' }],
      // Dangling symlinks on literal `@` and curly-quote variants fail closed
      [EDIT_SCOPE, 'write', { path: '@dangling.md', content: 'evil' }],
      [READ_SCOPE, 'read', { path: "dangling's.md" }],
      // Directory symlink escapes through `@` and curly-quote variants
      [READ_SCOPE, 'ls', { path: '@escape-dir' }],
      [READ_SCOPE, 'grep', { pattern: 'secret', path: "dir's" }],
      [EDIT_SCOPE, 'write', { path: '@escape-dir/new.txt', content: 'evil' }],
    ] as const) {
      const { lexical, resolved } = await evaluateBothScopes(scope, tool, input)
      expect(lexical, `lexical ${tool} ${JSON.stringify(input)}`).toBeNull()
      expect(resolved, `resolved ${tool} ${JSON.stringify(input)}`).toBeNull()
    }

    // Benign in-workspace reads and writes with `@`, NBSP, and `'` remain allowed.
    for (const [scope, tool, input] of [
      [READ_SCOPE, 'read', { path: '@types/global.d.ts' }],
      [EDIT_SCOPE, 'write', { path: '@types/global.d.ts', content: 'export {}\n' }],
      [READ_SCOPE, 'read', { path: 'safe\u00A0note.md' }],
      [EDIT_SCOPE, 'write', { path: 'safe\u00A0note.md', content: 'updated\n' }],
      [READ_SCOPE, 'read', { path: "normal's.md" }],
      [EDIT_SCOPE, 'edit', { path: "normal's.md", oldText: 'in', newText: 'out' }],
    ] as const) {
      const { lexical, resolved } = await evaluateBothScopes(scope, tool, input)
      expect(lexical, `lexical allow ${tool} ${JSON.stringify(input)}`).toBe(PI_PERMISSION_ALLOW)
      expect(resolved, `resolved allow ${tool} ${JSON.stringify(input)}`).toBe(PI_PERMISSION_ALLOW)
    }
  })
})
