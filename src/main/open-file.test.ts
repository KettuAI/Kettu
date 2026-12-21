import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
  },
}))

const { isBlockedExecutablePath, openLocalFile, showLocalItem } = await import('./open-file')

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-open-file-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('openLocalFile', () => {
  it('opens an existing regular local file, including spaces and CJK characters in the name', async () => {
    const dir = await makeTempDir()
    const md = path.join(dir, 'README.md')
    const xlsx = path.join(dir, 'reports', '2026 财报 sample.xlsx')
    const sql = path.join(dir, 'db', 'schema.sql')
    await mkdir(path.dirname(xlsx), { recursive: true })
    await mkdir(path.dirname(sql), { recursive: true })
    await writeFile(md, '# Hello\n', { mode: 0o644 })
    await writeFile(xlsx, 'xlsx-bytes', { mode: 0o644 })
    await writeFile(sql, 'select 1;\n', { mode: 0o644 })

    const openPath = vi.fn<(file: string) => Promise<string>>(async () => '')
    for (const file of [md, xlsx, sql]) {
      await openLocalFile(file, { openPath })
    }

    expect(openPath).toHaveBeenCalledTimes(3)
    expect(openPath.mock.calls[0]![0]).toMatch(/README\.md$/)
    expect(openPath.mock.calls[1]![0]).toMatch(/2026 财报 sample\.xlsx$/)
    expect(openPath.mock.calls[2]![0]).toMatch(/schema\.sql$/)
  })

  it.each([
    null,
    undefined,
    42,
    '',
    'README.md',
    './src/index.ts',
    '../outside.md',
    'file:///Users/dev/README.md',
    'kettu-host:0123456789abcdef0123456789abcdef:/home/dev/README.md',
    '/tmp/evil\0.md',
    `/${'a'.repeat(4_097)}`,
    '//server/share/doc.md',
  ])('rejects invalid or non-local path %j on POSIX without invoking openPath', async (input) => {
    const openPath = vi.fn(async () => '')
    await expect(openLocalFile(input, { platform: 'darwin', openPath })).rejects.toThrow()
    expect(openPath).not.toHaveBeenCalled()
  })

  it.each([
    '\\\\server\\share\\report.xlsx',
    '//server/share/report.xlsx',
    '\\temp\\report.xlsx',
    '/temp/report.xlsx',
    'reports\\sample.xlsx',
    'kettu-host:0123456789abcdef0123456789abcdef:C:\\Work\\README.md',
  ])('rejects UNC, drive-relative, and remote path %j on Windows', async (input) => {
    const openPath = vi.fn(async () => '')
    await expect(openLocalFile(input, { platform: 'win32', openPath })).rejects.toThrow()
    expect(openPath).not.toHaveBeenCalled()
  })

  it('rejects missing files with a clear error naming the file', async () => {
    const dir = await makeTempDir()
    const missing = path.join(dir, 'moved-report.xlsx')
    const openPath = vi.fn(async () => '')

    await expect(openLocalFile(missing, { openPath })).rejects.toThrow(/moved-report\.xlsx/)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('rejects directories including macOS .app bundles', async () => {
    const dir = await makeTempDir()
    const sub = path.join(dir, 'docs')
    const appBundle = path.join(dir, 'Calculator.app')
    await mkdir(sub)
    await mkdir(appBundle)
    const openPath = vi.fn(async () => '')

    await expect(openLocalFile(sub, { openPath })).rejects.toThrow(/docs.*only files/i)
    await expect(openLocalFile(appBundle, { openPath })).rejects.toThrow(
      /Calculator\.app.*only files/i,
    )
    expect(openPath).not.toHaveBeenCalled()
  })

  it('rejects POSIX files with execute permission bits even when the extension looks benign', async () => {
    const dir = await makeTempDir()
    const binary = path.join(dir, 'run-tool')
    const execMd = path.join(dir, 'notes.md')
    await writeFile(binary, '#!/bin/sh\necho hi\n')
    await writeFile(execMd, '#!/bin/sh\necho hi\n')
    await chmod(binary, 0o755)
    await chmod(execMd, 0o755)

    const openPath = vi.fn(async () => '')
    await expect(openLocalFile(binary, { platform: 'darwin', openPath })).rejects.toThrow(
      /run-tool.*executable/i,
    )
    await expect(openLocalFile(execMd, { platform: 'linux', openPath })).rejects.toThrow(
      /notes\.md.*executable/i,
    )
    expect(openPath).not.toHaveBeenCalled()
  })

  it.each([
    'deploy.sh',
    'DEPLOY.SH',
    'start.command',
    'build.bat',
    'setup.cmd',
    'installer.exe',
    'script.ps1',
    'launcher.desktop',
    'shortcut.lnk',
    'site.webloc',
    'site.url',
    'macro.vbs',
    'tool.jar',
  ])('rejects blocked executable or script file %s even without execute bits', async (filename) => {
    const dir = await makeTempDir()
    const file = path.join(dir, filename)
    await writeFile(file, 'echo hi\n', { mode: 0o644 })

    const openPath = vi.fn(async () => '')
    await expect(openLocalFile(file, { openPath })).rejects.toThrow(/executable/i)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('blocks .js and PATHEXT extensions on Windows while allowing non-executable .js on POSIX', async () => {
    const dir = await makeTempDir()
    const jsFile = path.join(dir, 'index.js')
    await writeFile(jsFile, 'export const ok = true\n', { mode: 0o644 })

    const openPath = vi.fn(async () => '')
    await openLocalFile(jsFile, { platform: 'darwin', openPath })
    expect(openPath).toHaveBeenCalledTimes(1)

    const winOpenPath = vi.fn(async () => '')
    const winStat = vi.fn(async () => ({
      isFile: () => true,
      isDirectory: () => false,
      mode: 0o666,
    }))
    await expect(
      openLocalFile('C:\\Work\\index.js', {
        platform: 'win32',
        stat: winStat,
        realpath: async (p) => p,
        openPath: winOpenPath,
      }),
    ).rejects.toThrow(/index\.js.*executable/i)

    expect(isBlockedExecutablePath('C:\\Work\\custom.xyz', 'win32', { PATHEXT: '.EXE;.XYZ' })).toBe(
      true,
    )
    expect(
      isBlockedExecutablePath('C:\\Work\\report.xlsx', 'win32', { PATHEXT: '.EXE;.BAT;.JS' }),
    ).toBe(false)
    expect(winOpenPath).not.toHaveBeenCalled()
  })

  it('follows safe symlinks and rejects symlinks to directories, missing files, executables, or UNC paths', async () => {
    const dir = await makeTempDir()
    const targetMd = path.join(dir, 'real.md')
    const targetSh = path.join(dir, 'script.sh')
    const targetDir = path.join(dir, 'folder')
    await writeFile(targetMd, '# Real\n', { mode: 0o644 })
    await writeFile(targetSh, 'echo hi\n', { mode: 0o644 })
    await mkdir(targetDir)

    const safeLink = path.join(dir, 'alias.md')
    const disguisedScript = path.join(dir, 'harmless.md')
    const dirLink = path.join(dir, 'folder-link.md')
    const danglingLink = path.join(dir, 'dangling.md')
    await symlink(targetMd, safeLink)
    await symlink(targetSh, disguisedScript)
    await symlink(targetDir, dirLink)
    await symlink(path.join(dir, 'gone.md'), danglingLink)

    const openPath = vi.fn<(file: string) => Promise<string>>(async () => '')
    await openLocalFile(safeLink, { openPath })
    expect(openPath).toHaveBeenCalledTimes(1)
    expect(openPath.mock.calls[0]![0]).toMatch(/real\.md$/)

    openPath.mockClear()
    await expect(openLocalFile(disguisedScript, { openPath })).rejects.toThrow(
      /harmless\.md.*executable/i,
    )
    await expect(openLocalFile(dirLink, { openPath })).rejects.toThrow(
      /folder-link\.md.*only files/i,
    )
    await expect(openLocalFile(danglingLink, { openPath })).rejects.toThrow(
      /dangling\.md.*no longer exists/i,
    )
    await expect(
      openLocalFile('C:\\Work\\link.md', {
        platform: 'win32',
        realpath: async () => '\\\\evil\\share\\link.md',
        stat: async () => ({ isFile: () => true, isDirectory: () => false, mode: 0o666 }),
        openPath,
      }),
    ).rejects.toThrow(/link\.md/)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('reports the filename when shell.openPath returns an OS error string or throws', async () => {
    const dir = await makeTempDir()
    const file = path.join(dir, 'schema.sql')
    await writeFile(file, 'select 1;\n', { mode: 0o644 })

    await expect(
      openLocalFile(file, { openPath: async () => 'No application knows how to open this file' }),
    ).rejects.toThrow(/schema\.sql.*No application knows how to open this file/)

    await expect(
      openLocalFile(file, {
        openPath: async () => {
          throw new Error('Launch Services failed')
        },
      }),
    ).rejects.toThrow(/schema\.sql.*Launch Services failed/)
  })

  it('normalizes legacy /C:/... and /C%3A/... Windows paths while still rejecting executables, NULs, and file URIs', async () => {
    const opened: string[] = []
    const statFn = vi.fn(async () => ({
      isFile: () => true,
      isDirectory: () => false,
      mode: 0o666,
    }))
    const realpathFn = vi.fn(async (p: string) => p)
    const openPathFn = vi.fn(async (p: string) => {
      opened.push(p)
      return ''
    })

    await openLocalFile('/C:/Users/Administrator/.gemini/rules/AGENTS.md', {
      platform: 'win32',
      stat: statFn,
      realpath: realpathFn,
      openPath: openPathFn,
    })
    await openLocalFile('/c%3A/Users/Administrator/My%20Docs/notes.md', {
      platform: 'win32',
      stat: statFn,
      realpath: realpathFn,
      openPath: openPathFn,
    })

    expect(opened).toEqual([
      'C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md',
      'C:\\Users\\Administrator\\My Docs\\notes.md',
    ])

    openPathFn.mockClear()
    await expect(
      openLocalFile('/C:/Work/index.js', {
        platform: 'win32',
        stat: statFn,
        realpath: realpathFn,
        openPath: openPathFn,
      }),
    ).rejects.toThrow(/executable/i)
    await expect(
      openLocalFile('/C:/Work/bad%00.md', {
        platform: 'win32',
        stat: statFn,
        realpath: realpathFn,
        openPath: openPathFn,
      }),
    ).rejects.toThrow(/NUL/i)
    await expect(
      openLocalFile('file:///C:/Users/Administrator/AGENTS.md', {
        platform: 'win32',
        stat: statFn,
        realpath: realpathFn,
        openPath: openPathFn,
      }),
    ).rejects.toThrow(/local absolute path/i)
    expect(openPathFn).not.toHaveBeenCalled()

    // POSIX platforms must not rewrite leading-slash paths.
    const posixOpened: string[] = []
    await openLocalFile('/C:/literal/posix.md', {
      platform: 'darwin',
      stat: async () => ({ isFile: () => true, isDirectory: () => false, mode: 0o644 }),
      realpath: async (p) => p,
      openPath: async (p) => {
        posixOpened.push(p)
        return ''
      },
    })
    expect(posixOpened).toEqual(['/C:/literal/posix.md'])
  })

  it('enforces withinRoot canonical realpath containment on openLocalFile (#7893)', async () => {
    const dir = await makeTempDir()
    const granted = path.join(dir, 'granted')
    const sibling = path.join(dir, 'granted-2')
    const outside = path.join(dir, 'outside')
    await Promise.all([
      mkdir(path.join(granted, 'nested'), { recursive: true }),
      mkdir(sibling, { recursive: true }),
      mkdir(outside, { recursive: true }),
    ])

    const insideFile = path.join(granted, 'nested', 'notes.md')
    const siblingFile = path.join(sibling, 'secret.md')
    const outsideFile = path.join(outside, 'secret.md')
    await Promise.all([
      writeFile(insideFile, 'hello\n', { mode: 0o644 }),
      writeFile(siblingFile, 'sibling\n', { mode: 0o644 }),
      writeFile(outsideFile, 'outside\n', { mode: 0o644 }),
    ])

    const escapeLink = path.join(granted, 'escape.md')
    const dirEscapeLink = path.join(granted, 'dir-escape')
    await symlink(outsideFile, escapeLink)
    await symlink(outside, dirEscapeLink)

    const openPath = vi.fn<(file: string) => Promise<string>>(async () => '')

    // Allowed: regular file strictly inside granted root
    await openLocalFile(insideFile, { withinRoot: granted, openPath })
    expect(openPath).toHaveBeenCalledTimes(1)
    expect(openPath.mock.calls[0]![0]).toMatch(/nested[/\\]notes\.md$/)

    // Blocked: outside file, sibling prefix, .. traversal, file symlink escape, dir symlink escape
    openPath.mockClear()
    for (const blocked of [
      outsideFile,
      siblingFile,
      path.join(granted, '..', 'outside', 'secret.md'),
      escapeLink,
      path.join(dirEscapeLink, 'secret.md'),
    ]) {
      await expect(openLocalFile(blocked, { withinRoot: granted, openPath })).rejects.toThrow()
    }
    expect(openPath).not.toHaveBeenCalled()
  })
})

describe('showLocalItem', () => {
  it('allows revealing targets inside or equal to withinRoot and blocks escapes (#7893)', async () => {
    const dir = await makeTempDir()
    const granted = path.join(dir, 'granted')
    const sibling = path.join(dir, 'granted-2')
    const outside = path.join(dir, 'outside')
    await Promise.all([
      mkdir(path.join(granted, 'sub'), { recursive: true }),
      mkdir(sibling, { recursive: true }),
      mkdir(outside, { recursive: true }),
    ])

    const insideFile = path.join(granted, 'sub', 'report.pdf')
    const siblingFile = path.join(sibling, 'secret.pdf')
    const outsideFile = path.join(outside, 'secret.pdf')
    await Promise.all([
      writeFile(insideFile, 'pdf\n', { mode: 0o644 }),
      writeFile(siblingFile, 'sibling\n', { mode: 0o644 }),
      writeFile(outsideFile, 'outside\n', { mode: 0o644 }),
    ])

    const escapeLink = path.join(granted, 'escape.pdf')
    await symlink(outsideFile, escapeLink)

    const showItemInFolder = vi.fn()

    // Allowed: root itself, subfolder, and file inside root
    await showLocalItem(granted, { withinRoot: granted, showItemInFolder })
    await showLocalItem(path.join(granted, 'sub'), { withinRoot: granted, showItemInFolder })
    await showLocalItem(insideFile, { withinRoot: granted, showItemInFolder })
    expect(showItemInFolder).toHaveBeenCalledTimes(3)

    // Blocked: outside file, sibling prefix, traversal, symlink escape
    showItemInFolder.mockClear()
    for (const blocked of [
      outsideFile,
      siblingFile,
      path.join(granted, '..', 'outside', 'secret.pdf'),
      escapeLink,
    ]) {
      await expect(
        showLocalItem(blocked, { withinRoot: granted, showItemInFolder }),
      ).rejects.toThrow()
    }
    expect(showItemInFolder).not.toHaveBeenCalled()

    // Without withinRoot, arbitrary valid local paths still reveal as before
    await showLocalItem(outsideFile, { showItemInFolder })
    expect(showItemInFolder).toHaveBeenCalledWith(outsideFile)
  })

  it('allows registered local WSL 2 UNC paths on Windows while rejecting unregistered distros, remote UNC, executables, and escapes (#8273)', async () => {
    const allowedWslDistros = new Set(['ubuntu-26.04'])
    const fileStat = vi.fn(async () => ({
      isFile: () => true,
      isDirectory: () => false,
      mode: 0o666,
    }))
    const openPath = vi.fn<(file: string) => Promise<string>>(async () => '')

    // Allowed: regular files (.png, .mp4, .mjs) under a registered local WSL 2 distro on win32,
    // including canonical \\?\UNC\wsl$\ realpath outputs normalized back to \\wsl.localhost\.
    await openLocalFile('\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\shot.png', {
      platform: 'win32',
      allowedWslDistros,
      withinRoot: '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev',
      stat: fileStat,
      realpath: async (p) => p.replace(/^\\\\wsl\.localhost\\/i, '\\\\?\\UNC\\wsl$\\'),
      openPath,
    })
    await openLocalFile('\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\script.mjs', {
      platform: 'win32',
      allowedWslDistros,
      stat: fileStat,
      realpath: async (p) => p,
      openPath,
    })

    expect(openPath).toHaveBeenNthCalledWith(
      1,
      '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\shot.png',
    )
    expect(openPath).toHaveBeenNthCalledWith(
      2,
      '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\script.mjs',
    )

    // Rejected: unregistered distro, remote UNC share, spoofed host, legacy \\wsl$ direct input,
    // blocked executables on WSL, non-Windows platforms, and symlink escapes to another host/distro.
    openPath.mockClear()
    for (const blocked of [
      '\\\\wsl.localhost\\Debian\\home\\dev\\shot.png',
      '\\\\evil\\share\\shot.png',
      '\\\\wsl.localhost.evil.com\\Ubuntu-26.04\\home\\dev\\shot.png',
      '\\\\wsl$\\Ubuntu-26.04\\home\\dev\\shot.png',
      '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\run.exe',
      '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\run.js',
      '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\run.sh',
    ]) {
      await expect(
        openLocalFile(blocked, {
          platform: 'win32',
          allowedWslDistros,
          stat: fileStat,
          realpath: async (p) => p,
          openPath,
        }),
      ).rejects.toThrow()
    }

    // Symlink inside allowed WSL root pointing to remote UNC or outside withinRoot must fail.
    await expect(
      openLocalFile('\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\link.png', {
        platform: 'win32',
        allowedWslDistros,
        withinRoot: '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev',
        stat: fileStat,
        realpath: async (p) => (p.endsWith('link.png') ? '\\\\evil\\share\\link.png' : p),
        openPath,
      }),
    ).rejects.toThrow()
    await expect(
      openLocalFile('\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\escape.png', {
        platform: 'win32',
        allowedWslDistros,
        withinRoot: '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev',
        stat: fileStat,
        realpath: async (p) =>
          p.endsWith('escape.png') ? '\\\\wsl.localhost\\Ubuntu-26.04\\home\\other\\secret.png' : p,
        openPath,
      }),
    ).rejects.toThrow()

    // Non-Windows platforms must never accept Windows WSL UNC paths.
    await expect(
      openLocalFile('\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\shot.png', {
        platform: 'darwin',
        allowedWslDistros,
        stat: fileStat,
        realpath: async (p) => p,
        openPath,
      }),
    ).rejects.toThrow()
    expect(openPath).not.toHaveBeenCalled()

    // showLocalItem enforces the same registered-distro and withinRoot boundaries.
    const showItemInFolder = vi.fn()
    await showLocalItem('\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\sub\\clip.mp4', {
      platform: 'win32',
      allowedWslDistros,
      withinRoot: '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev',
      realpath: async (p) => p.replace(/^\\\\wsl\.localhost\\/i, '\\\\?\\UNC\\wsl$\\'),
      showItemInFolder,
    })
    expect(showItemInFolder).toHaveBeenCalledWith(
      '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\sub\\clip.mp4',
    )

    showItemInFolder.mockClear()
    await expect(
      showLocalItem('\\\\wsl.localhost\\Debian\\home\\dev\\clip.mp4', {
        platform: 'win32',
        allowedWslDistros,
        withinRoot: '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev',
        realpath: async (p) => p,
        showItemInFolder,
      }),
    ).rejects.toThrow()
    expect(showItemInFolder).not.toHaveBeenCalled()
  })
})
