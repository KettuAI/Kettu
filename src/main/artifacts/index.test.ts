import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactTypeName } from '@shared/artifact-types'
import type { ArtifactContentResult } from '@shared/host-control'
import { PortRequestError } from '@shared/port-rpc'
import { setLocale, t } from '../i18n'

const ARTIFACT_ID = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const PDF_BYTES = Buffer.from('%PDF-1.4\n%kettu-test\n', 'utf8')

const printViewerMock =
  vi.fn<
    (session: unknown, page: string, options?: { waitForViewer?: boolean }) => Promise<Buffer>
  >()
const openExternalMock = vi.fn<(url: string) => Promise<void>>(async () => {})
const showItemInFolderMock = vi.fn<(fullPath: string) => void>()

function createFakeSession() {
  return {
    protocol: { handle: vi.fn() },
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    on: vi.fn(),
    setProxy: vi.fn(async () => {}),
  }
}

const thumbnailSession = createFakeSession()

let appVersion = '0.1.0'
let windowsOpened = 0
/** What the viewer's page in an offscreen window tells the capture. */
let viewerState = 'drawn'

/** An offscreen window's page with one frame, the viewer's, whose picture is new each time. */
function createFakePage() {
  const picture = `picture ${++windowsOpened}`
  const mainFrame = { executeJavaScript: async () => undefined, framesInSubtree: [] as unknown[] }
  mainFrame.framesInSubtree = [mainFrame, { executeJavaScript: async () => viewerState }]
  return {
    mainFrame,
    loadURL: async () => {},
    isDestroyed: () => false,
    on: vi.fn(),
    setAudioMuted: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    capturePage: async () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 1280, height: 800 }),
      toJPEG: () => Buffer.from(picture),
    }),
  }
}

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

vi.mock('electron', () => ({
  BrowserWindow: class {
    readonly webContents = createFakePage()
    isDestroyed = () => false
    destroy = () => {}
  },
  app: {
    getPath: () => os.tmpdir(),
    getVersion: () => appVersion,
    isPackaged: false,
    commandLine: { appendSwitch: vi.fn() },
  },
  dialog: {
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
  },
  session: {
    fromPartition: vi.fn(() => thumbnailSession),
  },
  shell: {
    openExternal: (url: string) => openExternalMock(url),
    showItemInFolder: (fullPath: string) => showItemInFolderMock(fullPath),
  },
}))

vi.mock('./print', () => ({
  printViewer: (
    session: unknown,
    page: string,
    options?: { waitForViewer?: boolean },
  ): Promise<Buffer> => printViewerMock(session, page, options),
  viewerResults: vi.fn(async () => null),
}))

const { Artifacts } = await import('./index')

describe('thumbnail request parameters', () => {
  it.each(['second', '2.1', 'page_2', '\u6d41\u7a0b'])(
    'keeps diagram page %s out of canvas routing',
    async (page) => {
      const { thumbnailDocument } = await import('./thumbnails')
      const { parseRequest } = await import('./protocol')
      const origin = 'kettu-artifact://0123456789abcdef0123456789'
      const html = thumbnailDocument(origin, 2, null, 'thumbnail', { page })
      const url = html.match(/src="([^"]+)"/)![1]!.replaceAll('&amp;', '&')
      expect(new URL(url).searchParams.get('diagramPage')).toBe(page)
      expect(parseRequest(url, () => ARTIFACT_ID)).toEqual({
        id: ARTIFACT_ID,
        version: 2,
        path: 'index.html',
        page: null,
      })
    },
  )

  it('keeps canvas page routing and validation', async () => {
    const { pageDocument } = await import('./thumbnails')
    const { parseRequest } = await import('./protocol')
    const origin = 'kettu-artifact://0123456789abcdef0123456789'
    const page = { group: 1, index: 2 }
    const html = pageDocument(origin, 2, page, { width: 1280, height: 800 })
    const url = html.match(/src="([^"]+)"/)![1]!
    expect(parseRequest(url, () => ARTIFACT_ID)).toMatchObject({ version: 2, page })
    expect(parseRequest(`${origin}/?page=second`, () => ARTIFACT_ID)).toBeNull()
  })
})

