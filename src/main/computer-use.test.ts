import { describe, expect, it, vi } from 'vitest'
import type { ComputerIconImage, MacWorkspaceIconDeps } from './computer-use'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => '/repo',
    getFileIcon: vi.fn(),
  },
  desktopCapturer: {
    getSources: vi.fn(),
  },
  nativeImage: {
    createThumbnailFromPath: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
  },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => 'granted'),
    isTrustedAccessibilityClient: vi.fn(() => true),
  },
}))

const { createComputerAppIconReader, normalizeMacAppPath, readMacWorkspaceIcon } =
  await import('./computer-use')

const SAMPLE_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64')

function fakeImage(
  dataUrl: string,
  options: { empty?: boolean; width?: number; height?: number; resizedUrl?: string } = {},
): ComputerIconImage & { resize: ReturnType<typeof vi.fn> } {
  const empty = options.empty ?? false
  const width = options.width ?? 64
  const height = options.height ?? 64
  const resize = vi.fn<NonNullable<ComputerIconImage['resize']>>(() => ({
    isEmpty: () => empty,
    toDataURL: () => options.resizedUrl ?? dataUrl,
  }))
  return {
    isEmpty: () => empty,
    toDataURL: () => dataUrl,
    getSize: () => ({ width, height }),
    resize,
  }
}

describe('normalizeMacAppPath', () => {
  it('folds paths inside .app bundles and helper bundles back to the outermost .app', () => {
    expect(normalizeMacAppPath('/Applications/WeChat.app')).toBe('/Applications/WeChat.app')
    expect(normalizeMacAppPath('/Applications/WeChat.app/')).toBe('/Applications/WeChat.app')
    expect(normalizeMacAppPath('/Applications/WeChat.app///')).toBe('/Applications/WeChat.app')
    expect(normalizeMacAppPath('/Applications/WeChat.app/Contents/MacOS/WeChat')).toBe(
      '/Applications/WeChat.app',
    )
    expect(
      normalizeMacAppPath(
        '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper',
      ),
    ).toBe('/Applications/Antigravity.app')
    expect(normalizeMacAppPath('/Applications/MyTool.APP/Contents/MacOS/MyTool')).toBe(
      '/Applications/MyTool.APP',
    )
    expect(normalizeMacAppPath('/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code')).toBe(
      '/Applications/T3 Code (Beta).app',
    )
    expect(normalizeMacAppPath('/Applications/App Name.app/Contents/MacOS/App Name')).toBe(
      '/Applications/App Name.app',
    )
  })

  it('leaves non-bundle paths and misleading directory names untouched', () => {
    expect(normalizeMacAppPath('/Applications/my.app.backup/bin/run')).toBe(
      '/Applications/my.app.backup/bin/run',
    )
    expect(normalizeMacAppPath('/Users/dev/my.apple/bin/tool')).toBe('/Users/dev/my.apple/bin/tool')
    expect(normalizeMacAppPath('/Applications/.app/Contents/MacOS/bin')).toBe(
      '/Applications/.app/Contents/MacOS/bin',
    )
    expect(normalizeMacAppPath('/usr/bin/python3')).toBe('/usr/bin/python3')
    expect(normalizeMacAppPath('/')).toBe('/')
    expect(normalizeMacAppPath('')).toBe('')
  })
})

describe('readMacWorkspaceIcon', () => {
  it('passes untrusted paths strictly via argv after -- and validates PNG output', async () => {
    const evilPath = `/Applications/-evil'$(id)"\`\n.app`
    const execFile = vi.fn<NonNullable<MacWorkspaceIconDeps['execFile']>>(async () => ({
      stdout: `  ${SAMPLE_PNG_BASE64}\n`,
    }))

    const url = await readMacWorkspaceIcon(evilPath, { execFile, size: 64, timeoutMs: 2500 })

    expect(url).toBe(`data:image/png;base64,${SAMPLE_PNG_BASE64}`)
    expect(execFile).toHaveBeenCalledTimes(1)
    const [file, args, opts] = execFile.mock.calls[0]!
    expect(file).toBe('/usr/bin/osascript')
    expect(args[0]).toBe('-l')
    expect(args[1]).toBe('JavaScript')
    expect(args[2]).toBe('-e')
    // The script source must be static and never contain the interpolated file path.
    expect(args[3]).not.toContain(evilPath)
    expect(args[4]).toBe('--')
    expect(args[5]).toBe(evilPath)
    expect(args[6]).toBe('64')
    expect(opts).toEqual({
      timeout: 2500,
      maxBuffer: 2 * 1024 * 1024,
      killSignal: 'SIGKILL',
    })
  })

  it('returns null on empty paths, non-PNG stdout, or subprocess failure', async () => {
    const execFile = vi.fn(async () => ({ stdout: Buffer.from('not-a-png').toString('base64') }))
    expect(await readMacWorkspaceIcon('', { execFile })).toBeNull()
    expect(execFile).not.toHaveBeenCalled()

    expect(await readMacWorkspaceIcon('/Applications/WeChat.app', { execFile })).toBeNull()

    const failingExec = vi.fn(async () => {
      throw new Error('killed')
    })
    expect(
      await readMacWorkspaceIcon('/Applications/WeChat.app', { execFile: failingExec }),
    ).toBeNull()
  })
})

