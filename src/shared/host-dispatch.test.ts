import { describe, expect, it, vi } from 'vitest'
import type { Project, ProjectRepository } from './agent-host'
import {
  formatTargetRepoLabel,
  needsRemoteWorktreeSettingsProbe,
  resolveRemoteHostTargetProjects,
  resolveToolAgentStatus,
  toHostTargetProject,
} from './host-dispatch'

function makeGitRepos(root: string, names: string[], sep = '/'): ProjectRepository[] {
  return [
    { path: root, name: 'mono', source: 'root', git: false },
    ...names.map((name) => ({
      path: `${root}${sep}${name}`,
      name: name.split(/[\\/]/).pop() ?? name,
      source: 'discovered' as const,
      git: true,
    })),
  ]
}

describe('host-dispatch multi-repo target helpers (#7726)', () => {
  it('formats repository labels relative to projectRoot across POSIX and Windows', () => {
    expect(formatTargetRepoLabel('/work/app', '/work/app', 'linux')).toBe('.')
    expect(formatTargetRepoLabel('/work/app/packages/web/', '/work/app/', 'darwin')).toBe(
      'packages/web',
    )
    expect(formatTargetRepoLabel('/work/app-extra', '/work/app', 'linux')).toBe('/work/app-extra')
    expect(formatTargetRepoLabel('/repo', '/', 'linux')).toBe('repo')

    expect(formatTargetRepoLabel('c:\\work\\app\\Services\\Auth', 'C:\\Work\\App', 'win32')).toBe(
      'Services/Auth',
    )
    expect(formatTargetRepoLabel('C:/Work/App', 'C:\\Work\\App', 'win32')).toBe('.')
    expect(formatTargetRepoLabel('D:\\External\\Lib', 'C:\\Work\\App', 'win32')).toBe(
      'D:\\External\\Lib',
    )
    expect(
      formatTargetRepoLabel('\\\\SERVER\\SHARE\\mono\\sub', '\\\\server\\share\\mono', 'win32'),
    ).toBe('sub')
    expect(
      formatTargetRepoLabel('//?/C:/Work/App/Services/Auth', '\\\\?\\c:\\work\\app', 'win32'),
    ).toBe('Services/Auth')
    expect(
      formatTargetRepoLabel(
        '\\\\?\\unc\\SERVER\\SHARE\\mono\\sub',
        '\\\\server\\share\\mono',
        'win32',
      ),
    ).toBe('sub')
  })

  it('propagates botsOnCurrentBranch regardless of repository-scan state (#12668)', () => {
    for (const repositories of [
      undefined,
      [],
      [{ path: 'C:\\Work\\App', name: 'App', source: 'root' as const, git: false }],
      [
        {
          path: 'C:\\Work\\App',
          name: 'App',
          source: 'root' as const,
          git: true,
          missing: true as const,
        },
      ],
      [{ path: 'C:\\Work\\App', name: 'App', source: 'root' as const, git: true }],
    ]) {
      expect(
        toHostTargetProject(
          {
            path: 'C:\\Work\\App',
            name: 'App',
            botsOnCurrentBranch: true,
            ...(repositories !== undefined ? { repositories } : {}),
          },
          'win32',
        ).botsOnCurrentBranch,
      ).toBe(true)
    }

    expect(
      toHostTargetProject(
        {
          path: 'C:\\Work\\Mono',
          name: 'Mono',
          botsOnCurrentBranch: true,
          repositories: makeGitRepos('C:\\Work\\Mono', ['api', 'web'], '\\'),
        },
        'win32',
      ),
    ).toMatchObject({
      multiRepo: true,
      botsOnCurrentBranch: true,
    })
  })

  it('omits multi-repo metadata for single-repo, non-Git, and unscanned projects', () => {
    expect(toHostTargetProject({ path: '/repo', name: 'repo' }, 'linux')).toEqual({
      path: '/repo',
      name: 'repo',
    })
    expect(
      toHostTargetProject(
        {
          path: '/repo',
          name: 'repo',
          repositories: [{ path: '/repo', name: 'repo', source: 'root', git: true }],
        },
        'linux',
      ),
    ).toEqual({ path: '/repo', name: 'repo' })
    expect(
      toHostTargetProject(
        {
          path: '/plain',
          name: 'plain',
          repositories: [
            { path: '/plain', name: 'plain', source: 'root', git: false },
            { path: '/plain/only', name: 'only', source: 'discovered', git: true },
            { path: '/plain/gone', name: 'gone', source: 'discovered', git: true, missing: true },
          ],
        },
        'linux',
      ),
    ).toEqual({ path: '/plain', name: 'plain' })
  })

  it('computes multiRepo, repositories, and defaultWorktreeRepositories for <=8, >8, and configured defaults', () => {
    // 1. <= 8 repos without configured setting -> defaultWorktreeRepositories: 'all'.
    const small = toHostTargetProject(
      {
        path: '/work/suite',
        name: 'suite',
        repositories: makeGitRepos('/work/suite', ['web', 'api', 'mobile']),
      },
      'linux',
    )
    expect(small).toEqual({
      path: '/work/suite',
      name: 'suite',
      multiRepo: true,
      repositories: ['api', 'mobile', 'web'],
      defaultWorktreeRepositories: 'all',
    })

    // 2. > 8 repos without configured setting -> defaultWorktreeRepositories: 'explicit_required'.
    const manyNames = Array.from({ length: 12 }, (_, i) => `repo-${String(i + 1).padStart(2, '0')}`)
    const largeUnconfigured = toHostTargetProject(
      {
        path: '/srv/mono',
        name: 'mono',
        repositories: makeGitRepos('/srv/mono', manyNames),
      },
      'linux',
    )
    expect(largeUnconfigured).toEqual({
      path: '/srv/mono',
      name: 'mono',
      multiRepo: true,
      repositories: manyNames,
      defaultWorktreeRepositories: 'explicit_required',
    })

    // 3. > 8 repos with project setting 'all' -> 'all'.
    const largeAll = toHostTargetProject(
      {
        path: '/srv/mono',
        name: 'mono',
        repositories: makeGitRepos('/srv/mono', manyNames),
        worktreeRepositories: 'all',
      },
      'linux',
    )
    expect(largeAll.defaultWorktreeRepositories).toBe('all')

    // 4. > 8 repos with explicit default list -> relative labels matching discovered repos.
    const largeSelected = toHostTargetProject(
      {
        path: '/srv/mono',
        name: 'mono',
        repositories: makeGitRepos('/srv/mono', manyNames),
        worktreeRepositories: ['/srv/mono/repo-09', '/srv/mono/repo-02', '/srv/mono/deleted'],
      },
      'linux',
    )
    expect(largeSelected.defaultWorktreeRepositories).toEqual(['repo-02', 'repo-09'])

    // 5. Configured empty default list -> 'explicit_required'.
    const emptyConfigured = toHostTargetProject(
      {
        path: '/work/suite',
        name: 'suite',
        repositories: makeGitRepos('/work/suite', ['web', 'api']),
        worktreeRepositories: [],
      },
      'linux',
    )
    expect(emptyConfigured.defaultWorktreeRepositories).toBe('explicit_required')
  })

  it('probes projects.worktreeSettings only for >8-repo remote projects missing worktreeRepositories', async () => {
    const manyNames = Array.from({ length: 10 }, (_, i) => `svc-${String(i + 1).padStart(2, '0')}`)
    const smallProj: Project = {
      path: '/srv/small',
      name: 'small',
      missing: false,
      lastOpenedAt: 1,
      repositories: makeGitRepos('/srv/small', ['a', 'b']),
    }
    const largeNewHostProj: Project = {
      path: '/srv/new-mono',
      name: 'new-mono',
      missing: false,
      lastOpenedAt: 1,
      repositories: makeGitRepos('/srv/new-mono', manyNames),
      worktreeRepositories: ['/srv/new-mono/svc-01'],
    }
    const largeLegacyHostProj: Project = {
      path: '/srv/legacy-mono',
      name: 'legacy-mono',
      missing: false,
      lastOpenedAt: 1,
      repositories: makeGitRepos('/srv/legacy-mono', manyNames),
    }

    expect(needsRemoteWorktreeSettingsProbe(smallProj, 'linux')).toBe(false)
    expect(needsRemoteWorktreeSettingsProbe(largeNewHostProj, 'linux')).toBe(false)
    expect(needsRemoteWorktreeSettingsProbe(largeLegacyHostProj, 'linux')).toBe(true)

    const callHost = vi.fn(async (_hostId: string, method: string, payload: unknown) => {
      if (method === 'projects.worktreeSettings') {
        const { path } = payload as { path: string }
        if (path === '/srv/legacy-mono') {
          return { repositories: ['/srv/legacy-mono/svc-03', '/srv/legacy-mono/svc-07'] }
        }
      }
      throw new Error('unexpected rpc')
    })

    const resolved = await resolveRemoteHostTargetProjects({
      hostId: 'host-b',
      platform: 'linux',
      projects: [smallProj, largeNewHostProj, largeLegacyHostProj],
      callHost,
      timeoutMs: 2_000,
    })

    expect(callHost).toHaveBeenCalledTimes(1)
    expect(callHost).toHaveBeenCalledWith('host-b', 'projects.worktreeSettings', {
      path: '/srv/legacy-mono',
    })
    expect(resolved[0]?.defaultWorktreeRepositories).toBe('all')
    expect(resolved[1]?.defaultWorktreeRepositories).toEqual(['svc-01'])
    expect(resolved[2]?.defaultWorktreeRepositories).toEqual(['svc-03', 'svc-07'])
  })
})

