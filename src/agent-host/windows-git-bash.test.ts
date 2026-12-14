import { describe, expect, it } from 'vitest'
import type { Env } from './find-command'
import {
  resolveWindowsGitBash,
  standardWindowsGitBashCandidates,
  withWindowsGitBashEnv,
  type WindowsGitBashFs,
} from './windows-git-bash'

function fakeFs(options: {
  files?: readonly string[]
  dirs?: readonly string[]
  contents?: Readonly<Record<string, string>>
}): WindowsGitBashFs {
  const files = new Set((options.files ?? []).map((file) => file.toLowerCase()))
  const dirs = new Set((options.dirs ?? []).map((dir) => dir.toLowerCase()))
  const contents = new Map(
    Object.entries(options.contents ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  )
  return {
    isFile: async (filePath) => files.has(filePath.toLowerCase()),
    isDir: async (dirPath) => dirs.has(dirPath.toLowerCase()),
    readFile: async (filePath) => contents.get(filePath.toLowerCase()) ?? null,
  }
}

const WT_SETTINGS =
  'C:\\Users\\Alice\\AppData\\Local\\Packages\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalState\\settings.json'

describe('Windows Git Bash detection and agent environment normalization (#5867)', () => {
  it('unwraps Kettu terminal.shellPath pointing to git-bash.exe into console bin\\bash.exe with safe env and PATH', async () => {
    const fs = fakeFs({
      files: [
        'C:\\Program Files\\Git\\git-bash.exe',
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      ],
      dirs: ['C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\Git\\bin'],
    })
    const base: Env = {
      Path: 'C:\\Windows\\System32;C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
    }

    const { env, resolution } = await withWindowsGitBashEnv(base, {
      terminalShellPath: 'C:\\Program Files\\Git\\git-bash.exe',
      fs,
    })

    expect(resolution).toEqual({
      bashPath: 'C:\\Program Files\\Git\\bin\\bash.exe',
      preferred: true,
      source: 'settings',
      pathDirs: ['C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\Git\\bin'],
      warning: null,
    })
    expect(env.SHELL).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(env.CHERE_INVOKING).toBe('1')
    expect(env.MSYS2_PATH_TYPE).toBe('inherit')
    // Appended after System32 so Unix find/sort never shadow Windows System32 tools.
    expect(env.Path).toBe(
      'C:\\Windows\\System32;C:\\Windows;C:\\Program Files\\Git\\cmd;C:\\Program Files\\Git\\bin',
    )
  })

  it('prefers sibling bin\\bash.exe over usr\\bin\\bash.exe and appends usr\\bin when standalone MSYS2 has no wrapper', async () => {
    const gitFs = fakeFs({
      files: ['D:\\My Tools\\Git\\bin\\bash.exe', 'D:\\My Tools\\Git\\usr\\bin\\bash.exe'],
      dirs: ['D:\\My Tools\\Git\\cmd', 'D:\\My Tools\\Git\\bin'],
    })
    const gitRes = await resolveWindowsGitBash(
      { PATH: 'C:\\Windows\\System32' },
      { terminalShellPath: '"D:/My Tools/Git/usr/bin/bash.exe"', fs: gitFs },
    )
    expect(gitRes.bashPath).toBe('D:\\My Tools\\Git\\bin\\bash.exe')
    expect(gitRes.preferred).toBe(true)

    const msysFs = fakeFs({
      files: ['C:\\msys64\\usr\\bin\\bash.exe'],
      dirs: ['C:\\msys64\\usr\\bin'],
    })
    const { env, resolution } = await withWindowsGitBashEnv(
      { PATH: 'C:\\Windows\\System32' },
      { terminalShellPath: 'C:\\msys64\\usr\\bin\\bash.exe', fs: msysFs },
    )
    expect(resolution.bashPath).toBe('C:\\msys64\\usr\\bin\\bash.exe')
    expect(env.SHELL).toBe('C:\\msys64\\usr\\bin\\bash.exe')
    expect(env.PATH).toBe('C:\\Windows\\System32;C:\\msys64\\usr\\bin')
  })

  it('detects Windows 11 Windows Terminal default Git Bash profile and propagates bash.exe to agents', async () => {
    const fs = fakeFs({
      files: ['D:\\Git Portable\\bin\\bash.exe'],
      dirs: ['D:\\Git Portable\\cmd', 'D:\\Git Portable\\bin'],
      contents: {
        [WT_SETTINGS]: JSON.stringify({
          defaultProfile: '{git-bash-guid}',
          profiles: {
            list: [
              {
                guid: '{git-bash-guid}',
                name: 'Git Bash',
                commandline: '"D:\\Git Portable\\git-bash.exe"',
              },
            ],
          },
        }),
      },
    })
    const { env, resolution } = await withWindowsGitBashEnv(
      {
        PATH: 'C:\\Windows\\System32',
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      },
      { fs },
    )

    expect(resolution.preferred).toBe(true)
    expect(resolution.source).toBe('windows-terminal')
    expect(resolution.bashPath).toBe('D:\\Git Portable\\bin\\bash.exe')
    expect(env.SHELL).toBe('D:\\Git Portable\\bin\\bash.exe')
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBe('D:\\Git Portable\\bin\\bash.exe')
    expect(env.CHERE_INVOKING).toBe('1')
    expect(env.MSYS2_PATH_TYPE).toBe('inherit')
  })

  it('repairs inherited POSIX SHELL=/usr/bin/bash and quoted git-bash.exe values on Windows', async () => {
    const fs = fakeFs({
      files: ['C:\\Program Files\\Git\\bin\\bash.exe'],
      dirs: ['C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\Git\\bin'],
    })

    const fromPosix = await withWindowsGitBashEnv(
      {
        PATH: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd',
        SHELL: '/usr/bin/bash',
        CLAUDE_CODE_GIT_BASH_PATH: '"C:/Program Files/Git/git-bash.exe"',
      },
      { fs },
    )
    expect(fromPosix.resolution.preferred).toBe(true)
    expect(fromPosix.env.SHELL).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(fromPosix.env.CLAUDE_CODE_GIT_BASH_PATH).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
  })

  it('does not override SHELL for Windows PowerShell users while still populating CLAUDE_CODE_GIT_BASH_PATH', async () => {
    const fs = fakeFs({
      files: ['C:\\Program Files\\Git\\bin\\bash.exe'],
      dirs: ['C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\Git\\bin'],
      contents: {
        [WT_SETTINGS]: JSON.stringify({
          defaultProfile: '{ps}',
          profiles: {
            list: [{ guid: '{ps}', name: 'PowerShell', commandline: 'pwsh.exe' }],
          },
        }),
      },
    })

    const { env, resolution } = await withWindowsGitBashEnv(
      {
        PATH: 'C:\\Windows\\System32',
        ProgramFiles: 'C:\\Program Files',
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      },
      { fs },
    )

    expect(resolution.preferred).toBe(false)
    expect(resolution.source).toBe('detected')
    expect(env.SHELL).toBeUndefined()
    expect(env.CHERE_INVOKING).toBeUndefined()
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
  })

  it('produces clear diagnostics and strips broken Git Bash env when configured paths are missing', async () => {
    const emptyFs = fakeFs({})
    const { env, resolution } = await withWindowsGitBashEnv(
      {
        PATH: 'C:\\Windows\\System32',
        SHELL: 'C:\\Missing\\Git\\git-bash.exe',
        CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Missing\\Git\\bin\\bash.exe',
      },
      { terminalShellPath: 'D:\\Removed\\Git\\bin\\bash.exe', fs: emptyFs },
    )

    expect(resolution.bashPath).toBeNull()
    expect(resolution.preferred).toBe(true)
    expect(resolution.warning).toContain('D:\\Removed\\Git\\bin\\bash.exe')
    expect(resolution.warning).toContain('CLAUDE_CODE_GIT_BASH_PATH')
    expect(env.SHELL).toBeUndefined()
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBeUndefined()
  })

  it('derives Git Bash probe candidates from PATH entries, ProgramFiles, LOCALAPPDATA, and Scoop', () => {
    const candidates = standardWindowsGitBashCandidates({
      PATH: 'C:\\Windows\\System32;E:\\PortableGit\\cmd',
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\Alice',
    })
    expect(candidates[0]).toBe('E:\\PortableGit\\bin\\bash.exe')
    expect(candidates).toContain('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(candidates).toContain('C:\\Users\\Alice\\AppData\\Local\\Programs\\Git\\bin\\bash.exe')
    expect(candidates).toContain('C:\\Users\\Alice\\scoop\\apps\\git\\current\\bin\\bash.exe')
  })
})
