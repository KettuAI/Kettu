import { mkdtemp, rm } from 'node:fs/promises'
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
}))

const { dialog } = await import('electron')
const { Editors } = await import('./editors')

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-editors-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.mocked(dialog.showOpenDialog).mockReset()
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
