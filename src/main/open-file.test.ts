import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  hasFinderInfoAliasFlag,
  hasMacosBookmarkAliasHeader,
  isMacosFinderAlias,
  parseXattrHexOutput,
  readMacosFinderInfo,
  type RunXattrCommand,
} from './macos-alias'

const execFileAsync = promisify(execFile)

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
    'shortcut.fileloc',
    'SHORTCUT.FILELOC',
    'site.url',
    'profile.mobileconfig',
    'PROFILE.MOBILECONFIG',
    'macro.vbs',
    'tool.jar',
    'package.msix',
    'PACKAGE.MSIX',
    'suite.msixbundle',
    'legacy.appx',
    'legacy.appxbundle',
    'update.appinstaller',
    'installer.dmg',
    'INSTALLER.DMG',
    'package.deb',
    'package.rpm',
  ])('rejects blocked executable or script file %s even without execute bits', async (filename) => {
    const dir = await makeTempDir()
    const file = path.join(dir, filename)
    await writeFile(file, 'echo hi\n', { mode: 0o644 })

    const openPath = vi.fn(async () => '')
    await expect(openLocalFile(file, { openPath })).rejects.toThrow(/executable/i)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('blocks modern installer formats (.msix/.appx/.dmg/.deb/.rpm) across platforms and symlinks (#13130)', async () => {
    const installers = [
      'app.msix',
      'app.msixbundle',
      'app.appx',
      'app.appxbundle',
      'app.appinstaller',
      'app.dmg',
      'app.deb',
      'app.rpm',
    ]
    for (const filename of installers) {
      expect(isBlockedExecutablePath(`/tmp/${filename}`, 'linux', {})).toBe(true)
      expect(isBlockedExecutablePath(`/Users/dev/${filename.toUpperCase()}`, 'darwin', {})).toBe(
        true,
      )
      expect(
        isBlockedExecutablePath(`C:\\Work\\${filename.toUpperCase()}. `, 'win32', { PATHEXT: '' }),
      ).toBe(true)
    }

    const dir = await makeTempDir()
    const target = path.join(dir, 'release.dmg')
    const link = path.join(dir, 'readme.txt')
    await writeFile(target, 'installer-bytes', { mode: 0o644 })
    await symlink(target, link)

    const openPath = vi.fn(async () => '')
    await expect(openLocalFile(link, { openPath })).rejects.toThrow(/executable/i)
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

  it('blocks .chm, .py, .pyw, .pyc, and .pyz on Windows without relying on PATHEXT while allowing non-executable copies on POSIX (#12169)', async () => {
    const dir = await makeTempDir()
    const winOpenPath = vi.fn(async () => '')
    const winStat = vi.fn(async () => ({
      isFile: () => true,
      isDirectory: () => false,
      mode: 0o666,
    }))

    for (const filename of ['help.chm', 'script.py', 'gui.pyw', 'mod.pyc', 'app.pyz']) {
      // Blocked on Windows even when PATHEXT is empty, including uppercase and trailing dots.
      expect(isBlockedExecutablePath(`C:\\Work\\${filename}`, 'win32', { PATHEXT: '' })).toBe(true)
      expect(
        isBlockedExecutablePath(`C:\\Work\\${filename.toUpperCase()}. `, 'win32', { PATHEXT: '' }),
      ).toBe(true)
      await expect(
        openLocalFile(`C:\\Work\\${filename}`, {
          platform: 'win32',
          env: { PATHEXT: '' },
          stat: winStat,
          realpath: async (p) => p,
          openPath: winOpenPath,
        }),
      ).rejects.toThrow(/executable/i)

      // Allowed on POSIX when the regular file does not have execute bits set.
      const posixFile = path.join(dir, filename)
      await writeFile(posixFile, 'print("ok")\n', { mode: 0o644 })
      const posixOpenPath = vi.fn(async () => '')
      await openLocalFile(posixFile, { platform: 'darwin', openPath: posixOpenPath })
      expect(posixOpenPath).toHaveBeenCalledTimes(1)
    }

    // .fileloc is blocked across platforms (macOS, Linux, Windows).
    expect(isBlockedExecutablePath('/Users/dev/Link.fileloc', 'darwin', {})).toBe(true)
    expect(isBlockedExecutablePath('/home/dev/Link.fileloc', 'linux', {})).toBe(true)
    expect(isBlockedExecutablePath('C:\\Work\\Link.fileloc', 'win32', { PATHEXT: '' })).toBe(true)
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

  it('blocks macOS Finder bookmark alias files, symlinks to aliases, and fails closed on alias probe errors (#12871)', async () => {
    const dir = await makeTempDir()
    const bookmarkPayload = Buffer.concat([
      Buffer.from('book', 'ascii'),
      Buffer.alloc(4),
      Buffer.from('mark', 'ascii'),
      Buffer.alloc(4),
      Buffer.from([0x38, 0x00, 0x00, 0x00]),
    ])
    const noExtAlias = path.join(dir, 'Calculator')
    const disguisedAlias = path.join(dir, 'notes.md')
    const symlinkToAlias = path.join(dir, 'readme.txt')
    const plainFile = path.join(dir, 'plain.txt')
    await writeFile(noExtAlias, bookmarkPayload, { mode: 0o644 })
    await writeFile(disguisedAlias, bookmarkPayload, { mode: 0o644 })
    await symlink(noExtAlias, symlinkToAlias)
    await writeFile(plainFile, 'hello world\n', { mode: 0o644 })

    const openPath = vi.fn<(file: string) => Promise<string>>(async () => '')

    // Bookmark header aliases are refused on darwin even without execute bits or blocked extension.
    await expect(openLocalFile(noExtAlias, { platform: 'darwin', openPath })).rejects.toThrow(
      /Calculator.*executable/i,
    )
    await expect(openLocalFile(disguisedAlias, { platform: 'darwin', openPath })).rejects.toThrow(
      /notes\.md.*executable/i,
    )
    await expect(openLocalFile(symlinkToAlias, { platform: 'darwin', openPath })).rejects.toThrow(
      /readme\.txt.*executable/i,
    )

    // Injected classic alias detection and fail-closed probe errors also refuse to open.
    await expect(
      openLocalFile(plainFile, {
        platform: 'darwin',
        isMacosAlias: async () => true,
        openPath,
      }),
    ).rejects.toThrow(/plain\.txt.*executable/i)
    await expect(
      openLocalFile(plainFile, {
        platform: 'darwin',
        isMacosAlias: async () => {
          throw new Error('xattr permission denied')
        },
        openPath,
      }),
    ).rejects.toThrow(/plain\.txt.*xattr permission denied/i)
    expect(openPath).not.toHaveBeenCalled()

    // Normal regular file still opens on darwin.
    await openLocalFile(plainFile, { platform: 'darwin', openPath })
    expect(openPath).toHaveBeenCalledTimes(1)
  })
})

describe('macos-alias helpers (#12871)', () => {
  it('detects macOS bookmark headers and FinderInfo kIsAlias flags without false positives', () => {
    const bookmark = Buffer.concat([
      Buffer.from('book', 'ascii'),
      Buffer.alloc(4),
      Buffer.from('mark', 'ascii'),
      Buffer.alloc(4),
    ])
    const bookmarkWithLength = Buffer.concat([
      Buffer.from('book', 'ascii'),
      Buffer.from([0x20, 0x01, 0x00, 0x00]),
      Buffer.from('mark', 'ascii'),
      Buffer.alloc(4),
    ])
    expect(hasMacosBookmarkAliasHeader(bookmark)).toBe(true)
    expect(hasMacosBookmarkAliasHeader(bookmarkWithLength)).toBe(true)
    expect(hasMacosBookmarkAliasHeader(Buffer.from('book\0\0\0\0mark'))).toBe(false)
    expect(hasMacosBookmarkAliasHeader(Buffer.from('# Regular markdown file\n'))).toBe(false)

    const aliasInfo = Buffer.alloc(32)
    Buffer.from('alisMACS', 'ascii').copy(aliasInfo, 0)
    aliasInfo.writeUInt16BE(0x8000, 8)
    const combinedAliasInfo = Buffer.alloc(32)
    combinedAliasInfo.writeUInt16BE(0x800c, 8)
    const redLabelInfo = Buffer.alloc(32)
    redLabelInfo.writeUInt16BE(0x000c, 8)

    expect(hasFinderInfoAliasFlag(aliasInfo)).toBe(true)
    expect(hasFinderInfoAliasFlag(combinedAliasInfo)).toBe(true)
    expect(hasFinderInfoAliasFlag(redLabelInfo)).toBe(false)
    expect(hasFinderInfoAliasFlag(Buffer.alloc(32))).toBe(false)
    expect(hasFinderInfoAliasFlag(Buffer.alloc(8))).toBe(false)

    const parsed = parseXattrHexOutput(
      '61 6C 69 73 4D 41 43 53 80 00 00 00 00 00 00 00 \n00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 \n',
    )
    expect(parsed).not.toBeNull()
    expect(hasFinderInfoAliasFlag(parsed!)).toBe(true)
    expect(parseXattrHexOutput('not-hex')).toBeNull()
    expect(parseXattrHexOutput('abc')).toBeNull()
  })

  it('invokes /usr/bin/xattr safely with -- guard, ignores missing/unsupported xattrs, and fails closed on errors', async () => {
    const calls: Array<{ file: string; args: readonly string[]; lcAll?: string }> = []
    let nextResult: (() => Promise<{ stdout: string; stderr: string }>) | null = null
    const runCommand: RunXattrCommand = async (file, args, options) => {
      calls.push({ file, args, lcAll: options.env['LC_ALL'] })
      return await nextResult!()
    }

    // 1. Alias FinderInfo hex payload detected on empty data fork (classic resource-fork alias).
    nextResult = async () => ({
      stdout:
        '61 6C 69 73 4D 41 43 53 80 00 00 00 00 00 00 00 \n00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 \n',
      stderr: '',
    })
    expect(
      await isMacosFinderAlias('/tmp/-weird alias', {
        readHeader: async () => Buffer.alloc(0),
        runCommand,
      }),
    ).toBe(true)
    expect(calls[0]).toEqual({
      file: '/usr/bin/xattr',
      args: ['-s', '-px', '--', 'com.apple.FinderInfo', '/tmp/-weird alias'],
      lcAll: 'C',
    })

    // 2. Missing xattr or unsupported filesystem returns null / false.
    for (const err of [
      Object.assign(new Error('missing'), {
        stderr: 'xattr: /tmp/a: No such xattr: com.apple.FinderInfo\n',
      }),
      Object.assign(new Error('enoattr'), { code: 'ENOATTR' }),
      Object.assign(new Error('enotsup'), { code: 'ENOTSUP' }),
      Object.assign(new Error('op not supported'), {
        stderr: "xattr: [Errno 45] Operation not supported: '/mnt/a'\n",
      }),
    ]) {
      nextResult = async () => {
        throw err
      }
      expect(await readMacosFinderInfo('/tmp/a', runCommand)).toBeNull()
    }

    // 3. Unexpected errors, stderr warnings, and malformed hex fail closed.
    nextResult = async () => {
      throw Object.assign(new Error('permission denied'), {
        stderr: "xattr: [Errno 13] Permission denied: '/tmp/secret'\n",
      })
    }
    await expect(readMacosFinderInfo('/tmp/secret', runCommand)).rejects.toThrow(
      /Permission denied/,
    )

    nextResult = async () => ({ stdout: '61 6C', stderr: 'xattr: unexpected warning\n' })
    await expect(readMacosFinderInfo('/tmp/warn', runCommand)).rejects.toThrow(/unexpected warning/)

    nextResult = async () => ({ stdout: 'ZZ ZZ', stderr: '' })
    await expect(readMacosFinderInfo('/tmp/badhex', runCommand)).rejects.toThrow(/parse/)

    // 4. Bookmark header short-circuits without spawning xattr.
    const spyRun = vi.fn(runCommand)
    const bookmark = Buffer.concat([
      Buffer.from('book', 'ascii'),
      Buffer.alloc(4),
      Buffer.from('mark', 'ascii'),
      Buffer.alloc(4),
    ])
    expect(
      await isMacosFinderAlias('/tmp/bookmark', {
        readHeader: async () => bookmark,
        runCommand: spyRun,
      }),
    ).toBe(true)
    expect(spyRun).not.toHaveBeenCalled()
  })

  describe.skipIf(process.platform !== 'darwin')(
    'real macOS FinderInfo extended attributes',
    () => {
      it('blocks classic zero-byte FinderInfo alias files while allowing non-alias Finder-tagged files', async () => {
        const dir = await makeTempDir()
        const classicAlias = path.join(dir, '-classic-alias')
        const taggedDoc = path.join(dir, 'tagged.md')
        await writeFile(classicAlias, '', { mode: 0o644 })
        await writeFile(taggedDoc, '# Tagged doc\n', { mode: 0o644 })

        const aliasHex = `616c69734d4143538000${'00'.repeat(22)}`
        const redTagHex = `${'00'.repeat(8)}000c${'00'.repeat(22)}`
        await execFileAsync('/usr/bin/xattr', [
          '-wx',
          '--',
          'com.apple.FinderInfo',
          aliasHex,
          classicAlias,
        ])
        await execFileAsync('/usr/bin/xattr', [
          '-wx',
          '--',
          'com.apple.FinderInfo',
          redTagHex,
          taggedDoc,
        ])

        const openPath = vi.fn<(file: string) => Promise<string>>(async () => '')
        await expect(openLocalFile(classicAlias, { openPath })).rejects.toThrow(
          /-classic-alias.*executable/i,
        )
        expect(openPath).not.toHaveBeenCalled()

        await openLocalFile(taggedDoc, { openPath })
        expect(openPath).toHaveBeenCalledTimes(1)
      })
    },
  )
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