describe('Artifacts.printPdf (#8348)', () => {
  let root: string
  let contentDir: string
  let thumbnailDir: string
  let viewersDir: string
  let outsideFile: string

  beforeEach(async () => {
    setLocale('en')
    printViewerMock.mockReset()
    printViewerMock.mockResolvedValue(PDF_BYTES)
    openExternalMock.mockReset()
    showItemInFolderMock.mockReset()
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-artifacts-printpdf-')))
    contentDir = path.join(root, 'content')
    thumbnailDir = path.join(root, 'thumbnails')
    viewersDir = path.join(root, 'viewers')
    outsideFile = path.join(root, 'outside.html')
    await Promise.all([
      mkdir(contentDir, { recursive: true }),
      mkdir(thumbnailDir, { recursive: true }),
      mkdir(viewersDir, { recursive: true }),
      writeFile(outsideFile, '<h1>Outside</h1>', 'utf8'),
    ])
  })

  afterEach(async () => {
    setLocale('en')
    await rm(root, { recursive: true, force: true })
  })

  async function createArtifacts(
    content: (id: string, version: number | null) => Promise<ArtifactContentResult>,
    installSession = true,
  ) {
    const artifacts = new Artifacts({
      content,
      contentDir,
      thumbnailDir,
      viewersDir,
      importFile: async () => ({ failed: 'unavailable' }),
      runtime: () => () => {},
      exportVersion: async () => ({ kind: 'not_found' }),
    })
    if (installSession) {
      await artifacts.install(createFakeSession() as never)
    }
    return artifacts
  }

  it('prints single-page HTML artifacts (type null and undefined) without waiting for a typed viewer', async () => {
    const indexFile = path.join(contentDir, 'single-index.html')
    const styleFile = path.join(contentDir, 'styles.css')
    await Promise.all([
      writeFile(indexFile, '<!doctype html><h1>Hello PDF</h1>', 'utf8'),
      writeFile(styleFile, 'body { color: #111; }', 'utf8'),
    ])

    const results: ArtifactContentResult[] = [
      {
        kind: 'found',
        version: 1,
        title: 'Single Page',
        key: 'a'.repeat(64),
        strict: false,
        type: null,
        files: [{ path: 'index.html', file: indexFile, size: 33 }],
      },
      {
        kind: 'found',
        version: 2,
        title: 'Multi-Asset Page',
        key: 'b'.repeat(64),
        strict: false,
        files: [
          { path: 'index.html', file: indexFile, size: 33 },
          { path: 'styles.css', file: styleFile, size: 21 },
        ],
      },
    ]

    let current = results[0]!
    const artifacts = await createArtifacts(async () => current)

    const pdf1 = await artifacts.printPdf(ARTIFACT_ID, 1)
    expect(pdf1.equals(PDF_BYTES)).toBe(true)
    expect(printViewerMock).toHaveBeenNthCalledWith(
      1,
      thumbnailSession,
      expect.stringMatching(/^kettu-artifact:\/\/.+\/_kettu\/v\/1\/index\.html$/),
      { waitForViewer: false },
    )

    current = results[1]!
    const pdf2 = await artifacts.printPdf(ARTIFACT_ID, 2)
    expect(pdf2.equals(PDF_BYTES)).toBe(true)
    expect(printViewerMock).toHaveBeenNthCalledWith(
      2,
      thumbnailSession,
      expect.stringMatching(/^kettu-artifact:\/\/.+\/_kettu\/v\/2\/index\.html$/),
      { waitForViewer: false },
    )
  })

  it('checks the same lookup it prints, so a version that changes in between is not printed', async () => {
    const indexFile = path.join(contentDir, 'index.html')
    await writeFile(indexFile, '<h1>Page</h1>', 'utf8')
    const page: ArtifactContentResult = {
      kind: 'found',
      version: 1,
      title: 'Page',
      key: 'a'.repeat(64),
      strict: false,
      type: null,
      files: [{ path: 'index.html', file: indexFile, size: 13 }],
    }
    const escaped = { ...page, files: [{ path: 'index.html', file: outsideFile, size: 16 }] }
    const content = vi.fn(async (): Promise<ArtifactContentResult> => escaped)
    content.mockResolvedValueOnce(page)
    const artifacts = await createArtifacts(content)

    await artifacts.printPdf(ARTIFACT_ID, 1)
    expect(content).toHaveBeenCalledTimes(1)

    await expect(artifacts.printPdf(ARTIFACT_ID, 1)).rejects.toMatchObject({ code: 'not_found' })
    expect(printViewerMock).toHaveBeenCalledTimes(1)
  })

  it('prints typed PDF-supported artifacts (document, slides, sheet) in viewer mode', async () => {
    const contentFile = path.join(contentDir, 'typed-content')
    await writeFile(contentFile, '# Content', 'utf8')

    for (const [index, typeName] of (['document', 'slides', 'sheet'] as const).entries()) {
      const artifacts = await createArtifacts(async () => ({
        kind: 'found',
        version: index + 1,
        title: `Typed ${typeName}`,
        key: String(index).repeat(64),
        strict: false,
        type: { name: typeName, format: 1 },
        files: [{ path: 'content', file: contentFile, size: 9 }],
      }))

      const pdf = await artifacts.printPdf(ARTIFACT_ID, index + 1)
      expect(pdf.equals(PDF_BYTES)).toBe(true)
      expect(printViewerMock).toHaveBeenLastCalledWith(
        thumbnailSession,
        expect.stringContaining(`/_kettu/v/${index + 1}/index.html`),
        { waitForViewer: true },
      )
    }
  })

  it('classifies unsupported artifacts (canvas, missing index.html, unsupported type/format) as unsupported', async () => {
    const canvasFile = path.join(contentDir, 'canvas.json')
    const frameFile = path.join(contentDir, 'frame.html')
    const textFile = path.join(contentDir, 'notes.txt')
    await Promise.all([
      writeFile(canvasFile, '{"format":1,"canvases":[],"pages":[],"notes":[]}', 'utf8'),
      writeFile(frameFile, '<p>Frame</p>', 'utf8'),
      writeFile(textFile, 'plain text', 'utf8'),
    ])

    const cases: { name: string; result: ArtifactContentResult }[] = [
      {
        name: 'canvas without index.html',
        result: {
          kind: 'found',
          version: 1,
          title: 'Canvas',
          key: 'c'.repeat(64),
          strict: false,
          type: null,
          files: [
            { path: 'canvas.json', file: canvasFile, size: 46 },
            { path: 'home.html', file: frameFile, size: 12 },
          ],
        },
      },
      {
        name: 'canvas with a frame named index.html',
        result: {
          kind: 'found',
          version: 1,
          title: 'Canvas With Index Frame',
          key: 'd'.repeat(64),
          strict: false,
          type: null,
          files: [
            { path: 'canvas.json', file: canvasFile, size: 46 },
            { path: 'index.html', file: frameFile, size: 12 },
          ],
        },
      },
      {
        name: 'untyped artifact without index.html',
        result: {
          kind: 'found',
          version: 1,
          title: 'No Entry',
          key: 'e'.repeat(64),
          strict: false,
          type: null,
          files: [{ path: 'notes.txt', file: textFile, size: 10 }],
        },
      },
      {
        name: 'typed artifact with unsupported type name',
        result: {
          kind: 'found',
          version: 1,
          title: 'Unknown Type',
          key: 'f'.repeat(64),
          strict: false,
          type: { name: 'audio' as ArtifactTypeName, format: 1 },
          files: [{ path: 'notes.txt', file: textFile, size: 10 }],
        },
      },
      {
        name: 'typed artifact with unsupported viewer format version',
        result: {
          kind: 'found',
          version: 1,
          title: 'Future Document Format',
          key: '1'.repeat(64),
          strict: false,
          type: { name: 'document', format: 99 },
          files: [{ path: 'document.md', file: textFile, size: 10 }],
        },
      },
    ]

    for (const testCase of cases) {
      const artifacts = await createArtifacts(async () => testCase.result)
      let caught: unknown
      try {
        await artifacts.printPdf(ARTIFACT_ID, 1)
      } catch (error) {
        caught = error
      }
      expect(caught, testCase.name).toBeInstanceOf(PortRequestError)
      expect(caught, testCase.name).toMatchObject({
        code: 'unsupported',
        message: t('artifacts.pdfUnsupported'),
      })
      expect((caught as PortRequestError).log, testCase.name).toBeTruthy()
    }
    expect(printViewerMock).not.toHaveBeenCalled()
  })

  it('classifies content failure as unavailable instead of notFound', async () => {
    const artifacts = await createArtifacts(async () => ({ kind: 'failed' }))
    let caught: unknown
    try {
      await artifacts.printPdf(ARTIFACT_ID, 1)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PortRequestError)
    expect(caught).toMatchObject({
      code: 'unavailable',
      message: t('artifacts.hostSilent'),
    })
    expect((caught as PortRequestError).message).not.toBe(t('artifacts.notFound'))
    expect(printViewerMock).not.toHaveBeenCalled()
  })

  it('classifies missing artifact and escaped storage files as not_found', async () => {
    const missing = await createArtifacts(async () => ({ kind: 'not_found' }))
    await expect(missing.printPdf(ARTIFACT_ID, 1)).rejects.toMatchObject({
      code: 'not_found',
      message: t('artifacts.notFound'),
    })

    const escaped = await createArtifacts(async () => ({
      kind: 'found',
      version: 1,
      title: 'Escaped',
      key: '2'.repeat(64),
      strict: false,
      type: null,
      files: [{ path: 'index.html', file: outsideFile, size: 16 }],
    }))
    await expect(escaped.printPdf(ARTIFACT_ID, 1)).rejects.toMatchObject({
      code: 'not_found',
      message: t('artifacts.notFound'),
    })
    expect(printViewerMock).not.toHaveBeenCalled()
  })

  it('classifies uninitialized print session as unavailable and invalid arguments as invalid_params', async () => {
    const indexFile = path.join(contentDir, 'ready-index.html')
    await writeFile(indexFile, '<h1>Ready</h1>', 'utf8')
    const notInstalled = await createArtifacts(
      async () => ({
        kind: 'found',
        version: 1,
        title: 'Ready',
        key: '3'.repeat(64),
        strict: false,
        type: null,
        files: [{ path: 'index.html', file: indexFile, size: 14 }],
      }),
      false,
    )

    await expect(notInstalled.printPdf(ARTIFACT_ID, 1)).rejects.toMatchObject({
      code: 'unavailable',
      message: t('artifacts.printNotReady'),
    })

    await expect(notInstalled.printPdf('not-an-id', 1)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(notInstalled.printPdf(ARTIFACT_ID, 0)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(notInstalled.printPdf(ARTIFACT_ID, '1')).rejects.toMatchObject({
      code: 'invalid_params',
    })
  })

  it('stages openExternal and reveal under a private sibling folder instead of /tmp/kettu-artifacts (#12774)', async () => {
    const indexFile = path.join(contentDir, 'open-index.html')
    await writeFile(indexFile, '<h1>Staged Private</h1>', 'utf8')

    const artifacts = await createArtifacts(
      async () => ({
        kind: 'found',
        version: 1,
        title: 'Open Private',
        key: '9'.repeat(64),
        strict: false,
        type: null,
        files: [{ path: 'index.html', file: indexFile, size: 23 }],
      }),
      false,
    )

    await artifacts.openExternal(ARTIFACT_ID, 1)
    await artifacts.reveal(ARTIFACT_ID, 1)

    expect(openExternalMock).toHaveBeenCalledTimes(1)
    expect(showItemInFolderMock).toHaveBeenCalledTimes(1)
    const openedPath = fileURLToPath(openExternalMock.mock.calls[0]![0])
    const revealedPath = showItemInFolderMock.mock.calls[0]![0]
    const expectedStageDir = path.join(root, 'staged')

    expect(path.dirname(openedPath)).toBe(expectedStageDir)
    expect(revealedPath).toBe(openedPath)
    expect(path.dirname(openedPath)).not.toBe(path.join(os.tmpdir(), 'kettu-artifacts'))
    expect(await readFile(openedPath, 'utf8')).toBe('<h1>Staged Private</h1>')
    if (process.platform !== 'win32') {
      expect((await lstat(expectedStageDir)).mode & 0o777).toBe(0o700)
      expect((await lstat(openedPath)).mode & 0o777).toBe(0o600)
    }

    // Replacing the staging folder with a symlink must be refused.
    await rm(expectedStageDir, { recursive: true, force: true })
    const victimDir = path.join(root, 'victim')
    await mkdir(victimDir, { mode: 0o700 })
    await symlink(victimDir, expectedStageDir)
    await expect(artifacts.openExternal(ARTIFACT_ID, 1)).rejects.toThrow(/symlink/i)
  })
})

describe('the thumbnails kept on disk', () => {
  let root: string
  let contentDir: string
  let thumbnailDir: string

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    appVersion = '0.1.0'
    windowsOpened = 0
    viewerState = 'drawn'
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-artifacts-thumbnails-')))
    contentDir = path.join(root, 'content')
    thumbnailDir = path.join(root, 'thumbnails')
    await mkdir(contentDir)
    await writeFile(path.join(contentDir, 'document.md'), '# Plan', 'utf8')
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(root, { recursive: true, force: true })
  })

  /** The pictures of a document's card and of it in the dark theme, as the app shows them now. */
  async function shown(): Promise<string[]> {
    const artifacts = new Artifacts({
      content: async () => ({
        kind: 'found',
        version: 1,
        title: 'Plan',
        key: 'a'.repeat(64),
        strict: false,
        type: { name: 'document', format: 1 },
        files: [{ path: 'document.md', file: path.join(contentDir, 'document.md'), size: 6 }],
      }),
      contentDir,
      thumbnailDir,
      viewersDir: path.join(root, 'viewers'),
      importFile: async () => ({ failed: 'unavailable' }),
      runtime: () => () => {},
      exportVersion: async () => ({ kind: 'not_found' }),
    })
    await artifacts.install(createFakeSession() as never)
    const pictures: string[] = []
    for (const ask of [
      () => artifacts.thumbnail(ARTIFACT_ID, 1, null),
      () => artifacts.partThumbnail(ARTIFACT_ID, 1, { theme: 'dark' }),
    ]) {
      let done = false
      const asked = ask().finally(() => (done = true))
      // The waits of a capture pass at once.
      while (!done) await vi.advanceTimersByTimeAsync(100)
      const url = (await asked) ?? ''
      pictures.push(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64').toString('utf8'))
    }
    return pictures
  }

  it('shows the same images of a typed artifact after an update', async () => {
    expect(await shown()).toEqual(['picture 1', 'picture 2'])
    appVersion = '0.1.1'
    expect(await shown()).toEqual(['picture 1', 'picture 2'])
  })

  it.each(['drawing', 'none'])(
    'shows but does not keep an image of a viewer that says %s',
    async (state) => {
      viewerState = state
      expect(await shown()).toEqual(['picture 1', 'picture 2'])
      expect(await readdir(thumbnailDir).catch(() => [])).toEqual([])
      viewerState = 'drawn'
      expect(await shown()).toEqual(['picture 3', 'picture 4'])
    },
  )

  it('draws an image of a viewer again after a month', async () => {
    await shown()
    const old = new Date(Date.now() - 31 * 24 * 60 * 60_000)
    for (const name of await readdir(thumbnailDir)) {
      await utimes(path.join(thumbnailDir, name), old, old)
    }
    expect(await shown()).toEqual(['picture 3', 'picture 4'])
    expect(await shown()).toEqual(['picture 3', 'picture 4'])
  })
})
