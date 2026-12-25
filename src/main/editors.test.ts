import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getApplicationInfoForProtocol: vi.fn(async () => ({ path: '' })),
    getFileIcon: vi.fn(async () => ({ isEmpty: () => true, toDataURL: () => '' })),
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  nativeImage: {
    createThumbnailFromPath: vi.fn(async () => ({ isEmpty: () => true, toDataURL: () => '' })),
  },
  shell: {
    openPath: vi.fn(async () => ''),
  },
}))

const { dialog, shell } = await import('electron')
const { Editors, editorLaunchEnv, openPathFromLinuxAppImage, spawnDetachedEditor } =
  await import('./editors')

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-editors-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.mocked(dialog.showOpenDialog).mockReset()
  vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] })
  vi.mocked(shell.openPath).mockReset()
  vi.mocked(shell.openPath).mockResolvedValue('')
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Editors target path normalization', () => {
  it('normalizes legacy /C:/... and /C%3A/... paths on Windows for open and choose', async () => {
    const dir = await makeTempDir()
    const launched: { program: string; target: string; args: string[] }[] = []
    const seenKindPaths: string[] = []
    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'win32',
      home: 'C:\\Users\\Administrator',
      env: {},
      appForScheme: async (scheme) => (scheme === 'zed' ? 'C:\\Apps\\Zed\\Zed.exe' : null),
      kind: async (file) => {
        seenKindPaths.push(file)
        if (file === 'C:\\Apps\\Custom\\Editor.exe') return 'file'
        if (file === 'C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md') return 'file'
        if (file === 'C:\\Users\\Administrator\\My Docs\\notes.md') return 'file'
        return null
      },
      readIcon: async () => null,
      launch: async (program, target, spec) => {
        launched.push({ program, target, args: spec.args })
      },
    })

    await editors.open('zed', '/C:/Users/Administrator/.gemini/rules/AGENTS.md')
    expect(seenKindPaths).toContain('C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md')
    expect(launched[0]).toEqual({
      program: 'C:\\Apps\\Zed\\Zed.exe',
      target: 'C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md',
      args: ['C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md'],
    })

    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['C:\\Apps\\Custom\\Editor.exe'],
    })
    const chosen = await editors.choose(null, '/c%3A/Users/Administrator/My%20Docs/notes.md')
    expect(chosen?.name).toBe('Editor')
    expect(launched[1]).toEqual({
      program: 'C:\\Apps\\Custom\\Editor.exe',
      target: 'C:\\Users\\Administrator\\My Docs\\notes.md',
      args: ['C:\\Users\\Administrator\\My Docs\\notes.md'],
    })

    await expect(editors.open('zed', '/C:/Users/Administrator/bad%00.md')).rejects.toThrow()
    await editors.flush()
  })

  it('keeps POSIX paths untouched on macOS and Linux', async () => {
    const dir = await makeTempDir()
    const launched: string[] = []
    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async (scheme) => (scheme === 'zed' ? '/Applications/Zed.app' : null),
      kind: async (file) => (file === '/C:/literal/posix.md' ? 'file' : null),
      readIcon: async () => null,
      launch: async (_program, target) => {
        launched.push(target)
      },
    })

    await editors.open('zed', '/C:/literal/posix.md')
    expect(launched).toEqual(['/C:/literal/posix.md'])
    await editors.flush()
  })
})

