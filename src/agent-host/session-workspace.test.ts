import { describe, expect, it } from 'vitest'
import {
  resolveSessionWorkspace,
  sessionWorkspace,
  workspacePromptBlock,
} from './session-workspace'

describe('resolveSessionWorkspace', () => {
  it('returns cwd alone with no extra roots for a single-directory session', () => {
    expect(resolveSessionWorkspace({ cwd: '/work/kettu', platform: 'darwin' })).toEqual({
      cwd: '/work/kettu',
      folders: ['/work/kettu'],
      extraRoots: [],
    })
  })

  it('deduplicates folders and excludes subdirectories under cwd from extraRoots', () => {
    const ws = resolveSessionWorkspace({
      cwd: '/work/KettuAI',
      folders: [
        '/work/KettuAI',
        '/work/KettuAI/kettu',
        '/work/KettuAI/ios',
        '/code/kettu-cloud',
        '/code/kettu-cloud/',
      ],
      platform: 'darwin',
    })
    expect(ws).toEqual({
      cwd: '/work/KettuAI',
      folders: ['/work/KettuAI', '/work/KettuAI/kettu', '/work/KettuAI/ios', '/code/kettu-cloud'],
      extraRoots: ['/code/kettu-cloud'],
    })
  })

  it('includes sibling and parent folders outside cwd in extraRoots when started in a sub-repo', () => {
    const ws = resolveSessionWorkspace({
      cwd: '/work/KettuAI/kettu',
      folders: ['/work/KettuAI', '/work/KettuAI/kettu', '/work/KettuAI/ios', '/code/kettu-cloud'],
      platform: 'linux',
    })
    expect(ws.cwd).toBe('/work/KettuAI/kettu')
    expect(ws.folders).toEqual([
      '/work/KettuAI/kettu',
      '/work/KettuAI',
      '/work/KettuAI/ios',
      '/code/kettu-cloud',
    ])
    expect(ws.extraRoots).toEqual(['/work/KettuAI', '/work/KettuAI/ios', '/code/kettu-cloud'])
  })

  it('handles Windows separators and case-insensitive path containment safely', () => {
    const ws = resolveSessionWorkspace({
      cwd: 'C:\\Work\\KettuAI',
      folders: [
        'c:/work/kettuai',
        'C:\\work\\KettuAI\\kettu',
        'C:\\Work\\KettuAI-Sibling',
        'D:\\Repos\\cloud\\',
      ],
      platform: 'win32',
    })
    expect(ws.cwd).toBe('C:\\Work\\KettuAI')
    expect(ws.folders).toEqual([
      'C:\\Work\\KettuAI',
      'C:\\work\\KettuAI\\kettu',
      'C:\\Work\\KettuAI-Sibling',
      'D:\\Repos\\cloud\\',
    ])
    expect(ws.extraRoots).toEqual(['C:\\Work\\KettuAI-Sibling', 'D:\\Repos\\cloud\\'])
  })

  it('strictly isolates single-repository worktree sessions from shared project folders', () => {
    const ws = resolveSessionWorkspace({
      cwd: '/work/KettuAI/kettu',
      folders: ['/work/KettuAI', '/work/KettuAI/kettu', '/code/kettu-cloud'],
      worktreePath: '/tmp/worktrees/kettu-feature',
      platform: 'darwin',
    })
    expect(ws).toEqual({
      cwd: '/tmp/worktrees/kettu-feature',
      folders: ['/tmp/worktrees/kettu-feature'],
      extraRoots: [],
    })

    const unreadable = sessionWorkspace(
      {
        projectPath: '/work/KettuAI',
        folders: ['/work/KettuAI', '/code/kettu-cloud'],
        worktree: { path: '', branch: '', base: '', baseOid: '', removed: 'branch' },
      },
      'darwin',
    )
    expect(unreadable).toEqual({ cwd: '', folders: [], extraRoots: [] })
  })

  it('exposes nested sub-repo worktrees inside a task folder without leaking shared project folders', () => {
    const ws = sessionWorkspace(
      {
        projectPath: '/work/KettuAI',
        folders: ['/work/KettuAI', '/work/KettuAI/kettu', '/work/KettuAI/ios', '/code/shared-leak'],
        worktree: {
          path: '/tmp/worktrees/kettuai-feat',
          cwd: '/tmp/worktrees/kettuai-feat',
          branch: 'kettu/feat',
          base: 'main',
          baseOid: 'aaa111',
          repositories: [
            {
              repo: '/work/KettuAI/kettu',
              path: '/tmp/worktrees/kettuai-feat/kettu',
              base: 'main',
              baseOid: 'aaa111',
            },
            {
              repo: '/work/KettuAI/ios',
              path: '/tmp/worktrees/kettuai-feat/ios',
              base: 'main',
              baseOid: 'bbb222',
            },
            {
              repo: '/work/KettuAI/ios',
              path: '/tmp/worktrees/kettuai-feat/ios/',
              base: 'main',
              baseOid: 'bbb222',
            },
          ],
        },
      },
      'darwin',
    )

    expect(ws).toEqual({
      cwd: '/tmp/worktrees/kettuai-feat',
      folders: [
        '/tmp/worktrees/kettuai-feat',
        '/tmp/worktrees/kettuai-feat/kettu',
        '/tmp/worktrees/kettuai-feat/ios',
      ],
      extraRoots: [],
    })
    expect(ws.folders).not.toContain('/work/KettuAI')
    expect(ws.folders).not.toContain('/code/shared-leak')

    const prompt = workspacePromptBlock({
      ...ws,
      supportsAdditionalDirectories: true,
      platform: 'darwin',
    })
    expect(prompt).toContain('kettuai-feat (primary cwd): /tmp/worktrees/kettuai-feat')
    expect(prompt).toContain('kettu (project subdirectory): /tmp/worktrees/kettuai-feat/kettu')
    expect(prompt).toContain('ios (project subdirectory): /tmp/worktrees/kettuai-feat/ios')
  })

  it('adds sibling task-folder worktrees outside cwd to extraRoots while isolating single-repo worktrees', () => {
    const taskFolderWs = sessionWorkspace(
      {
        projectPath: '/work/KettuAI/kettu',
        folders: ['/work/KettuAI/kettu', '/work/KettuAI/ios', '/code/kettu-cloud'],
        worktree: {
          path: '/tmp/worktrees/kettu-multi',
          cwd: '/tmp/worktrees/kettu-multi/kettu',
          branch: 'kettu/multi',
          base: 'main',
          baseOid: 'aaa111',
          repositories: [
            {
              repo: '/work/KettuAI/kettu',
              path: '/tmp/worktrees/kettu-multi/kettu',
              base: 'main',
              baseOid: 'aaa111',
            },
            {
              repo: '/work/KettuAI/kettu/packages/sub',
              path: '/tmp/worktrees/kettu-multi/kettu/packages/sub',
              base: 'main',
              baseOid: 'ccc333',
            },
            {
              repo: '/work/KettuAI/ios',
              path: '/tmp/worktrees/kettu-multi/ios',
              base: 'main',
              baseOid: 'bbb222',
            },
          ],
        },
      },
      'linux',
    )

    expect(taskFolderWs).toEqual({
      cwd: '/tmp/worktrees/kettu-multi/kettu',
      folders: [
        '/tmp/worktrees/kettu-multi/kettu',
        '/tmp/worktrees/kettu-multi/kettu/packages/sub',
        '/tmp/worktrees/kettu-multi/ios',
      ],
      extraRoots: ['/tmp/worktrees/kettu-multi/ios'],
    })

    const singleRepoWs = sessionWorkspace(
      {
        projectPath: '/work/KettuAI/kettu',
        folders: ['/work/KettuAI/kettu', '/work/KettuAI/ios'],
        worktree: {
          path: '/tmp/worktrees/kettu-single',
          branch: 'kettu/single',
          base: 'main',
          baseOid: 'aaa111',
        },
      },
      'linux',
    )
    expect(singleRepoWs).toEqual({
      cwd: '/tmp/worktrees/kettu-single',
      folders: ['/tmp/worktrees/kettu-single'],
      extraRoots: [],
    })
  })
})

