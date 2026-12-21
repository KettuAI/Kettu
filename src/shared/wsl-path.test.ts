import { describe, expect, it } from 'vitest'
import {
  isSafeWslDistroName,
  mapWslPathToWindows,
  normalizeWslUncPath,
  parseWslUncPath,
  resolveFileLinkLocalTarget,
  resolveHostMediaWslPath,
  stripWindowsExtendedPrefix,
} from './wsl-path'

describe('isSafeWslDistroName', () => {
  it('accepts valid WSL distribution names including dots, hyphens, and spaces', () => {
    expect(isSafeWslDistroName('Ubuntu')).toBe(true)
    expect(isSafeWslDistroName('Ubuntu-24.04')).toBe(true)
    expect(isSafeWslDistroName('Ubuntu-26.04.1')).toBe(true)
    expect(isSafeWslDistroName('My Dev Distro')).toBe(true)
    expect(isSafeWslDistroName('Debian_12')).toBe(true)
  })

  it.each([
    null,
    undefined,
    123,
    '',
    '   ',
    ' Ubuntu',
    'Ubuntu ',
    '-Ubuntu',
    '.',
    '..',
    'Ubuntu.',
    'Ubuntu/evil',
    'Ubuntu\\evil',
    '../evil',
    'Ubuntu:stream',
    'Ubuntu*bad',
    'Ubuntu?bad',
    'Ubuntu"bad',
    'Ubuntu<bad',
    'Ubuntu>bad',
    'Ubuntu|bad',
    'Ubuntu\0bad',
    'Ubuntu\nbad',
    'a'.repeat(256),
  ])('rejects unsafe or malformed distro name %j', (value) => {
    expect(isSafeWslDistroName(value)).toBe(false)
  })
})