describe('Editors.openDefault macOS default app and fallback (#6639)', () => {
  it('prefers the macOS default app for files when no code editor is remembered, without launching broken Xcode', async () => {
    const dir = await makeTempDir()
    const readme = path.join(dir, 'README.md')
    await writeFile(readme, '# Hello\n')
    const launched: string[] = []

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async (file) => {
        if (file === '/Applications/Xcode.app') return 'directory'
        if (file === readme) return 'file'
        return null
      },
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        throw new Error('_LSOpenURLsWithCompletionHandler() failed with error -10825')
      },
    })

    await editors.openDefault(null, readme)
    expect(shell.openPath).toHaveBeenCalledTimes(1)
    expect(shell.openPath).toHaveBeenCalledWith(await realpath(readme))
    expect(launched).toEqual([])
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    expect((await editors.list()).last).toBeNull()
    await editors.flush()
  })

  it('treats a remembered terminal as unset for code-editor file opening on macOS and preserves last', async () => {
    const dir = await makeTempDir()
    const defaultOpened: string[] = []
    const launched: string[] = []

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async (file) => {
        if (file === '/Applications/Ghostty.app' || file === '/Applications/Xcode.app') {
          return 'directory'
        }
        if (file === '/Users/dev/project') return 'directory'
        if (file === '/Users/dev/project/README.md') return 'file'
        return null
      },
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await editors.open('ghostty', '/Users/dev/project')
    launched.length = 0

    await editors.openDefault(null, '/Users/dev/project/README.md')
    expect(defaultOpened).toEqual(['/Users/dev/project/README.md'])
    expect(launched).toEqual([])
    expect((await editors.list()).last).toBe('ghostty')
    await editors.flush()
  })

  it('uses an explicitly remembered code editor on macOS when it launches cleanly', async () => {
    const dir = await makeTempDir()
    const defaultOpened: string[] = []
    const launched: string[] = []

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async (scheme) => (scheme === 'zed' ? '/Applications/Zed.app' : null),
      kind: async (file) => (file === '/Users/dev/project/README.md' ? 'file' : null),
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await editors.open('zed', '/Users/dev/project/README.md')
    launched.length = 0

    await editors.openDefault(null, '/Users/dev/project/README.md')
    expect(launched).toEqual(['/Applications/Zed.app'])
    expect(defaultOpened).toEqual([])
    await editors.flush()
  })

  it('falls back to the macOS default app and clears last when the remembered editor fails to launch', async () => {
    const dir = await makeTempDir()
    const defaultOpened: string[] = []
    const launched: string[] = []
    let xcodeBroken = false

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async (file) => {
        if (file === '/Applications/Xcode.app') return 'directory'
        if (file === '/Users/dev/project/README.md') return 'file'
        return null
      },
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        if (xcodeBroken && program === '/Applications/Xcode.app') {
          throw new Error('_LSOpenURLsWithCompletionHandler() failed with error -10825')
        }
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await editors.open('xcode', '/Users/dev/project/README.md')
    expect((await editors.list()).last).toBe('xcode')

    launched.length = 0
    xcodeBroken = true

    await editors.openDefault(null, '/Users/dev/project/README.md')
    expect(launched).toEqual(['/Applications/Xcode.app'])
    expect(defaultOpened).toEqual(['/Users/dev/project/README.md'])
    expect((await editors.list()).last).toBeNull()

    // Subsequent clicks go straight to the macOS default app without retrying broken Xcode.
    launched.length = 0
    await editors.openDefault(null, '/Users/dev/project/README.md')
    expect(launched).toEqual([])
    expect(defaultOpened).toEqual(['/Users/dev/project/README.md', '/Users/dev/project/README.md'])
    await editors.flush()
  })

  it('falls back to the next working code editor when the macOS default app and Xcode both fail', async () => {
    const dir = await makeTempDir()
    const launched: string[] = []

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async (file) => {
        if (file === '/Applications/Xcode.app' || file === '/Applications/IntelliJ IDEA.app') {
          return 'directory'
        }
        if (file === '/Users/dev/project/notes.unknown') return 'file'
        return null
      },
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        if (program === '/Applications/Xcode.app') {
          throw new Error('_LSOpenURLsWithCompletionHandler() failed with error -10825')
        }
      },
      openDefaultFile: async () => {
        throw new Error('No application knows how to open this file')
      },
    })

    await editors.openDefault(null, '/Users/dev/project/notes.unknown')
    expect(launched).toEqual(['/Applications/Xcode.app', '/Applications/IntelliJ IDEA.app'])
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    expect((await editors.list()).last).toBeNull()
    await editors.flush()
  })

  it('never opens executables or scripts via shell.openPath on macOS and falls back to a working editor', async () => {
    const dir = await makeTempDir()
    const script = path.join(dir, 'deploy.sh')
    const execMarkdown = path.join(dir, 'exec.md')
    const disguisedLink = path.join(dir, 'notes.md')
    await writeFile(script, '#!/bin/sh\necho hi\n')
    await writeFile(execMarkdown, '# Executable markdown\n')
    await chmod(execMarkdown, 0o755)
    await symlink(script, disguisedLink)

    const launched: { program: string; target: string }[] = []
    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async (file) => {
        if (file === '/Applications/Xcode.app' || file === '/Applications/Nova.app') {
          return 'directory'
        }
        if (file === script || file === execMarkdown || file === disguisedLink) return 'file'
        return null
      },
      readIcon: async () => null,
      launch: async (program, target) => {
        launched.push({ program, target })
        if (program === '/Applications/Xcode.app') {
          throw new Error('_LSOpenURLsWithCompletionHandler() failed with error -10825')
        }
      },
    })

    await editors.openDefault(null, script)
    await editors.openDefault(null, execMarkdown)
    await editors.openDefault(null, disguisedLink)

    expect(shell.openPath).not.toHaveBeenCalled()
    expect(launched).toEqual([
      { program: '/Applications/Xcode.app', target: script },
      { program: '/Applications/Nova.app', target: script },
      { program: '/Applications/Xcode.app', target: execMarkdown },
      { program: '/Applications/Nova.app', target: execMarkdown },
      { program: '/Applications/Xcode.app', target: disguisedLink },
      { program: '/Applications/Nova.app', target: disguisedLink },
    ])
    await editors.flush()
  })

  it('opens the app chooser when the macOS default app and all detected editors fail', async () => {
    const dir = await makeTempDir()
    const launched: string[] = []

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async (file) => {
        if (file === '/Applications/Xcode.app' || file === '/Applications/CotEditor.app') {
          return 'directory'
        }
        if (file === '/Users/dev/project/README.md') return 'file'
        return null
      },
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        if (program === '/Applications/Xcode.app') {
          throw new Error('_LSOpenURLsWithCompletionHandler() failed with error -10825')
        }
      },
      openDefaultFile: async () => {
        throw new Error('Failed to open path')
      },
    })

    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ['/Applications/CotEditor.app'],
    })

    await editors.openDefault(null, '/Users/dev/project/README.md')
    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1)
    expect(launched).toEqual(['/Applications/Xcode.app', '/Applications/CotEditor.app'])
    const list = await editors.list()
    expect(list.editors.some((editor) => editor.name === 'CotEditor')).toBe(true)
    expect(list.last).toBeTruthy()
    await editors.flush()
  })

  it('clears broken last when remembered editor, default app, and all fallbacks fail and chooser is canceled', async () => {
    const dir = await makeTempDir()
    const launched: string[] = []
    let xcodeBroken = false

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async (file) => {
        if (file === '/Applications/Xcode.app') return 'directory'
        if (file === '/Users/dev/project/README.md') return 'file'
        return null
      },
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        if (xcodeBroken && program === '/Applications/Xcode.app') {
          throw new Error('_LSOpenURLsWithCompletionHandler() failed with error -10825')
        }
      },
      openDefaultFile: async () => {
        throw new Error('Failed to open path')
      },
    })

    await editors.open('xcode', '/Users/dev/project/README.md')
    expect((await editors.list()).last).toBe('xcode')

    launched.length = 0
    xcodeBroken = true
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] })

    await editors.openDefault(null, '/Users/dev/project/README.md')
    expect(launched).toEqual(['/Applications/Xcode.app'])
    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1)
    expect((await editors.list()).last).toBeNull()
    await editors.flush()
  })

  it('skips the macOS default app for directories and falls back past broken editors', async () => {
    const dir = await makeTempDir()
    const projectDir = path.join(dir, 'workspace')
    await mkdir(projectDir)
    const defaultOpened: string[] = []
    const launched: string[] = []

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async (file) => {
        if (
          file === '/Applications/Xcode.app' ||
          file === '/Applications/Nova.app' ||
          file === projectDir
        ) {
          return 'directory'
        }
        return null
      },
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        if (program === '/Applications/Xcode.app') {
          throw new Error('_LSOpenURLsWithCompletionHandler() failed with error -10825')
        }
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await editors.openDefault(null, projectDir)
    expect(defaultOpened).toEqual([])
    expect(launched).toEqual(['/Applications/Xcode.app', '/Applications/Nova.app'])
    await editors.flush()
  })

  it('keeps editor-first ordering on Windows and Linux with fallback on launch failure', async () => {
    const dir = await makeTempDir()
    const defaultOpened: string[] = []
    const launched: string[] = []

    const winEditors = new Editors({
      file: path.join(dir, 'win-editors.json'),
      platform: 'win32',
      home: 'C:\\Users\\dev',
      env: {},
      appForScheme: async (scheme) => {
        if (scheme === 'vscode') return 'C:\\Apps\\VSCode\\Code.exe'
        if (scheme === 'zed') return 'C:\\Apps\\Zed\\Zed.exe'
        return null
      },
      kind: async (file) => (file === 'C:\\Users\\dev\\README.md' ? 'file' : null),
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        if (program === 'C:\\Apps\\VSCode\\Code.exe') throw new Error('ENOENT')
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await winEditors.openDefault(null, '/C:/Users/dev/README.md')
    expect(defaultOpened).toEqual([])
    expect(launched).toEqual(['C:\\Apps\\VSCode\\Code.exe', 'C:\\Apps\\Zed\\Zed.exe'])
    await winEditors.flush()

    launched.length = 0
    const linuxEditors = new Editors({
      file: path.join(dir, 'linux-editors.json'),
      platform: 'linux',
      home: '/home/dev',
      env: { PATH: '/usr/bin' },
      isExecutable: async (file) => file === '/usr/bin/code' || file === '/usr/bin/zed',
      kind: async (file) => (file === '/home/dev/README.md' ? 'file' : null),
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        if (program === '/usr/bin/code') throw new Error('EACCES')
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await linuxEditors.openDefault(null, '/home/dev/README.md')
    expect(defaultOpened).toEqual([])
    expect(launched).toEqual(['/usr/bin/code', '/usr/bin/zed'])
    await linuxEditors.flush()
  })

  it('rejects invalid or missing paths immediately without invoking fallbacks or the chooser', async () => {
    const dir = await makeTempDir()
    const defaultOpened: string[] = []
    const launched: string[] = []

    const editors = new Editors({
      file: path.join(dir, 'editors.json'),
      platform: 'darwin',
      home: '/Users/dev',
      env: {},
      appForScheme: async () => null,
      kind: async () => null,
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await expect(editors.openDefault(null, 'relative/README.md')).rejects.toThrow(/absolute/i)
    await expect(editors.openDefault(null, '/Users/dev/missing.md')).rejects.toThrow()
    await expect(editors.openDefault(null, '/Users/dev/bad\0.md')).rejects.toThrow()
    expect(defaultOpened).toEqual([])
    expect(launched).toEqual([])
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    await editors.flush()
  })

  it('falls back to the OS default app on Linux and Windows when no code editor can open a regular file (#11231)', async () => {
    const dir = await makeTempDir()
    const logFile = path.join(dir, 'big.log')
    await writeFile(logFile, 'sample log\n')
    const defaultOpened: string[] = []
    const launched: string[] = []

    const linuxEditors = new Editors({
      file: path.join(dir, 'linux-no-ide.json'),
      platform: 'linux',
      home: '/home/dev',
      env: { PATH: '/usr/bin' },
      isExecutable: async () => false,
      kind: async (file) => (file === logFile ? 'file' : null),
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await linuxEditors.openDefault(null, logFile)
    expect(launched).toEqual([])
    expect(defaultOpened).toEqual([logFile])
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    await linuxEditors.flush()

    defaultOpened.length = 0
    const winEditors = new Editors({
      file: path.join(dir, 'win-failed-ide.json'),
      platform: 'win32',
      home: 'C:\\Users\\dev',
      env: {},
      appForScheme: async (scheme) => (scheme === 'vscode' ? 'C:\\Apps\\VSCode\\Code.exe' : null),
      kind: async (file) => (file === 'C:\\Users\\dev\\big.log' ? 'file' : null),
      readIcon: async () => null,
      launch: async (program) => {
        launched.push(program)
        throw new Error('ENOENT')
      },
      openDefaultFile: async (file) => {
        defaultOpened.push(file)
      },
    })

    await winEditors.openDefault(null, 'C:\\Users\\dev\\big.log')
    expect(launched).toEqual(['C:\\Apps\\VSCode\\Code.exe'])
    expect(defaultOpened).toEqual(['C:\\Users\\dev\\big.log'])
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    await winEditors.flush()
  })

  it('never launches executables via the OS default app on Linux when all editors fail (#11231)', async () => {
    const dir = await makeTempDir()
    const script = path.join(dir, 'run.sh')
    await writeFile(script, '#!/bin/sh\necho hi\n')
    await chmod(script, 0o755)
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] })

    const linuxEditors = new Editors({
      file: path.join(dir, 'linux-exec.json'),
      platform: 'linux',
      home: '/home/dev',
      env: { PATH: '/usr/bin' },
      isExecutable: async () => false,
      kind: async (file) => (file === script ? 'file' : null),
      readIcon: async () => null,
      launch: async () => {},
    })

    await linuxEditors.openDefault(null, script)
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1)
    await linuxEditors.flush()
  })

  it('strips Electron and Linux AppImage mount variables before spawning an external editor (#11231)', () => {
    const mount = '/tmp/.mount_Kettu-AbC123'
    const sanitized = editorLaunchEnv(
      {
        HOME: '/home/dev',
        ELECTRON_RUN_AS_NODE: '1',
        CHROME_DESKTOP: 'kettu.desktop',
        APPIMAGE: '/home/dev/Kettu.AppImage',
        APPDIR: mount,
        OWD: '/home/dev',
        ARGV0: 'Kettu',
        PATH: `${mount}/usr/bin:/usr/bin:/bin`,
        LD_LIBRARY_PATH: `${mount}/usr/lib:/usr/lib`,
        XDG_DATA_DIRS: `${mount}/usr/share:/usr/share`,
      },
      'linux',
    )
    expect(sanitized).toEqual({
      HOME: '/home/dev',
      PATH: '/usr/bin:/bin',
      LD_LIBRARY_PATH: '/usr/lib',
      XDG_DATA_DIRS: '/usr/share',
    })
  })

  it('rejects detached editor launches that exit non-zero immediately and resolves exit-0 or running launches (#11231)', async () => {
    await expect(
      spawnDetachedEditor(
        { executable: process.execPath, args: ['-e', 'process.exit(1)'], kind: 'editor' },
        process.env,
        process.platform,
        5_000,
      ),
    ).rejects.toThrow(/exited with code 1/i)

    await expect(
      spawnDetachedEditor(
        { executable: process.execPath, args: ['-e', 'process.exit(0)'], kind: 'editor' },
        process.env,
        process.platform,
        5_000,
      ),
    ).resolves.toBeUndefined()

    await expect(
      spawnDetachedEditor(
        {
          executable: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 1000)'],
          kind: 'editor',
        },
        process.env,
        process.platform,
        50,
      ),
    ).resolves.toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')(
    'invokes xdg-open with a sanitized environment from a Linux AppImage and reports non-zero exit (#11231)',
    async () => {
      const dir = await makeTempDir()
      const binDir = path.join(dir, 'bin')
      await mkdir(binDir, { recursive: true })
      const outFile = path.join(dir, 'captured.txt')
      const xdgOpen = path.join(binDir, 'xdg-open')
      await writeFile(
        xdgOpen,
        `#!/bin/sh\nprintf '%s|%s|%s\\n' "$APPIMAGE" "$LD_LIBRARY_PATH" "$1" > ${JSON.stringify(outFile)}\nexit 0\n`,
        { mode: 0o755 },
      )
      const appImageEnv = {
        PATH: `${binDir}:/usr/bin:/bin`,
        APPIMAGE: '/home/dev/Kettu.AppImage',
        APPDIR: '/tmp/.mount_Kettu-Ab12Cd',
        LD_LIBRARY_PATH: '/tmp/.mount_Kettu-Ab12Cd/usr/lib:/usr/lib',
      }
      const okResult = await openPathFromLinuxAppImage(
        '/home/dev/big.log',
        appImageEnv,
        async () => {
          throw new Error('should not fall back when xdg-open is on PATH')
        },
        5_000,
      )
      expect(okResult).toBe('')
      expect(await readFile(outFile, 'utf8')).toBe('|/usr/lib|/home/dev/big.log\n')

      await writeFile(xdgOpen, '#!/bin/sh\nexit 3\n', { mode: 0o755 })
      const failResult = await openPathFromLinuxAppImage(
        '/home/dev/big.log',
        appImageEnv,
        async () => '',
        5_000,
      )
      expect(failResult).toMatch(/exited with code 3/)
    },
  )
})