describe('workspacePromptBlock', () => {
  it('returns null for single-directory sessions', () => {
    expect(
      workspacePromptBlock({
        cwd: '/work/kettu',
        folders: ['/work/kettu'],
        extraRoots: [],
        supportsAdditionalDirectories: true,
        platform: 'darwin',
      }),
    ).toBeNull()
  })

  it('lists primary cwd, subdirectories, and additional directories concisely', () => {
    const text = workspacePromptBlock({
      cwd: '/work/KettuAI',
      folders: ['/work/KettuAI', '/work/KettuAI/kettu', '/code/kettu-cloud'],
      extraRoots: ['/code/kettu-cloud'],
      supportsAdditionalDirectories: true,
      platform: 'darwin',
    })
    expect(text).toContain('<kettu-workspace>')
    expect(text).toContain('KettuAI (primary cwd): /work/KettuAI')
    expect(text).toContain('kettu (project subdirectory): /work/KettuAI/kettu')
    expect(text).toContain('kettu-cloud (additional directory): /code/kettu-cloud')
    expect(text).not.toContain('does not support additionalDirectories')
  })

  it('notes sandbox limits when extraRoots exist and the harness lacks additionalDirectories', () => {
    const text = workspacePromptBlock({
      cwd: '/work/KettuAI',
      folders: ['/work/KettuAI', '/code/kettu-cloud'],
      extraRoots: ['/code/kettu-cloud'],
      supportsAdditionalDirectories: false,
      platform: 'darwin',
    })
    expect(text).toContain('does not support additionalDirectories')
    expect(text).toContain('primary cwd')
  })

  it('omits the sandbox warning when all additional folders already sit inside cwd', () => {
    const text = workspacePromptBlock({
      cwd: '/work/KettuAI',
      folders: ['/work/KettuAI', '/work/KettuAI/kettu'],
      extraRoots: [],
      supportsAdditionalDirectories: false,
      platform: 'darwin',
    })
    expect(text).toContain('kettu (project subdirectory): /work/KettuAI/kettu')
    expect(text).not.toContain('does not support additionalDirectories')
  })
})