describe('resolveToolAgentStatus disabled and officialDisabled transitions (#6726)', () => {
  it('propagates disabled, officialDisabled off/on, and usable Model API status for Claude Code', () => {
    const base = {
      id: 'claude-code' as const,
      harnessId: 'claude-code' as const,
      registered: true,
      disabled: false,
      hidden: false,
      state: 'available' as const,
      uninstalled: false,
      package: null,
      cli: {
        command: 'claude',
        method: 'npm' as const,
        installed: {
          path: '/usr/local/bin/claude',
          version: '2.0.0',
          variable: null,
          problem: null,
        },
        checkable: true,
        update: null,
      },
      signIn: 'required' as const,
    }

    // Official enabled, signed out, no bound provider -> needs_sign_in.
    expect(resolveToolAgentStatus(base)).toBe('needs_sign_in')

    // Official disabled + usable custom Model API -> ready without official sign-in.
    expect(
      resolveToolAgentStatus({
        ...base,
        officialDisabled: true,
        hasUsableProvider: true,
      }),
    ).toBe('ready')

    // Official disabled + no usable Model API -> not ready (even if previously signed in).
    expect(
      resolveToolAgentStatus({
        ...base,
        signIn: 'signed-in',
        officialDisabled: true,
        hasUsableProvider: false,
      }),
    ).toBe('needs_sign_in')

    // Re-enabling official while signed in restores ready immediately.
    expect(
      resolveToolAgentStatus({
        ...base,
        signIn: 'signed-in',
        officialDisabled: false,
        hasUsableProvider: false,
      }),
    ).toBe('ready')

    // Disabling the agent removes it from tool dispatch regardless of provider or sign-in state.
    expect(
      resolveToolAgentStatus({
        ...base,
        disabled: true,
        signIn: 'signed-in',
        officialDisabled: true,
        hasUsableProvider: true,
      }),
    ).toBeNull()
  })
})