describe('mapWslPathToWindows', () => {
  it('maps /mnt/<single-letter> paths to uppercase Windows drive paths', () => {
    expect(mapWslPathToWindows('/mnt/d/work/demo.mp4', 'Ubuntu-26.04')).toBe('D:\\work\\demo.mp4')
    expect(mapWslPathToWindows('/mnt/c', 'Ubuntu')).toBe('C:\\')
    expect(mapWslPathToWindows('/mnt/c/', 'Ubuntu')).toBe('C:\\')
    expect(mapWslPathToWindows('/mnt/C/Users/Dev/My Docs/a b.png', 'Ubuntu')).toBe(
      'C:\\Users\\Dev\\My Docs\\a b.png',
    )
    expect(mapWslPathToWindows('/mnt//d///projects//app/index.mjs', 'Ubuntu')).toBe(
      'D:\\projects\\app\\index.mjs',
    )
  })

  it('preserves non-drive /mnt paths and maps Linux filesystem paths to \\\\wsl.localhost\\<distro>', () => {
    expect(mapWslPathToWindows('/mnt/custom/data.png', 'Ubuntu-26.04')).toBe(
      '\\\\wsl.localhost\\Ubuntu-26.04\\mnt\\custom\\data.png',
    )
    expect(mapWslPathToWindows('/mnt/wsl/shared/out.mp4', 'Ubuntu')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\mnt\\wsl\\shared\\out.mp4',
    )
    expect(mapWslPathToWindows('/mnt/c1/file.txt', 'Ubuntu')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\mnt\\c1\\file.txt',
    )
    expect(mapWslPathToWindows('/mnt', 'Ubuntu')).toBe('\\\\wsl.localhost\\Ubuntu\\mnt')
    expect(mapWslPathToWindows('/MNT/d/file.txt', 'Ubuntu')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\MNT\\d\\file.txt',
    )
    expect(mapWslPathToWindows('/home/user/a b.png', 'Ubuntu-26.04')).toBe(
      '\\\\wsl.localhost\\Ubuntu-26.04\\home\\user\\a b.png',
    )
    expect(mapWslPathToWindows('/home/user//dir///nested/script.mjs', 'Ubuntu-24.04')).toBe(
      '\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\dir\\nested\\script.mjs',
    )
    expect(mapWslPathToWindows('/home/中文用户/截图 2026.png', 'Ubuntu')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\中文用户\\截图 2026.png',
    )
    expect(mapWslPathToWindows('/', 'Ubuntu')).toBe('\\\\wsl.localhost\\Ubuntu\\')
  })

  it('normalizes dot and parent segments cleanly across /mnt and Linux paths', () => {
    expect(mapWslPathToWindows('/home/user/./docs/../img/a.png', 'Ubuntu')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\user\\img\\a.png',
    )
    expect(mapWslPathToWindows('/home/user/../../mnt/d/video.mp4', 'Ubuntu')).toBe('D:\\video.mp4')
    expect(mapWslPathToWindows('/mnt/d/sub/../../../home/user/a.mjs', 'Ubuntu')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\user\\a.mjs',
    )
  })

  it('returns null for relative paths, UNC/network inputs, backslashes, NUL bytes, or invalid distros', () => {
    expect(mapWslPathToWindows('', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('home/user/a.png', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('./a.png', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('//server/share/a.png', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('\\\\server\\share\\a.png', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('C:\\Users\\a.png', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('file:///home/user/a.png', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('~/a.png', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('/home/user/..\\..\\evil', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('/home/user/a\0b.png', 'Ubuntu')).toBeNull()
    expect(mapWslPathToWindows('/home/user/a.png', '')).toBeNull()
    expect(mapWslPathToWindows('/home/user/a.png', '../evil')).toBeNull()
    expect(mapWslPathToWindows('/home/user/a.png', 'Ubuntu\\evil')).toBeNull()
    expect(mapWslPathToWindows('/home/user/a.png', 'Ubuntu/evil')).toBeNull()
  })
})

describe('parseWslUncPath and normalizeWslUncPath', () => {
  it('parses strict \\\\wsl.localhost\\<distro> paths and guards legacy \\\\wsl$ prefix', () => {
    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu-26.04\\home\\user\\a.png')).toEqual({
      prefix: 'wsl.localhost',
      distro: 'Ubuntu-26.04',
      rest: 'home\\user\\a.png',
    })
    expect(parseWslUncPath('\\\\WSL.LOCALHOST\\Ubuntu\\')).toEqual({
      prefix: 'wsl.localhost',
      distro: 'Ubuntu',
      rest: '',
    })

    // Legacy \\wsl$ and extended \\?\UNC\ are rejected on untrusted input by default.
    expect(parseWslUncPath('\\\\wsl$\\Ubuntu\\home\\user\\a.png')).toBeNull()
    expect(parseWslUncPath('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\user\\a.png')).toBeNull()

    // Allowed only when explicitly enabled for canonicalized OS realpath() outputs.
    expect(
      parseWslUncPath('\\\\wsl$\\Ubuntu\\home\\user\\a.png', { allowLegacyPrefix: true }),
    ).toEqual({
      prefix: 'wsl$',
      distro: 'Ubuntu',
      rest: 'home\\user\\a.png',
    })
    expect(
      parseWslUncPath('\\\\?\\UNC\\wsl$\\Ubuntu\\home\\user\\a.png', { allowLegacyPrefix: true }),
    ).toEqual({
      prefix: 'wsl$',
      distro: 'Ubuntu',
      rest: 'home\\user\\a.png',
    })
  })

  it('rejects non-WSL UNC hosts, forward slashes, and unsafe distro segments', () => {
    expect(parseWslUncPath('\\\\evil\\share\\a.png')).toBeNull()
    expect(parseWslUncPath('\\\\wsl.localhost.evil.com\\Ubuntu\\a.png')).toBeNull()
    expect(parseWslUncPath('//wsl.localhost/Ubuntu/home/user/a.png')).toBeNull()
    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu/home\\user\\a.png')).toBeNull()
    expect(parseWslUncPath('\\\\wsl.localhost\\..\\home\\user\\a.png')).toBeNull()
    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu.\\home\\user\\a.png')).toBeNull()
    expect(parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home/user\\a.png')).toBeNull()
  })

  it('normalizes extended and legacy WSL prefixes to \\\\wsl.localhost\\<distro>', () => {
    const allowed = new Set(['ubuntu-26.04'])
    expect(stripWindowsExtendedPrefix('\\\\?\\C:\\Work\\a.png')).toBe('C:\\Work\\a.png')
    expect(stripWindowsExtendedPrefix('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\a.png')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\a.png',
    )
    expect(normalizeWslUncPath('\\\\?\\UNC\\wsl$\\Ubuntu-26.04\\home\\user\\a.png', allowed)).toBe(
      '\\\\wsl.localhost\\Ubuntu-26.04\\home\\user\\a.png',
    )
    // Unregistered distros stay untouched rather than being promoted.
    expect(normalizeWslUncPath('\\\\wsl$\\Other\\home\\user\\a.png', allowed)).toBe(
      '\\\\wsl$\\Other\\home\\user\\a.png',
    )
  })
})

describe('resolveHostMediaWslPath', () => {
  it('resolves project/workspace media with withinRoot containment when sessionId is null', () => {
    expect(
      resolveHostMediaWslPath(
        {
          projectPath: '/home/dev/.kettu/bots/bot-1/workspace',
          path: 'notes/shot.png',
          sessionId: null,
        },
        'Ubuntu-26.04',
      ),
    ).toEqual({
      targetPath:
        '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\.kettu\\bots\\bot-1\\workspace\\notes\\shot.png',
      withinRoot: '\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\.kettu\\bots\\bot-1\\workspace',
    })

    expect(
      resolveHostMediaWslPath(
        {
          projectPath: '/mnt/d/projects/demo',
          path: 'assets/clip.mp4',
          sessionId: null,
        },
        'Ubuntu-26.04',
      ),
    ).toEqual({
      targetPath: 'D:\\projects\\demo\\assets\\clip.mp4',
      withinRoot: 'D:\\projects\\demo',
    })

    // Relative escapes, file:// URIs, and ~/ paths are refused for sessionless project reads.
    expect(
      resolveHostMediaWslPath(
        { projectPath: '/home/dev/proj', path: '../secret.png', sessionId: null },
        'Ubuntu',
      ),
    ).toBeNull()
    expect(
      resolveHostMediaWslPath(
        { projectPath: '/home/dev/proj', path: 'file:///etc/passwd', sessionId: null },
        'Ubuntu',
      ),
    ).toBeNull()
    expect(
      resolveHostMediaWslPath(
        { projectPath: '/home/dev/proj', path: '~/shot.png', sessionId: null },
        'Ubuntu',
      ),
    ).toBeNull()
  })

  it('resolves thread-named media paths including file:// URIs, /mnt/<drive>, and ~/ when home is known', () => {
    expect(
      resolveHostMediaWslPath(
        {
          projectPath: '/home/dev/proj',
          path: 'file:///mnt/d/renders/My%20Video.mp4',
          sessionId: 'sess-1',
        },
        'Ubuntu',
      ),
    ).toEqual({ targetPath: 'D:\\renders\\My Video.mp4' })

    expect(
      resolveHostMediaWslPath(
        {
          projectPath: '/home/dev/proj',
          path: 'file://localhost/home/dev/shots/a%20b.png',
          sessionId: 'sess-1',
        },
        'Ubuntu',
      ),
    ).toEqual({ targetPath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\shots\\a b.png' })

    expect(
      resolveHostMediaWslPath(
        {
          projectPath: '/home/dev/proj',
          path: '~/Pictures/demo.png',
          sessionId: 'sess-1',
        },
        'Ubuntu',
      ),
    ).toEqual({ targetPath: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\Pictures\\demo.png' })

    // Cannot safely guess Linux $HOME when projectPath lives under /mnt/d.
    expect(
      resolveHostMediaWslPath(
        {
          projectPath: '/mnt/d/proj',
          path: '~/Pictures/demo.png',
          sessionId: 'sess-1',
        },
        'Ubuntu',
      ),
    ).toBeNull()

    // Rejects remote file:// hosts and encoded path separators.
    expect(
      resolveHostMediaWslPath(
        {
          projectPath: '/home/dev/proj',
          path: 'file://evil.example/share/a.png',
          sessionId: 'sess-1',
        },
        'Ubuntu',
      ),
    ).toBeNull()
    expect(
      resolveHostMediaWslPath(
        {
          projectPath: '/home/dev/proj',
          path: 'file:///home/dev/%2f..%2fetc/a.png',
          sessionId: 'sess-1',
        },
        'Ubuntu',
      ),
    ).toBeNull()
  })
})

describe('resolveFileLinkLocalTarget', () => {
  const hostId = 'a'.repeat(32)

  it('returns native local paths unchanged and maps same-machine WSL 2 paths on Windows desktop', () => {
    expect(
      resolveFileLinkLocalTarget({
        projectPath: 'C:\\Work\\app',
        hostFile: 'C:\\Work\\app\\src\\index.mjs',
        web: false,
      }),
    ).toBe('C:\\Work\\app\\src\\index.mjs')

    expect(
      resolveFileLinkLocalTarget({
        projectPath: `kettu-host:${hostId}:/mnt/d/Work/app`,
        hostFile: '/mnt/d/Work/app/demo.mp4',
        web: false,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toBe('D:\\Work\\app\\demo.mp4')

    expect(
      resolveFileLinkLocalTarget({
        projectPath: `kettu-host:${hostId}:/home/dev/app`,
        hostFile: '/home/dev/app/shot.png',
        web: false,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toBe('\\\\wsl.localhost\\Ubuntu-26.04\\home\\dev\\app\\shot.png')
  })

  it('returns null for remote non-WSL hosts, web clients, and invalid distros', () => {
    expect(
      resolveFileLinkLocalTarget({
        projectPath: `kettu-host:${hostId}:/home/dev/app`,
        hostFile: '/home/dev/app/shot.png',
        web: false,
        wslDistro: null,
      }),
    ).toBeNull()

    expect(
      resolveFileLinkLocalTarget({
        projectPath: `kettu-host:${hostId}:/home/dev/app`,
        hostFile: '/home/dev/app/shot.png',
        web: true,
        wslDistro: 'Ubuntu-26.04',
      }),
    ).toBeNull()

    expect(
      resolveFileLinkLocalTarget({
        projectPath: `kettu-host:${hostId}:/home/dev/app`,
        hostFile: '/home/dev/app/shot.png',
        web: false,
        wslDistro: '../evil',
      }),
    ).toBeNull()
  })
})
