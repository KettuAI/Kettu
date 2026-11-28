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
