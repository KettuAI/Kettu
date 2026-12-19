import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let failWriteAfterBytes: number | null = null
let mockDownloadsDir = tmpdir()
const showSaveDialog =
  vi.fn<(...args: unknown[]) => Promise<{ canceled: boolean; filePath?: string }>>()

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      const flags = args[1]
      if (failWriteAfterBytes === null || flags === 'r') return handle
      const limit = failWriteAfterBytes
      const origWrite = handle.write.bind(handle)
      handle.write = (async (
        buffer: NodeJS.ArrayBufferView,
        offset?: number,
        length?: number,
        position?: number | null,
      ) => {
        const start = position ?? 0
        if (start >= limit) {
          const err = new Error('EFBIG: file too large, write') as NodeJS.ErrnoException
          err.code = 'EFBIG'
          throw err
        }
        const allowed = Math.min(length ?? buffer.byteLength, limit - start)
        return origWrite(buffer, offset, allowed, position)
      }) as typeof handle.write
      return handle
    },
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'downloads' ? mockDownloadsDir : mockDownloadsDir),
  },
  BrowserWindow: vi.fn(),
  clipboard: { write: vi.fn(async () => {}) },
  ClipboardItem: vi.fn(),
  dialog: {
    showSaveDialog: (...args: unknown[]) => showSaveDialog(...args),
    showOpenDialog: vi.fn(),
  },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) })),
  },
  nativeTheme: {},
  screen: {},
  session: { fromPartition: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: true } }))

const { exportConversationFile } = await import('./conversation-export')
const { exportUsageFile } = await import('./usage-export')
const { exportBotFile, saveBotWorkspaceFile } = await import('./bot-export')
const { exportThemeFile, exportThemePackage } = await import('./theme-dialogs')
const { saveMediaAs } = await import('./media-actions')
const { MediaGrants } = await import('./media')
const { ArtifactFiles } = await import('./artifacts/files')
const { Reports } = await import('./report')

