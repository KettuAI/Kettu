import { describe, expect, it } from 'vitest'
import {
  buildWindowsBashArgs,
  classifyWindowsShell,
  expandWindowsEnvVars,
  extractWindowsCommandExecutable,
  gitBashCandidatesFromPath,
  gitBashSupportPathDirs,
  isPosixStyleShellPath,
  isWindowsBashPath,
  isWindowsGitBashGuiLauncher,
  isWslBashPath,
  normalizeWindowsShellPath,
  parseWindowsTerminalDefaultProfile,
  shellKindForPath,
  stripOuterQuotes,
  windowsTerminalSettingsPaths,
} from './windows-shell'

describe('windows-shell path normalization and classification (#5867)', () => {
  it('strips surrounding quotes and normalizes slashes for Windows paths while keeping POSIX paths', () => {
    expect(stripOuterQuotes('  "C:\\Program Files\\Git\\bin\\bash.exe"  ')).toBe(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    )
    expect(normalizeWindowsShellPath('"C:/Program Files/Git/bin/bash.exe"')).toBe(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    )
    expect(normalizeWindowsShellPath('\\\\server\\share/Git/bin/bash.exe')).toBe(
      '\\\\server\\share\\Git\\bin\\bash.exe',
    )
    expect(normalizeWindowsShellPath('/usr/bin/bash')).toBe('/usr/bin/bash')
    expect(isPosixStyleShellPath('/usr/bin/bash')).toBe(true)
    expect(isPosixStyleShellPath('C:/Program Files/Git/bin/bash.exe')).toBe(false)
    expect(isPosixStyleShellPath('//server/share/bash.exe')).toBe(false)
  })

  it('distinguishes Git Bash, GUI git-bash.exe, legacy WSL System32 bash, PowerShell, and cmd', () => {
    expect(isWindowsGitBashGuiLauncher('C:\\Program Files\\Git\\git-bash.exe')).toBe(true)
    expect(isWindowsGitBashGuiLauncher('C:\\Program Files\\Git\\bin\\bash.exe')).toBe(false)

    expect(isWslBashPath('C:\\Windows\\System32\\bash.exe')).toBe(true)
    expect(isWslBashPath('C:/Windows/Sysnative/bash.exe')).toBe(true)
    expect(isWslBashPath('C:\\Program Files\\Git\\bin\\bash.exe')).toBe(false)

    expect(isWindowsBashPath('C:\\Program Files\\Git\\git-bash.exe')).toBe(true)
    expect(isWindowsBashPath('C:\\Program Files\\Git\\bin\\bash.exe')).toBe(true)
    expect(isWindowsBashPath('C:\\Program Files\\Git\\usr\\bin\\bash.exe')).toBe(true)
    expect(isWindowsBashPath('C:\\msys64\\usr\\bin\\bash.exe')).toBe(true)
    expect(isWindowsBashPath('/usr/bin/bash')).toBe(true)
    expect(isWindowsBashPath('C:\\Windows\\System32\\bash.exe')).toBe(false)

    expect(classifyWindowsShell('C:\\Program Files\\Git\\git-bash.exe')).toBe('git-bash')
    expect(classifyWindowsShell('C:\\Program Files\\Git\\bin\\bash.exe')).toBe('git-bash')
    expect(classifyWindowsShell('C:\\Windows\\System32\\bash.exe')).toBe('wsl-bash')
    expect(classifyWindowsShell('C:\\Program Files\\PowerShell\\7\\pwsh.exe')).toBe('powershell')
    expect(classifyWindowsShell('C:\\Windows\\System32\\cmd.exe')).toBe('cmd')
    expect(classifyWindowsShell('C:\\Tools\\nu.exe')).toBe('other')

    expect(shellKindForPath('C:\\Program Files\\Git\\git-bash.exe', 'win32')).toBe('posix')
    expect(shellKindForPath('C:\\Program Files\\Git\\bin\\bash.exe', 'win32')).toBe('posix')
    expect(shellKindForPath('C:\\Windows\\System32\\cmd.exe', 'win32')).toBe('cmd')
    expect(shellKindForPath(null, 'win32')).toBe('powershell')
    expect(shellKindForPath(null, 'darwin')).toBe('posix')
    expect(shellKindForPath('/usr/local/bin/pwsh', 'darwin')).toBe('powershell')
  })

  it('derives console bash.exe candidates and low-priority support PATH dirs across Git layouts', () => {
    expect(gitBashCandidatesFromPath('C:\\Program Files\\Git\\git-bash.exe')).toEqual([
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    ])

    expect(
      gitBashCandidatesFromPath('D:\\Dev Tools\\Git\\usr\\bin\\bash.exe', {
        preferBinWrapper: true,
      }),
    ).toEqual(['D:\\Dev Tools\\Git\\bin\\bash.exe', 'D:\\Dev Tools\\Git\\usr\\bin\\bash.exe'])

    expect(
      gitBashCandidatesFromPath('D:\\Dev Tools\\Git\\usr\\bin\\bash.exe', {
        preferBinWrapper: false,
      }),
    ).toEqual(['D:\\Dev Tools\\Git\\usr\\bin\\bash.exe', 'D:\\Dev Tools\\Git\\bin\\bash.exe'])

    expect(gitBashCandidatesFromPath('C:\\Program Files\\Git\\cmd\\git.exe')).toEqual([
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files\\Git\\cmd\\bash.exe',
    ])

    expect(gitBashCandidatesFromPath('C:\\Program Files\\Git\\mingw64\\bin\\git.exe')).toEqual([
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files\\Git\\mingw64\\bin\\bash.exe',
    ])

    expect(gitBashSupportPathDirs('C:\\Program Files\\Git\\bin\\bash.exe')).toEqual([
      'C:\\Program Files\\Git\\cmd',
      'C:\\Program Files\\Git\\bin',
    ])

    expect(gitBashSupportPathDirs('C:\\Program Files\\Git\\usr\\bin\\bash.exe')).toEqual([
      'C:\\Program Files\\Git\\cmd',
      'C:\\Program Files\\Git\\bin',
      'C:\\Program Files\\Git\\usr\\bin',
    ])

    expect(buildWindowsBashArgs('interactive')).toEqual(['--login', '-i'])
    expect(buildWindowsBashArgs('command', 'echo "hi there"')).toEqual(['-c', 'echo "hi there"'])
    expect(buildWindowsBashArgs('login-command', 'git status')).toEqual(['-l', '-c', 'git status'])
  })

  it('parses Windows Terminal commandline values with quotes, spaces, forward slashes, and %ENV%', () => {
    const env = {
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
    }
    expect(expandWindowsEnvVars('%PROGRAMFILES%\\Git\\bin\\bash.exe', env)).toBe(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    )
    expect(
      extractWindowsCommandExecutable('"C:\\Program Files\\Git\\bin\\bash.exe" -i -l', env),
    ).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(
      extractWindowsCommandExecutable('C:/Program Files/Git/bin/bash.exe --login -i', env),
    ).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(extractWindowsCommandExecutable('%PROGRAMFILES%\\Git\\bin\\bash.exe -i -l', env)).toBe(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    )
    expect(
      extractWindowsCommandExecutable("'D:\\My Tools\\Git\\git-bash.exe' --cd-to-home", env),
    ).toBe('D:\\My Tools\\Git\\git-bash.exe')
  })

  it('parses Windows Terminal JSONC settings.json defaultProfile accurately', () => {
    const env = {
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
    }
    const settingsJsonc = `
    {
      // Windows 11 Terminal default profile set to Git Bash
      "defaultProfile": "{2ECE5BFE-50ED-5F3A-AB87-5CD4BAAFEd2B}",
      /* block comment */
      "profiles": {
        "list": [
          {
            "guid": "{574e775e-4f2a-5b96-ac1e-a2962a402336}",
            "name": "PowerShell",
            "commandline": "pwsh.exe",
          },
          {
            "guid": "{2ece5bfe-50ed-5f3a-ab87-5cd4baafed2b}",
            "name": "Git Bash (note: ,})",
            "commandline": "\\"%PROGRAMFILES%\\\\Git\\\\bin\\\\bash.exe\\" -i -l",
          },
        ],
      },
    }
    `
    expect(parseWindowsTerminalDefaultProfile(settingsJsonc, env)).toEqual({
      executable: 'C:\\Program Files\\Git\\bin\\bash.exe',
      isGitBash: true,
      profileName: 'Git Bash (note: ,})',
    })

    const sourceOnly = JSON.stringify({
      defaultProfile: '{git-guid}',
      profiles: {
        list: [{ guid: '{git-guid}', name: 'Git Bash', source: 'Git.Bash' }],
      },
    })
    expect(parseWindowsTerminalDefaultProfile(sourceOnly, env)).toEqual({
      executable: null,
      isGitBash: true,
      profileName: 'Git Bash',
    })

    const psDefault = JSON.stringify({
      defaultProfile: '{ps-guid}',
      profiles: {
        list: [{ guid: '{ps-guid}', name: 'PowerShell', commandline: 'pwsh.exe' }],
      },
    })
    expect(parseWindowsTerminalDefaultProfile(psDefault, env)).toEqual({
      executable: 'pwsh.exe',
      isGitBash: false,
      profileName: 'PowerShell',
    })

    expect(windowsTerminalSettingsPaths(env)).toEqual([
      'C:\\Users\\Alice\\AppData\\Local\\Packages\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalState\\settings.json',
      'C:\\Users\\Alice\\AppData\\Local\\Packages\\Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe\\LocalState\\settings.json',
      'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Windows Terminal\\settings.json',
    ])
  })
})
