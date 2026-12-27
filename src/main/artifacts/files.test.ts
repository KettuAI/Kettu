import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { artifactRef } from '@shared/artifacts'
import type { ArtifactContentResult } from '@shared/host-control'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)
const ARTIFACT_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const WINDOWS_ILLEGAL = /[<>:"/\\|?*\p{Cc}]/u

let mockDownloadsDir = os.tmpdir()
const openExternalMock = vi.fn<(url: string) => Promise<void>>(async () => {})
const showItemInFolderMock = vi.fn<(fullPath: string) => void>()
const showSaveDialogMock =
  vi.fn<(...args: unknown[]) => Promise<{ canceled: boolean; filePath?: string }>>()

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'downloads' ? mockDownloadsDir : mockDownloadsDir),
  },
  dialog: {
    showSaveDialog: (...args: unknown[]) => showSaveDialogMock(...args),
    showOpenDialog: vi.fn(),
  },
  shell: {
    openExternal: (url: string) => openExternalMock(url),
    showItemInFolder: (fullPath: string) => showItemInFolderMock(fullPath),
  },
}))

const { ArtifactFiles, UnsafeArtifactStagingError, copyOutName } = await import('./files')

function assertWindowsSafeRelativePath(rootDir: string, targetPath: string): void {
  const rel = path.relative(rootDir, targetPath)
  expect(rel).not.toBe('')
  expect(rel.startsWith('..')).toBe(false)
  for (const segment of rel.split(path.sep)) {
    expect(segment).not.toBe('')
    expect(segment).not.toMatch(WINDOWS_ILLEGAL)
    expect(segment).not.toMatch(/[. ]$/)
  }
}

describe('copyOutName', () => {
  it('keeps local ids readable and isolates remote refs without Windows-illegal characters', () => {
    const local = copyOutName(ARTIFACT_ID, 1)
    const remoteA = copyOutName(artifactRef(HOST_A, ARTIFACT_ID), 1)
    const remoteB = copyOutName(artifactRef(HOST_B, ARTIFACT_ID), 1)
    const remoteAv2 = copyOutName(artifactRef(HOST_A, ARTIFACT_ID), 2)

    expect(local).toBe(`${ARTIFACT_ID}-v1`)
    for (const name of [local, remoteA, remoteB, remoteAv2]) {
      expect(name).not.toContain(':')
      expect(name).not.toMatch(WINDOWS_ILLEGAL)
      expect(name).not.toMatch(/[. ]$/)
    }
    expect(new Set([local, remoteA, remoteB, remoteAv2]).size).toBe(4)
  })
})