describe('main export handlers atomic overwrite safety (#7527)', () => {
  let dir: string

  beforeEach(async () => {
    failWriteAfterBytes = null
    showSaveDialog.mockReset()
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-export-handlers-')))
    mockDownloadsDir = dir
  })

  afterEach(async () => {
    failWriteAfterBytes = null
    await rm(dir, { recursive: true, force: true })
  })

  it('exportConversationFile preserves existing Markdown when EFBIG fails mid-write and cleans temp', async () => {
    const target = path.join(dir, 'notes.md')
    await writeFile(target, 'original', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })

    failWriteAfterBytes = 4096
    await expect(exportConversationFile(null, 'notes', 'a'.repeat(8192))).rejects.toMatchObject({
      code: 'EFBIG',
    })

    expect(await readFile(target, 'utf8')).toBe('original')
    expect(await readdir(dir)).toEqual(['notes.md'])

    // Subsequent normal export overwrites cleanly.
    failWriteAfterBytes = null
    const written = await exportConversationFile(null, 'notes', '# Exported\n\nComplete\n')
    expect(written).toBe(target)
    expect(await readFile(target, 'utf8')).toBe('# Exported\n\nComplete\n')
    expect(await readdir(dir)).toEqual(['notes.md'])
  })

  it('exportConversationFile returns false on cancel without modifying existing file', async () => {
    const target = path.join(dir, 'notes.md')
    await writeFile(target, 'original', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: true })

    expect(await exportConversationFile(null, 'notes', '# New')).toBe(false)
    expect(await readFile(target, 'utf8')).toBe('original')
  })

  it('exportUsageFile preserves existing CSV/JSON file when EFBIG fails mid-write', async () => {
    const target = path.join(dir, 'usage.csv')
    await writeFile(target, 'date,tokens\n2026-01-01,10\n', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: target })

    failWriteAfterBytes = 4096
    await expect(exportUsageFile(null, 'usage', 'csv', 'a'.repeat(8192))).rejects.toMatchObject({
      code: 'EFBIG',
    })

    expect(await readFile(target, 'utf8')).toBe('date,tokens\n2026-01-01,10\n')
    expect(await readdir(dir)).toEqual(['usage.csv'])

    failWriteAfterBytes = null
    expect(await exportUsageFile(null, 'usage', 'csv', 'date,tokens\n2026-01-02,99\n')).toBe(target)
    expect(await readFile(target, 'utf8')).toBe('date,tokens\n2026-01-02,99\n')
  })

  it('exportBotFile and saveBotWorkspaceFile preserve existing destination on mid-write failure', async () => {
    const zipTarget = path.join(dir, 'bot.zip')
    await writeFile(zipTarget, Buffer.from('old-zip'))
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: zipTarget })

    failWriteAfterBytes = 4096
    await expect(
      exportBotFile(null, 'my-bot', new Uint8Array(8192).fill(0x5a)),
    ).rejects.toMatchObject({ code: 'EFBIG' })

    expect(await readFile(zipTarget, 'utf8')).toBe('old-zip')
    expect(await readdir(dir)).toEqual(['bot.zip'])

    // saveBotWorkspaceFile atomic copy safety
    const userData = path.join(dir, 'userdata')
    const botId = 'bot-abcdef1234'
    const workspace = path.join(userData, 'bots', botId, 'workspace')
    await mkdir(workspace, { recursive: true })
    await writeFile(path.join(workspace, 'report.md'), 'W'.repeat(8192), 'utf8')

    const copyDest = path.join(dir, 'saved-report.md')
    await writeFile(copyDest, 'old-report', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: copyDest })

    failWriteAfterBytes = 4096
    await expect(saveBotWorkspaceFile(null, botId, 'report.md', userData)).rejects.toMatchObject({
      code: 'EFBIG',
    })
    expect(await readFile(copyDest, 'utf8')).toBe('old-report')
    expect((await readdir(dir)).sort()).toEqual(['bot.zip', 'saved-report.md', 'userdata'])

    failWriteAfterBytes = null
    expect(await saveBotWorkspaceFile(null, botId, 'report.md', userData)).toBe(true)
    expect(await readFile(copyDest, 'utf8')).toBe('W'.repeat(8192))
  })

  it('exportThemeFile and exportThemePackage preserve existing files on mid-write failure', async () => {
    const themeTarget = path.join(dir, 'theme.json')
    await writeFile(themeTarget, '{"old":true}', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: themeTarget })

    const fakeStore = {
      exportName: () => 'custom-theme',
      buildMergedPackage: async () => ({
        ok: true as const,
        pkg: {
          theme: { name: 'Custom Theme' },
          files: [{ path: 'theme.json', data: Buffer.from('T'.repeat(16_384)) }],
        },
      }),
    }

    failWriteAfterBytes = 4096
    await expect(exportThemeFile(fakeStore as never, null, 'J'.repeat(8192))).rejects.toMatchObject(
      { code: 'EFBIG' },
    )
    expect(await readFile(themeTarget, 'utf8')).toBe('{"old":true}')
    expect(await readdir(dir)).toEqual(['theme.json'])

    const pkgTarget = path.join(dir, 'theme.zip')
    await writeFile(pkgTarget, 'old-pkg', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: pkgTarget })

    failWriteAfterBytes = 100
    await expect(
      exportThemePackage(fakeStore as never, null, {
        id: 't1',
        format: 'zip',
        metadata: { name: 'Custom Theme' },
      }),
    ).rejects.toMatchObject({ code: 'EFBIG' })
    expect(await readFile(pkgTarget, 'utf8')).toBe('old-pkg')
    expect((await readdir(dir)).sort()).toEqual(['theme.json', 'theme.zip'])
  })

  it('saveMediaAs, ArtifactFiles.exportAs, and Reports.save preserve existing files on mid-write failure', async () => {
    const mediaTarget = path.join(dir, 'pic.png')
    await writeFile(mediaTarget, 'old-pic', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: mediaTarget })

    const grants = new MediaGrants(10)
    failWriteAfterBytes = 4096
    await expect(
      saveMediaAs(
        null,
        { bytes: new Uint8Array(8192).fill(0x41), mimeType: 'image/png', name: 'pic.png' },
        grants,
      ),
    ).rejects.toMatchObject({ code: 'EFBIG' })
    expect(await readFile(mediaTarget, 'utf8')).toBe('old-pic')

    const artifactTarget = path.join(dir, 'doc.md')
    await writeFile(artifactTarget, 'old-doc', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: artifactTarget })

    const artifactFiles = new ArtifactFiles({
      contentDir: dir,
      content: async () => ({
        kind: 'found',
        version: 1,
        title: 'Doc',
        key: 'doc',
        strict: false,
        type: { name: 'document', format: 1 },
        files: [{ path: 'doc.md', file: path.join(dir, 'doc.md'), size: 10 }],
      }),
      importFile: async () => ({ ok: false, reason: 'failed' }) as never,
    })

    await expect(
      artifactFiles.exportAs(null, 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3', 1, 'md', async () => [
        { path: 'doc.md', bytes: new Uint8Array(8192).fill(0x42) },
      ]),
    ).rejects.toMatchObject({ code: 'EFBIG' })
    expect(await readFile(artifactTarget, 'utf8')).toBe('old-doc')

    // Reports.save atomic copy safety
    const reportsDir = path.join(dir, 'reports')
    await mkdir(reportsDir, { recursive: true })
    const bundlePath = path.join(reportsDir, 'bundle.zip')
    await writeFile(bundlePath, 'R'.repeat(8192), 'utf8')
    const reportTarget = path.join(dir, 'kettu-report.zip')
    await writeFile(reportTarget, 'old-report-zip', 'utf8')
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: reportTarget })

    const reports = new Reports(
      {
        build: async () => ({
          ok: true,
          file: bundlePath,
          files: [],
          size: 8192,
        }),
        parent: () => ({}),
        settings: () => ({}) as never,
        setVerbose: () => {},
        verboseUntil: () => null,
        onRecording: () => {},
        onRecorded: () => {},
        submit: async () => ({ ok: true, id: 'r1' }),
        about: async () => ({ version: '0.1.0', system: 'darwin' }),
      },
      reportsDir,
    )
    const prepared = await reports.prepare(null, {
      description: 'bug',
      range: { kind: 'hour' },
      extras: [],
      context: null,
    })
    await expect(reports.save(null, prepared.id)).rejects.toMatchObject({ code: 'EFBIG' })
    expect(await readFile(reportTarget, 'utf8')).toBe('old-report-zip')
    expect((await readdir(dir)).sort()).toEqual([
      'doc.md',
      'kettu-report.zip',
      'pic.png',
      'reports',
    ])
  })
})