describe('createComputerAppIconReader on macOS', () => {
  it('resolves symlinks, resizes thumbnails to 64px, and never calls app.getFileIcon', async () => {
    const image = fakeImage('data:image/png;base64,raw', {
      width: 128,
      height: 128,
      resizedUrl: 'data:image/png;base64,safari64',
    })
    const realpath = vi.fn(async (file: string) =>
      file === '/Applications/Safari.app'
        ? '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app'
        : file,
    )
    const createThumbnail = vi.fn(async () => image)
    const readMacFallback = vi.fn(async () => 'data:image/png;base64,fallback')
    const getFileIcon = vi.fn(async () => fakeImage('data:image/png;base64,generic'))

    const readIcon = createComputerAppIconReader({
      platform: 'darwin',
      realpath,
      createThumbnail,
      readMacFallback,
      getFileIcon,
    })

    const url = await readIcon('/Applications/Safari.app')
    expect(url).toBe('data:image/png;base64,safari64')
    expect(createThumbnail).toHaveBeenCalledWith(
      '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app',
      { width: 64, height: 64 },
    )
    expect(image.resize).toHaveBeenCalledWith({ width: 64, quality: 'best' })
    expect(readMacFallback).not.toHaveBeenCalled()
    expect(getFileIcon).not.toHaveBeenCalled()
  })

  it('folds a symlinked binary outside a bundle back to the resolved .app bundle', async () => {
    const realpath = vi.fn(async (file: string) => {
      if (file === '/usr/local/bin/code') {
        return '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
      }
      return file
    })
    const createThumbnail = vi.fn(async () => fakeImage('data:image/png;base64,vscode'))

    const readIcon = createComputerAppIconReader({
      platform: 'darwin',
      realpath,
      createThumbnail,
      readMacFallback: vi.fn(async () => null),
    })

    expect(await readIcon('/usr/local/bin/code')).toBe('data:image/png;base64,vscode')
    expect(createThumbnail).toHaveBeenCalledWith('/Applications/Visual Studio Code.app', {
      width: 64,
      height: 64,
    })
  })

  it('falls back to NSWorkspace when QuickLook throws, returns empty, or times out', async () => {
    const readMacFallback = vi.fn(async () => 'data:image/png;base64,nsworkspace')
    const getFileIcon = vi.fn(async () => fakeImage('data:image/png;base64,generic'))

    // Case 1: QuickLook throws.
    const readerThrow = createComputerAppIconReader({
      platform: 'darwin',
      realpath: async (p) => p,
      createThumbnail: async () => {
        throw new Error('QuickLook failed')
      },
      readMacFallback,
      getFileIcon,
    })
    expect(await readerThrow('/Applications/WeChat.app')).toBe('data:image/png;base64,nsworkspace')

    // Case 2: QuickLook returns an empty image.
    const readerEmpty = createComputerAppIconReader({
      platform: 'darwin',
      realpath: async (p) => p,
      createThumbnail: async () => fakeImage('', { empty: true }),
      readMacFallback,
      getFileIcon,
    })
    expect(await readerEmpty('/Applications/Telegram.app')).toBe(
      'data:image/png;base64,nsworkspace',
    )

    // Case 3: QuickLook hangs past the timeout.
    const readerTimeout = createComputerAppIconReader({
      platform: 'darwin',
      realpath: async (p) => p,
      createThumbnail: () => new Promise(() => {}),
      readMacFallback,
      getFileIcon,
      timeoutMs: 25,
    })
    expect(await readerTimeout('/Applications/Kettu.app')).toBe('data:image/png;base64,nsworkspace')
    expect(readMacFallback).toHaveBeenCalledTimes(3)
    expect(getFileIcon).not.toHaveBeenCalled()
  })

  it('returns null without invoking QuickLook or NSWorkspace when the path does not exist', async () => {
    const createThumbnail = vi.fn()
    const readMacFallback = vi.fn()
    const readIcon = createComputerAppIconReader({
      platform: 'darwin',
      realpath: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      createThumbnail,
      readMacFallback,
    })

    expect(await readIcon('/Applications/Missing.app')).toBeNull()
    expect(createThumbnail).not.toHaveBeenCalled()
    expect(readMacFallback).not.toHaveBeenCalled()
  })

  it('does not cache failures so transient errors recover on the next call', async () => {
    let attempt = 0
    const createThumbnail = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('temporary failure')
      return fakeImage('data:image/png;base64,recovered')
    })
    const readMacFallback = vi.fn(async () => null)

    const readIcon = createComputerAppIconReader({
      platform: 'darwin',
      realpath: async (p) => p,
      createThumbnail,
      readMacFallback,
    })

    expect(await readIcon('/Applications/WeChat.app')).toBeNull()
    expect(await readIcon('/Applications/WeChat.app')).toBe('data:image/png;base64,recovered')
    // Subsequent hit comes from cache.
    expect(await readIcon('/Applications/WeChat.app')).toBe('data:image/png;base64,recovered')
    expect(createThumbnail).toHaveBeenCalledTimes(2)
  })

  it('deduplicates concurrent lookups across normalized aliases of the same .app', async () => {
    let resolveThumb!: (image: ComputerIconImage) => void
    const createThumbnail = vi.fn(
      () =>
        new Promise<ComputerIconImage>((resolve) => {
          resolveThumb = resolve
        }),
    )

    const readIcon = createComputerAppIconReader({
      platform: 'darwin',
      realpath: async (p) => p,
      createThumbnail,
      readMacFallback: async () => null,
    })

    const p1 = readIcon('/Applications/WeChat.app')
    const p2 = readIcon('/Applications/WeChat.app/Contents/MacOS/WeChat')
    const p3 = readIcon('/Applications/WeChat.app/')
    expect(p1).toBe(p2)
    expect(p1).toBe(p3)

    await vi.waitFor(() => expect(createThumbnail).toHaveBeenCalledTimes(1))
    resolveThumb(fakeImage('data:image/png;base64,wechat'))
    expect(await Promise.all([p1, p2, p3])).toEqual([
      'data:image/png;base64,wechat',
      'data:image/png;base64,wechat',
      'data:image/png;base64,wechat',
    ])
    expect(createThumbnail).toHaveBeenCalledTimes(1)
  })

  it('evicts the least recently used entry when the cache exceeds capacity', async () => {
    const createThumbnail = vi.fn(async (file: string) =>
      fakeImage(`data:image/png;base64,${file}`),
    )
    const readIcon = createComputerAppIconReader({
      platform: 'darwin',
      realpath: async (p) => p,
      createThumbnail,
      readMacFallback: async () => null,
      maxCached: 2,
    })

    await readIcon('/Applications/A.app')
    await readIcon('/Applications/B.app')
    // Touch A so B becomes least recently used.
    await readIcon('/Applications/A.app')
    await readIcon('/Applications/C.app')

    // A and C remain cached; B was evicted and reloads.
    await readIcon('/Applications/A.app')
    await readIcon('/Applications/C.app')
    expect(createThumbnail).toHaveBeenCalledTimes(3)

    await readIcon('/Applications/B.app')
    expect(createThumbnail).toHaveBeenCalledTimes(4)
  })
})

