import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildLaunchSpec, Editors, type EditorLaunchSpec, type PathKind } from './editors'

const tempDirs: string[] = []

async function makeEditorsFile(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-editors-test-'))
  tempDirs.push(dir)
  return path.join(dir, 'editors.json')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Editors 外部终端与编辑器自动检测及安全启动', () => {
  it('在 macOS 上自动检测主流外部终端（含系统 Terminal.app）并正确区分 editor / terminal 类别', async () => {
    const file = await makeEditorsFile()
    const installedDirs = new Set([
      '/Applications/Cursor.app',
      '/Applications/Ghostty.app',
      '/Applications/iTerm.app',
      '/Applications/Warp.app',
      '/System/Applications/Utilities/Terminal.app',
      '/Applications/Alacritty.app',
      '/Applications/kitty.app',
      '/Users/tester/repo',
    ])

    const launched: Array<{ program: string; target: string; spec: EditorLaunchSpec }> = []
    const editors = new Editors({
      file,
      platform: 'darwin',
      home: '/Users/tester',
      env: {},
      appForScheme: async () => null,
      readIcon: async () => null,
      kind: async (candidate): Promise<PathKind> =>
        installedDirs.has(candidate) ? 'directory' : null,
      launch: async (program, target, spec) => {
        launched.push({ program, target, spec })
      },
    })

    const listed = await editors.list()
    expect(listed.editors.map((entry) => [entry.id, entry.kind])).toEqual([
      ['cursor', 'editor'],
      ['ghostty', 'terminal'],
      ['iterm2', 'terminal'],
      ['warp', 'terminal'],
      ['terminal', 'terminal'],
      ['alacritty', 'terminal'],
      ['kitty', 'terminal'],
    ])

    // 验证 Ghostty / Terminal / Alacritty / kitty 均通过参数数组安全传递目标目录。
    await editors.open('ghostty', '/Users/tester/repo')
    await editors.open('terminal', '/Users/tester/repo')
    await editors.open('alacritty', '/Users/tester/repo')
    await editors.open('kitty', '/Users/tester/repo')
    await editors.flush()

    expect(launched.map((item) => item.spec)).toEqual([
      {
        executable: '/usr/bin/open',
        args: ['-a', '/Applications/Ghostty.app', '/Users/tester/repo'],
        kind: 'terminal',
      },
      {
        executable: '/usr/bin/open',
        args: ['-a', '/System/Applications/Utilities/Terminal.app', '/Users/tester/repo'],
        kind: 'terminal',
      },
      {
        executable: '/usr/bin/open',
        args: [
          '-a',
          '/Applications/Alacritty.app',
          '--args',
          '--working-directory',
          '/Users/tester/repo',
        ],
        kind: 'terminal',
      },
      {
        executable: '/usr/bin/open',
        args: ['-a', '/Applications/kitty.app', '--args', '--directory', '/Users/tester/repo'],
        kind: 'terminal',
      },
    ])

    // 重新实例化后应保留上次使用的终端 ID。
    const reloaded = new Editors({
      file,
      platform: 'darwin',
      home: '/Users/tester',
      env: {},
      appForScheme: async () => null,
      readIcon: async () => null,
      kind: async (candidate): Promise<PathKind> =>
        installedDirs.has(candidate) ? 'directory' : null,
      launch: async () => {},
    })
    expect((await reloaded.list()).last).toBe('kitty')
  })

  it('在 Windows 上自动检测 Windows Terminal / Warp / WezTerm / PowerShell 并生成安全参数数组', async () => {
    const file = await makeEditorsFile()
    const executables = new Set([
      'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
      'C:\\Users\\dev\\AppData\\Local\\Programs\\Warp\\warp.exe',
      'C:\\Program Files\\WezTerm\\wezterm-gui.exe',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    ])
    const launched: EditorLaunchSpec[] = []

    const editors = new Editors({
      file,
      platform: 'win32',
      home: 'C:\\Users\\dev',
      env: {
        LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
        ProgramFiles: 'C:\\Program Files',
        PATH: '',
      },
      appForScheme: async (scheme) =>
        scheme === 'vscode' ? 'C:\\Users\\dev\\Programs\\VSCode\\Code.exe' : null,
      readIcon: async () => null,
      kind: async (candidate): Promise<PathKind> =>
        candidate === 'C:\\work\\project' ? 'directory' : null,
      isExecutable: async (candidate) =>
        [...executables].some((item) => item.toLowerCase() === candidate.toLowerCase()),
      launch: async (_program, _target, spec) => {
        launched.push(spec)
      },
    })

    const listed = await editors.list()
    expect(listed.editors.map((entry) => [entry.id, entry.kind])).toEqual([
      ['vscode', 'editor'],
      ['warp', 'terminal'],
      ['windows-terminal', 'terminal'],
      ['wezterm', 'terminal'],
      ['powershell', 'terminal'],
    ])

    await editors.open('windows-terminal', 'C:\\work\\project')
    await editors.open('wezterm', 'C:\\work\\project')
    await editors.open('powershell', 'C:\\work\\project')
    await editors.flush()

    expect(launched).toEqual([
      {
        executable: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
        args: ['-d', 'C:\\work\\project'],
        cwd: 'C:\\work\\project',
        kind: 'terminal',
      },
      {
        executable: 'C:\\Program Files\\WezTerm\\wezterm-gui.exe',
        args: ['start', '--cwd', 'C:\\work\\project'],
        cwd: 'C:\\work\\project',
        kind: 'terminal',
      },
      {
        executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        args: ['-NoExit', '-WorkingDirectory', 'C:\\work\\project'],
        cwd: 'C:\\work\\project',
        kind: 'terminal',
      },
    ])
  })

  it('在 Linux 上自动检测 Ghostty / Warp / kitty / GNOME Terminal / Konsole / Foot 并透传工作目录', async () => {
    const file = await makeEditorsFile()
    const bins = new Set([
      '/usr/bin/code',
      '/usr/local/bin/ghostty',
      '/usr/bin/warp-terminal',
      '/usr/bin/gnome-terminal',
      '/usr/bin/konsole',
      '/home/dev/.local/bin/foot',
    ])
    const launched: EditorLaunchSpec[] = []

    const editors = new Editors({
      file,
      platform: 'linux',
      home: '/home/dev',
      env: { PATH: '/usr/bin' },
      appForScheme: async () => null,
      readIcon: async () => null,
      kind: async (candidate): Promise<PathKind> =>
        candidate === '/home/dev/my repo; $(id)' ? 'directory' : null,
      isExecutable: async (candidate) => bins.has(candidate),
      launch: async (_program, _target, spec) => {
        launched.push(spec)
      },
    })

    const listed = await editors.list()
    expect(listed.editors.map((entry) => [entry.id, entry.kind])).toEqual([
      ['vscode', 'editor'],
      ['ghostty', 'terminal'],
      ['warp', 'terminal'],
      ['gnome-terminal', 'terminal'],
      ['konsole', 'terminal'],
      ['foot', 'terminal'],
    ])

    // 含空格与 Shell 元字符的目录名应作为独立参数传递，绝不经过 Shell 解释。
    const trickyDir = '/home/dev/my repo; $(id)'
    await editors.open('ghostty', trickyDir)
    await editors.open('gnome-terminal', trickyDir)
    await editors.open('konsole', trickyDir)
    await editors.flush()

    expect(launched).toEqual([
      {
        executable: '/usr/local/bin/ghostty',
        args: [`--working-directory=${trickyDir}`],
        cwd: trickyDir,
        kind: 'terminal',
      },
      {
        executable: '/usr/bin/gnome-terminal',
        args: ['--working-directory', trickyDir],
        cwd: trickyDir,
        kind: 'terminal',
      },
      {
        executable: '/usr/bin/konsole',
        args: ['--workdir', trickyDir],
        cwd: trickyDir,
        kind: 'terminal',
      },
    ])
  })

  it('用外部终端打开文件时自动取其父目录，并严格拒绝非法路径或未知应用', async () => {
    const file = await makeEditorsFile()
    const launched: Array<{ target: string; spec: EditorLaunchSpec }> = []

    const editors = new Editors({
      file,
      platform: 'darwin',
      home: '/Users/tester',
      env: {},
      appForScheme: async () => null,
      readIcon: async () => null,
      kind: async (candidate): Promise<PathKind> => {
        if (candidate === '/Applications/Ghostty.app') return 'directory'
        if (candidate === '/Users/tester/repo/src/index.ts') return 'file'
        return null
      },
      launch: async (_program, target, spec) => {
        launched.push({ target, spec })
      },
    })

    await editors.open('ghostty', '/Users/tester/repo/src/index.ts')
    await editors.flush()
    expect(launched).toEqual([
      {
        target: '/Users/tester/repo/src',
        spec: {
          executable: '/usr/bin/open',
          args: ['-a', '/Applications/Ghostty.app', '/Users/tester/repo/src'],
          kind: 'terminal',
        },
      },
    ])

    await expect(editors.open('ghostty', 'relative/path')).rejects.toThrow(/absolute/i)
    await expect(editors.open('ghostty', '/Users/tester/repo\0evil')).rejects.toThrow(/1 to/)
    await expect(editors.open('ghostty', '/Users/tester/missing')).rejects.toThrow()
    await expect(editors.open('unknown-app', '/Users/tester/repo/src/index.ts')).rejects.toThrow(
      /Unknown editor/,
    )
  })

  it('buildLaunchSpec 对自定义或编辑器应用回退为标准直传参数', () => {
    expect(
      buildLaunchSpec(
        { id: 'custom:123456789abc', kind: 'editor', program: '/usr/bin/custom-ide' },
        '/work/app',
        'linux',
      ),
    ).toEqual({
      executable: '/usr/bin/custom-ide',
      args: ['/work/app'],
      kind: 'editor',
    })
  })
})