describe('ArtifactFiles remote artifact handling (#7549)', () => {
  let root: string
  let contentDir: string
  let remoteDir: string
  let tempDir: string

  beforeEach(async () => {
    openExternalMock.mockReset()
    showItemInFolderMock.mockReset()
    showSaveDialogMock.mockReset()
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-artifact-files-')))
    contentDir = path.join(root, 'content')
    remoteDir = path.join(root, 'remote')
    tempDir = path.join(root, 'temp')
    mockDownloadsDir = path.join(root, 'downloads')
    await Promise.all([
      mkdir(contentDir, { recursive: true }),
      mkdir(remoteDir, { recursive: true }),
      mkdir(mockDownloadsDir, { recursive: true }),
    ])
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('openExternal and reveal copy single-file remote and local artifacts to Windows-safe files without collisions', async () => {
    const fileLocal = path.join(contentDir, 'local-index')
    const fileA = path.join(remoteDir, 'host-a', 'index')
    const fileB = path.join(remoteDir, 'host-b', 'index')
    await mkdir(path.dirname(fileA), { recursive: true })
    await mkdir(path.dirname(fileB), { recursive: true })
    await writeFile(fileLocal, '<h1>From Local</h1>', 'utf8')
    await writeFile(fileA, '<h1>From Host A</h1>', 'utf8')
    await writeFile(fileB, '<h1>From Host B</h1>', 'utf8')

    const refA = artifactRef(HOST_A, ARTIFACT_ID)
    const refB = artifactRef(HOST_B, ARTIFACT_ID)
    const store = new Map<string, ArtifactContentResult>([
      [
        ARTIFACT_ID,
        {
          kind: 'found',
          version: 1,
          title: 'Local Single',
          key: '0'.repeat(64),
          strict: false,
          files: [{ path: 'index.html', file: fileLocal, size: 19 }],
        },
      ],
      [
        refA,
        {
          kind: 'found',
          version: 1,
          title: 'Remote Single A',
          key: 'a'.repeat(64),
          strict: false,
          files: [{ path: 'index.html', file: fileA, size: 20 }],
        },
      ],
      [
        refB,
        {
          kind: 'found',
          version: 1,
          title: 'Remote Single B',
          key: 'b'.repeat(64),
          strict: false,
          files: [{ path: 'index.html', file: fileB, size: 20 }],
        },
      ],
    ])

    const files = new ArtifactFiles({
      contentDir,
      remoteDir,
      tempDir,
      content: async (id) => store.get(id) ?? { kind: 'not_found' },
      importFile: async () => ({ failed: 'unavailable' }),
    })

    await files.openExternal(ARTIFACT_ID, 1)
    await files.openExternal(refA, 1)
    await files.reveal(refB, 1)

    expect(openExternalMock).toHaveBeenCalledTimes(2)
    expect(showItemInFolderMock).toHaveBeenCalledTimes(1)

    const localPath = fileURLToPath(openExternalMock.mock.calls[0]![0])
    const openedPath = fileURLToPath(openExternalMock.mock.calls[1]![0])
    const revealedPath = showItemInFolderMock.mock.calls[0]![0]

    assertWindowsSafeRelativePath(tempDir, localPath)
    assertWindowsSafeRelativePath(tempDir, openedPath)
    assertWindowsSafeRelativePath(tempDir, revealedPath)
    expect(path.basename(localPath)).toBe(`${ARTIFACT_ID}-v1.html`)
    expect(path.basename(openedPath)).toMatch(/^remote-[0-9a-f]{32}-v1\.html$/)
    expect(path.basename(revealedPath)).toMatch(/^remote-[0-9a-f]{32}-v1\.html$/)
    expect(new Set([localPath, openedPath, revealedPath]).size).toBe(3)
    expect(await readFile(localPath, 'utf8')).toBe('<h1>From Local</h1>')
    expect(await readFile(openedPath, 'utf8')).toBe('<h1>From Host A</h1>')
    expect(await readFile(revealedPath, 'utf8')).toBe('<h1>From Host B</h1>')

    const entries = await readdir(tempDir)
    expect(entries).toHaveLength(3)
    for (const entry of entries) {
      expect(entry).not.toContain(':')
    }
  })

  it('openExternal and reveal copy multi-file and canvas remote artifacts into isolated Windows-safe folders', async () => {
    const multiIndexA = path.join(remoteDir, 'multi-a', 'index')
    const multiScriptA = path.join(remoteDir, 'multi-a', 'app')
    const multiIndexB = path.join(remoteDir, 'multi-b', 'index')
    const multiScriptB = path.join(remoteDir, 'multi-b', 'app')
    const canvasDoc = path.join(remoteDir, 'canvas', 'doc')
    const canvasFrame = path.join(remoteDir, 'canvas', 'frame')
    await Promise.all([
      mkdir(path.dirname(multiIndexA), { recursive: true }),
      mkdir(path.dirname(multiIndexB), { recursive: true }),
      mkdir(path.dirname(canvasDoc), { recursive: true }),
    ])
    await writeFile(multiIndexA, '<script src="assets/app.js"></script>A', 'utf8')
    await writeFile(multiScriptA, 'console.log("A")', 'utf8')
    await writeFile(multiIndexB, '<script src="assets/app.js"></script>B', 'utf8')
    await writeFile(multiScriptB, 'console.log("B")', 'utf8')
    await writeFile(
      canvasDoc,
      JSON.stringify({
        format: 1,
        canvases: [{ id: 'c1', name: 'Main' }],
        pages: [{ id: 'p1', canvas: 'c1', name: 'Page 1', file: 'page.html' }],
        notes: [],
      }),
      'utf8',
    )
    await writeFile(canvasFrame, '<p>Canvas frame</p>', 'utf8')

    const refMultiA = artifactRef(HOST_A, ARTIFACT_ID)
    const refMultiB = artifactRef(HOST_B, ARTIFACT_ID)
    const canvasId = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'
    const refCanvas = artifactRef(HOST_A, canvasId)

    const store = new Map<string, ArtifactContentResult>([
      [
        refMultiA,
        {
          kind: 'found',
          version: 1,
          title: 'Multi A',
          key: 'c'.repeat(64),
          strict: false,
          files: [
            { path: 'index.html', file: multiIndexA, size: 38 },
            { path: 'assets/app.js', file: multiScriptA, size: 16 },
          ],
        },
      ],
      [
        refMultiB,
        {
          kind: 'found',
          version: 1,
          title: 'Multi B',
          key: 'd'.repeat(64),
          strict: false,
          files: [
            { path: 'index.html', file: multiIndexB, size: 38 },
            { path: 'assets/app.js', file: multiScriptB, size: 16 },
          ],
        },
      ],
      [
        refCanvas,
        {
          kind: 'found',
          version: 1,
          title: 'Remote Canvas',
          key: 'e'.repeat(64),
          strict: false,
          files: [
            { path: 'canvas.json', file: canvasDoc, size: 80 },
            { path: 'page.html', file: canvasFrame, size: 19 },
          ],
        },
      ],
    ])

    const files = new ArtifactFiles({
      contentDir,
      remoteDir,
      tempDir,
      content: async (id) => store.get(id) ?? { kind: 'not_found' },
      importFile: async () => ({ failed: 'unavailable' }),
    })

    await files.openExternal(refMultiA, 1)
    await files.reveal(refMultiB, 1)
    await files.openExternal(refCanvas, 1)

    const multiPageA = fileURLToPath(openExternalMock.mock.calls[0]![0])
    const multiPageB = showItemInFolderMock.mock.calls[0]![0]
    const canvasPage = fileURLToPath(openExternalMock.mock.calls[1]![0])

    assertWindowsSafeRelativePath(tempDir, multiPageA)
    assertWindowsSafeRelativePath(tempDir, multiPageB)
    assertWindowsSafeRelativePath(tempDir, canvasPage)

    expect(path.dirname(multiPageA)).not.toBe(path.dirname(multiPageB))
    expect(await readFile(multiPageA, 'utf8')).toBe('<script src="assets/app.js"></script>A')
    expect(await readFile(path.join(path.dirname(multiPageA), 'assets', 'app.js'), 'utf8')).toBe(
      'console.log("A")',
    )
    expect(await readFile(multiPageB, 'utf8')).toBe('<script src="assets/app.js"></script>B')
    expect(await readFile(path.join(path.dirname(multiPageB), 'assets', 'app.js'), 'utf8')).toBe(
      'console.log("B")',
    )
    expect(path.basename(canvasPage)).toBe('index.html')
    expect(await readFile(path.join(path.dirname(canvasPage), 'page.html'), 'utf8')).toBe(
      '<p>Canvas frame</p>',
    )
  })

  it('export and exportAs pass Windows-safe defaultPath for untitled remote artifacts without cross-host collisions', async () => {
    const htmlA = path.join(remoteDir, 'exp-a', 'index')
    const htmlB = path.join(remoteDir, 'exp-b', 'index')
    const assetA = path.join(remoteDir, 'exp-a', 'style')
    await Promise.all([
      mkdir(path.dirname(htmlA), { recursive: true }),
      mkdir(path.dirname(htmlB), { recursive: true }),
    ])
    await writeFile(htmlA, '<p>A</p>', 'utf8')
    await writeFile(htmlB, '<p>B</p>', 'utf8')
    await writeFile(assetA, 'body{}', 'utf8')
    await writeFile(path.join(contentDir, 'local-exp'), '<p>L</p>', 'utf8')

    const refA = artifactRef(HOST_A, ARTIFACT_ID)
    const refB = artifactRef(HOST_B, ARTIFACT_ID)
    const refMultiA = artifactRef(HOST_A, 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D5')
    const refDocA = artifactRef(HOST_A, 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D6')
    const refDocB = artifactRef(HOST_B, 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D6')

    const store = new Map<string, ArtifactContentResult>([
      [
        ARTIFACT_ID,
        {
          kind: 'found',
          version: 1,
          title: '',
          key: '0'.repeat(64),
          strict: false,
          files: [{ path: 'index.html', file: path.join(contentDir, 'local-exp'), size: 8 }],
        },
      ],
      [
        refA,
        {
          kind: 'found',
          version: 1,
          title: '',
          key: '1'.repeat(64),
          strict: false,
          files: [{ path: 'index.html', file: htmlA, size: 8 }],
        },
      ],
      [
        refB,
        {
          kind: 'found',
          version: 1,
          title: '...',
          key: '2'.repeat(64),
          strict: false,
          files: [{ path: 'index.html', file: htmlB, size: 8 }],
        },
      ],
      [
        refMultiA,
        {
          kind: 'found',
          version: 1,
          title: '   ',
          key: '3'.repeat(64),
          strict: false,
          files: [
            { path: 'index.html', file: htmlA, size: 8 },
            { path: 'style.css', file: assetA, size: 6 },
          ],
        },
      ],
      [
        refDocA,
        {
          kind: 'found',
          version: 1,
          title: '',
          key: '4'.repeat(64),
          strict: false,
          type: { name: 'document', format: 1 },
          files: [{ path: 'doc.md', file: htmlA, size: 8 }],
        },
      ],
      [
        refDocB,
        {
          kind: 'found',
          version: 1,
          title: 'CON',
          key: '5'.repeat(64),
          strict: false,
          type: { name: 'document', format: 1 },
          files: [
            { path: 'doc.md', file: htmlB, size: 8 },
            { path: 'images/pic.png', file: assetA, size: 6 },
          ],
        },
      ],
    ])

    showSaveDialogMock.mockResolvedValue({ canceled: true })

    const files = new ArtifactFiles({
      contentDir,
      remoteDir,
      tempDir,
      content: async (id) => store.get(id) ?? { kind: 'not_found' },
      importFile: async () => ({ failed: 'unavailable' }),
    })

    expect(await files.export(null, ARTIFACT_ID, 1)).toBe(false)
    expect(await files.export(null, refA, 1)).toBe(false)
    expect(await files.export(null, refB, 1)).toBe(false)
    expect(await files.export(null, refMultiA, 1)).toBe(false)
    expect(await files.exportAs(null, refDocA, 1, 'md', async () => [])).toBe(false)
    expect(await files.exportAs(null, refDocB, 1, 'md', async () => [])).toBe(false)

    const defaultPaths = showSaveDialogMock.mock.calls.map(
      (call) => (call[0] as { defaultPath: string }).defaultPath,
    )
    expect(defaultPaths).toHaveLength(6)
    for (const defaultPath of defaultPaths) {
      assertWindowsSafeRelativePath(mockDownloadsDir, defaultPath)
    }

    expect(path.basename(defaultPaths[0]!)).toBe(`${ARTIFACT_ID}.html`)
    expect(path.basename(defaultPaths[1]!)).toBe(`${HOST_A}-${ARTIFACT_ID}.html`)
    expect(path.basename(defaultPaths[2]!)).toBe(`${HOST_B}-${ARTIFACT_ID}.html`)
    expect(path.basename(defaultPaths[3]!)).toBe(`${HOST_A}-art_01J9Z3K4V5W6X7Y8Z9A0B1C2D5`)
    expect(path.basename(defaultPaths[4]!)).toBe(`${HOST_A}-art_01J9Z3K4V5W6X7Y8Z9A0B1C2D6.md`)
    expect(path.basename(defaultPaths[5]!)).toBe(`${HOST_B}-art_01J9Z3K4V5W6X7Y8Z9A0B1C2D6`)
  })

  it('exportAs allows PDF export for single-page HTML artifacts and classifies failed/missing/unsupported errors', async () => {
    const htmlFile = path.join(contentDir, 'page.html')
    const canvasFile = path.join(contentDir, 'canvas.json')
    await Promise.all([
      writeFile(htmlFile, '<h1>HTML PDF</h1>', 'utf8'),
      writeFile(canvasFile, '{"format":1,"canvases":[],"pages":[],"notes":[]}', 'utf8'),
    ])

    const htmlId = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2E1'
    const canvasId = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2E2'
    const failedId = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2E3'
    const missingId = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2E4'

    const store = new Map<string, ArtifactContentResult>([
      [
        htmlId,
        {
          kind: 'found',
          version: 1,
          title: 'Printable HTML',
          key: '6'.repeat(64),
          strict: false,
          type: null,
          files: [{ path: 'index.html', file: htmlFile, size: 17 }],
        },
      ],
      [
        canvasId,
        {
          kind: 'found',
          version: 1,
          title: 'Canvas',
          key: '7'.repeat(64),
          strict: false,
          type: null,
          files: [{ path: 'canvas.json', file: canvasFile, size: 46 }],
        },
      ],
      [failedId, { kind: 'failed' }],
      [missingId, { kind: 'not_found' }],
    ])

    const outPath = path.join(mockDownloadsDir, 'Printable HTML.pdf')
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: outPath })

    const files = new ArtifactFiles({
      contentDir,
      remoteDir,
      tempDir,
      content: async (id) => store.get(id) ?? { kind: 'not_found' },
      importFile: async () => ({ failed: 'unavailable' }),
    })

    const written = await files.exportAs(null, htmlId, 1, 'pdf', async (_wanted, type, format) => {
      expect(type).toBeNull()
      expect(format).toBe('pdf')
      return [{ path: 'artifact.pdf', bytes: Buffer.from('%PDF-1.4\n') }]
    })
    expect(written).toBe(outPath)
    expect(await readFile(outPath, 'utf8')).toBe('%PDF-1.4\n')

    await expect(files.exportAs(null, htmlId, 1, 'docx', async () => [])).rejects.toMatchObject({
      code: 'unsupported',
    })
    await expect(files.exportAs(null, canvasId, 1, 'pdf', async () => [])).rejects.toMatchObject({
      code: 'unsupported',
    })
    await expect(files.exportAs(null, failedId, 1, 'pdf', async () => [])).rejects.toMatchObject({
      code: 'unavailable',
    })
    await expect(files.exportAs(null, missingId, 1, 'pdf', async () => [])).rejects.toMatchObject({
      code: 'not_found',
    })
  })
})

describe('ArtifactFiles private staging security (#12774)', () => {
  const isPosix = process.platform !== 'win32'
  let root: string
  let contentDir: string
  let tempDir: string
  let extraDirs: string[]

  beforeEach(async () => {
    openExternalMock.mockReset()
    showItemInFolderMock.mockReset()
    showSaveDialogMock.mockReset()
    extraDirs = []
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-artifact-sec-')))
    contentDir = path.join(root, 'content')
    tempDir = path.join(root, 'staged')
    await mkdir(contentDir, { recursive: true })
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await Promise.all(extraDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function makeSingleFileSetup(opts?: { tempDir?: string; expectedUid?: number }) {
    const src = path.join(contentDir, 'index')
    await writeFile(src, '<h1>Private Artifact</h1>', 'utf8')
    const files = new ArtifactFiles({
      contentDir,
      ...(opts?.tempDir !== undefined ? { tempDir: opts.tempDir } : {}),
      ...(opts?.expectedUid !== undefined ? { expectedUid: opts.expectedUid } : {}),
      content: async () => ({
        kind: 'found',
        version: 1,
        title: 'Private Page',
        key: 'a'.repeat(64),
        strict: false,
        files: [{ path: 'index.html', file: src, size: 25 }],
      }),
      importFile: async () => ({ failed: 'unavailable' }),
    })
    return { src, files }
  }

  async function makeMultiFileSetup(opts?: { tempDir?: string; expectedUid?: number }) {
    const indexSrc = path.join(contentDir, 'multi-index')
    const assetSrc = path.join(contentDir, 'multi-app')
    await writeFile(indexSrc, '<script src="assets/app.js"></script>', 'utf8')
    await writeFile(assetSrc, 'console.log(1)', 'utf8')
    const files = new ArtifactFiles({
      contentDir,
      ...(opts?.tempDir !== undefined ? { tempDir: opts.tempDir } : {}),
      ...(opts?.expectedUid !== undefined ? { expectedUid: opts.expectedUid } : {}),
      content: async () => ({
        kind: 'found',
        version: 1,
        title: 'Multi Page',
        key: 'b'.repeat(64),
        strict: false,
        files: [
          { path: 'index.html', file: indexSrc, size: 37 },
          { path: 'assets/app.js', file: assetSrc, size: 14 },
        ],
      }),
      importFile: async () => ({ failed: 'unavailable' }),
    })
    return { files }
  }

  it('defaults to an unguessable 0700 mkdtemp folder instead of predictable /tmp/kettu-artifacts', async () => {
    const { files } = await makeSingleFileSetup()

    await files.openExternal(ARTIFACT_ID, 1)
    expect(openExternalMock).toHaveBeenCalledTimes(1)
    const openedPath = fileURLToPath(openExternalMock.mock.calls[0]![0])
    const stagedDir = path.dirname(openedPath)
    extraDirs.push(stagedDir)

    const predictableDir = path.join(os.tmpdir(), 'kettu-artifacts')
    expect(stagedDir).not.toBe(predictableDir)
    expect(path.basename(stagedDir)).toMatch(/^kettu-artifacts-.+/)
    expect(await readFile(openedPath, 'utf8')).toBe('<h1>Private Artifact</h1>')

    if (isPosix) {
      expect((await lstat(stagedDir)).mode & 0o777).toBe(0o700)
      expect((await lstat(openedPath)).mode & 0o777).toBe(0o600)
    }

    // Reuses the same private staging directory across calls while it exists.
    await files.reveal(ARTIFACT_ID, 1)
    expect(path.dirname(showItemInFolderMock.mock.calls[0]![0])).toBe(stagedDir)

    // Re-allocates a fresh random directory if the previous temp folder was removed.
    await rm(stagedDir, { recursive: true, force: true })
    await files.openExternal(ARTIFACT_ID, 1)
    const nextPath = fileURLToPath(openExternalMock.mock.calls[1]![0])
    const nextDir = path.dirname(nextPath)
    extraDirs.push(nextDir)
    expect(nextDir).not.toBe(stagedDir)
    expect(nextDir).not.toBe(predictableDir)
    expect(path.basename(nextDir)).toMatch(/^kettu-artifacts-.+/)
  })

  it('rejects symlink, non-directory, foreign-owned, or group/world-writable staging directories and tightens 0755', async () => {
    const victimDir = path.join(root, 'victim-dir')
    await mkdir(victimDir, { mode: 0o700 })

    // Existing symlink pointing to a real directory.
    const linkDir = path.join(root, 'symlink-stage')
    await symlink(victimDir, linkDir)
    const linked = await makeSingleFileSetup({ tempDir: linkDir })
    await expect(linked.files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(
      UnsafeArtifactStagingError,
    )
    await expect(linked.files.reveal(ARTIFACT_ID, 1)).rejects.toThrow(UnsafeArtifactStagingError)
    expect(await readdir(victimDir)).toEqual([])
    expect(openExternalMock).not.toHaveBeenCalled()
    expect(showItemInFolderMock).not.toHaveBeenCalled()

    // Dangling symlink at tempDir.
    const danglingDir = path.join(root, 'dangling-stage')
    await symlink(path.join(root, 'does-not-exist'), danglingDir)
    const dangling = await makeSingleFileSetup({ tempDir: danglingDir })
    await expect(dangling.files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(
      UnsafeArtifactStagingError,
    )

    // Regular file at tempDir.
    const fileAsDir = path.join(root, 'file-as-stage')
    await writeFile(fileAsDir, 'not-a-dir', 'utf8')
    const nonDir = await makeSingleFileSetup({ tempDir: fileAsDir })
    await expect(nonDir.files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(
      UnsafeArtifactStagingError,
    )

    if (!isPosix) return

    // Group-writable and world-writable staging directories are refused.
    for (const [label, mode] of [
      ['group-writable', 0o775],
      ['world-writable', 0o777],
    ] as const) {
      const dir = path.join(root, label)
      await mkdir(dir, { mode })
      await chmod(dir, mode)
      const setup = await makeSingleFileSetup({ tempDir: dir })
      await expect(setup.files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(
        UnsafeArtifactStagingError,
      )
    }

    // Foreign-owned staging directory is refused.
    const foreignDir = path.join(root, 'foreign-owned')
    await mkdir(foreignDir, { mode: 0o700 })
    const wrongUid = (process.getuid?.() ?? 0) + 1
    const foreign = await makeSingleFileSetup({ tempDir: foreignDir, expectedUid: wrongUid })
    await expect(foreign.files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(
      UnsafeArtifactStagingError,
    )

    // Owner-only-writable 0755 directory is tightened to 0700 and allowed.
    const legacyDir = path.join(root, 'legacy-0755')
    await mkdir(legacyDir, { mode: 0o755 })
    await chmod(legacyDir, 0o755)
    const legacy = await makeSingleFileSetup({ tempDir: legacyDir })
    await legacy.files.openExternal(ARTIFACT_ID, 1)
    expect((await lstat(legacyDir)).mode & 0o777).toBe(0o700)
  })

  it('refuses symlink targets when staging single-file artifacts without modifying victim files', async () => {
    await mkdir(tempDir, { mode: 0o700 })
    const victimFile = path.join(root, 'victim.txt')
    await writeFile(victimFile, 'precious-victim', 'utf8')

    const stagedFile = path.join(tempDir, `${ARTIFACT_ID}-v1.html`)
    await symlink(victimFile, stagedFile)

    const { files } = await makeSingleFileSetup({ tempDir })
    await expect(files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(UnsafeArtifactStagingError)
    await expect(files.reveal(ARTIFACT_ID, 1)).rejects.toThrow(UnsafeArtifactStagingError)
    expect(await readFile(victimFile, 'utf8')).toBe('precious-victim')
    expect((await lstat(stagedFile)).isSymbolicLink()).toBe(true)
    expect(openExternalMock).not.toHaveBeenCalled()
    expect(showItemInFolderMock).not.toHaveBeenCalled()

    // Dangling symlink target must also be refused without creating the destination file.
    await rm(stagedFile)
    const missingVictim = path.join(root, 'must-not-be-created.txt')
    await symlink(missingVictim, stagedFile)
    await expect(files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(UnsafeArtifactStagingError)
    await expect(lstat(missingVictim)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses symlink folders and nested symlinks when staging multi-file artifacts and enforces private permissions', async () => {
    await mkdir(tempDir, { mode: 0o700 })
    const victimDir = path.join(root, 'victim-multi')
    const victimFile = path.join(root, 'victim-entry.html')
    await mkdir(victimDir, { mode: 0o700 })
    await writeFile(path.join(victimDir, 'keep.txt'), 'keep', 'utf8')
    await writeFile(victimFile, 'keep-entry', 'utf8')

    const { files } = await makeMultiFileSetup({ tempDir })
    const folder = path.join(tempDir, `${ARTIFACT_ID}-v1`)

    // Pre-planted symlink at the version folder itself.
    await symlink(victimDir, folder)
    await expect(files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(UnsafeArtifactStagingError)
    expect(await readdir(victimDir)).toEqual(['keep.txt'])
    expect((await lstat(folder)).isSymbolicLink()).toBe(true)
    await rm(folder)

    // Pre-planted symlink file inside an existing version folder.
    await mkdir(folder, { mode: 0o700 })
    await symlink(victimFile, path.join(folder, 'index.html'))
    await expect(files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(UnsafeArtifactStagingError)
    expect(await readFile(victimFile, 'utf8')).toBe('keep-entry')
    await rm(folder, { recursive: true, force: true })

    // Pre-planted symlink subdirectory inside an existing version folder.
    await mkdir(folder, { mode: 0o700 })
    await symlink(victimDir, path.join(folder, 'assets'))
    await expect(files.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(UnsafeArtifactStagingError)
    expect(await readdir(victimDir)).toEqual(['keep.txt'])
    await rm(folder, { recursive: true, force: true })

    // Clean staging succeeds with private permissions on POSIX.
    await files.openExternal(ARTIFACT_ID, 1)
    expect(openExternalMock).toHaveBeenCalledTimes(1)
    const entryPath = fileURLToPath(openExternalMock.mock.calls[0]![0])
    expect(entryPath).toBe(path.join(folder, 'index.html'))
    expect(await readFile(entryPath, 'utf8')).toBe('<script src="assets/app.js"></script>')
    if (isPosix) {
      expect((await lstat(folder)).mode & 0o777).toBe(0o700)
      expect((await lstat(path.join(folder, 'assets'))).mode & 0o777).toBe(0o700)
      expect((await lstat(entryPath)).mode & 0o777).toBe(0o600)
      expect((await lstat(path.join(folder, 'assets', 'app.js'))).mode & 0o777).toBe(0o600)
    }
  })
})