describe('createComputerAppIconReader on non-macOS platforms', () => {
  it('uses app.getFileIcon on Windows and Linux without touching macOS helpers', async () => {
    const getFileIcon = vi.fn(async (file: string) => fakeImage(`data:image/png;base64,${file}`))
    const createThumbnail = vi.fn()
    const readMacFallback = vi.fn()

    const winReader = createComputerAppIconReader({
      platform: 'win32',
      getFileIcon,
      createThumbnail,
      readMacFallback,
    })

    const url = await winReader('C:\\Program Files\\App\\app.exe')
    expect(url).toBe('data:image/png;base64,C:\\Program Files\\App\\app.exe')
    expect(getFileIcon).toHaveBeenCalledWith('C:\\Program Files\\App\\app.exe', { size: 'normal' })
    expect(createThumbnail).not.toHaveBeenCalled()
    expect(readMacFallback).not.toHaveBeenCalled()
  })

  it('returns null without caching when app.getFileIcon fails or returns an empty image', async () => {
    let calls = 0
    const getFileIcon = vi.fn(async () => {
      calls += 1
      if (calls === 1) return fakeImage('', { empty: true })
      if (calls === 2) throw new Error('icon unavailable')
      return fakeImage('data:image/png;base64,ok')
    })

    const linuxReader = createComputerAppIconReader({
      platform: 'linux',
      getFileIcon,
    })

    expect(await linuxReader('/usr/bin/gedit')).toBeNull()
    expect(await linuxReader('/usr/bin/gedit')).toBeNull()
    expect(await linuxReader('/usr/bin/gedit')).toBe('data:image/png;base64,ok')
    expect(await linuxReader('/usr/bin/gedit')).toBe('data:image/png;base64,ok')
    expect(getFileIcon).toHaveBeenCalledTimes(3)
  })
})
