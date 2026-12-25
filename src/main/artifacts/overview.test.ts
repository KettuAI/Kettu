import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ARTIFACT_ENTRY, VERSION_FILES } from '@shared/artifact-files'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import { isCanvasOverview } from '@shared/canvas-overview'
import type { ArtifactContentFile } from '@shared/host-control'
import { readImport } from '../../agent-host/artifacts/import'
import { canvasExportOf, writeArtifactFolder } from './overview'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-overview-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function storedFile(name: string, content: string): Promise<ArtifactContentFile> {
  const file = path.join(dir, 'stored', name.replaceAll('/', '__'))
  await writeFile(file, content, 'utf8')
  return { path: name, file, size: Buffer.byteLength(content, 'utf8') }
}

describe('canvas export and re-import round-trip with index.html frame (#6556)', () => {
  it('writes canvasOverview at index.html, remaps index.html frame to root sibling, and round-trips through readImport', async () => {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(path.join(dir, 'stored'), { recursive: true })

    const frame1Html =
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><h1>Frame 1</h1></body></html>'
    const frame2Html = '<!doctype html><html><body><h1>Frame 2</h1></body></html>'
    const styleName = 'style.css'
    const css = 'body { color: #222; }'
    const canvasDoc = JSON.stringify({
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [
        { id: 'p1', canvas: 'c1', name: '00 · Overview', file: 'index.html' },
        { id: 'p2', canvas: 'c1', name: '01 · Detail', file: 'page2.html' },
      ],
      notes: [],
    })

    const files = [
      await storedFile(CANVAS_FILE, canvasDoc),
      await storedFile(ARTIFACT_ENTRY, frame1Html),
      await storedFile('page2.html', frame2Html),
      await storedFile(styleName, css),
    ]

    const plan = await canvasExportOf(files, 'Multi-Frame Deck')
    expect(plan).not.toBeNull()
    expect(plan!.remappedIndexPath).toBe('canvas-index.html')

    const exportedDir = path.join(dir, 'exported')
    await writeArtifactFolder(exportedDir, files, plan)

    const exportedIndex = await readFile(path.join(exportedDir, ARTIFACT_ENTRY), 'utf8')
    expect(isCanvasOverview(exportedIndex)).toBe(true)
    expect(exportedIndex).toContain('Multi-Frame Deck')
    expect(exportedIndex).toContain('"file":"canvas-index.html"')
    expect(exportedIndex).toContain('"file":"page2.html"')

    // Original frame 1 lives at the root sibling path so `./style.css` still resolves.
    const remappedFrame = await readFile(path.join(exportedDir, 'canvas-index.html'), 'utf8')
    expect(remappedFrame).toBe(frame1Html)
    const exportedStylePath = path.join(exportedDir, styleName)
    expect(await readFile(exportedStylePath, 'utf8')).toBe(css)

    const exportedCanvas = parseCanvasDoc(
      await readFile(path.join(exportedDir, CANVAS_FILE), 'utf8'),
    )
    expect(exportedCanvas.pages.map((p) => p.file)).toEqual(['canvas-index.html', 'page2.html'])

    // Re-importing the exported folder drops the generated overview and keeps every canvas frame & asset.
    const reimported = await readImport(exportedDir)
    expect('failed' in reimported).toBe(false)
    if ('failed' in reimported) return
    expect(reimported.title).toBe('Multi-Frame Deck')
    expect(reimported.pages).toBe(2)
    expect(reimported.files.map((f) => f.path).sort()).toEqual([
      'canvas-index.html',
      'canvas.json',
      'page2.html',
      'style.css',
    ])
    const reimportedFrame = reimported.files.find((f) => f.path === 'canvas-index.html')
    expect(new TextDecoder().decode(reimportedFrame!.data)).toBe(frame1Html)
  })

  it('round-trips a max-file-count canvas exported with a generated overview index.html (#6556)', async () => {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(path.join(dir, 'stored'), { recursive: true })

    const files: ArtifactContentFile[] = [
      await storedFile(
        CANVAS_FILE,
        JSON.stringify({
          format: 1,
          canvases: [{ id: 'c1', name: 'Main' }],
          pages: [{ id: 'p1', canvas: 'c1', name: 'Frame', file: 'index.html' }],
          notes: [],
        }),
      ),
      await storedFile(ARTIFACT_ENTRY, '<h1>Frame</h1>'),
    ]
    for (let i = 0; i < VERSION_FILES - 2; i++) {
      files.push(await storedFile(`asset-${i}.txt`, `a${i}`))
    }
    expect(files).toHaveLength(VERSION_FILES)

    const plan = await canvasExportOf(files, 'Max Files Canvas')
    const exportedDir = path.join(dir, 'exported-max')
    await writeArtifactFolder(exportedDir, files, plan)

    const reimported = await readImport(exportedDir)
    expect('failed' in reimported).toBe(false)
    if ('failed' in reimported) return
    expect(reimported.files).toHaveLength(VERSION_FILES)
    expect(reimported.pages).toBe(1)
  })
})

describe('writeArtifactFolder precheck and rollback', () => {
  it('rejects Windows reserved names on win32 before creating any folder or writing any file, while allowing legacy reserved names on POSIX', async () => {
    await mkdir(path.join(dir, 'stored'), { recursive: true })
    const files: ArtifactContentFile[] = [
      await storedFile('index.html', '<h1>ok</h1>'),
      await storedFile('assets/CON.html', '<p>reserved</p>'),
    ]

    const winDir = path.join(dir, 'out-win')
    await expect(writeArtifactFolder(winDir, files, null, { platform: 'win32' })).rejects.toThrow(
      /assets\/CON\.html.*Windows reserved/,
    )
    await expect(access(winDir)).rejects.toThrow()

    if (process.platform !== 'win32') {
      const posixDir = path.join(dir, 'out-posix')
      await writeArtifactFolder(posixDir, files, null, { platform: 'linux' })
      expect(await readFile(path.join(posixDir, 'assets', 'CON.html'), 'utf8')).toBe(
        '<p>reserved</p>',
      )
    }
  })

  it('rejects overlong UTF-8 segments before writing any file or creating the folder', async () => {
    await mkdir(path.join(dir, 'stored'), { recursive: true })
    const longName = `${'漢'.repeat(100)}.txt`
    const files: ArtifactContentFile[] = [
      await storedFile('index.html', '<h1>ok</h1>'),
      {
        path: longName,
        file: path.join(dir, 'stored', 'hash-long'),
        size: 3,
      },
    ]
    await writeFile(files[1]!.file, 'abc', 'utf8')

    const targetDir = path.join(dir, 'out-long')
    await expect(writeArtifactFolder(targetDir, files, null)).rejects.toThrow(longName)
    await expect(access(targetDir)).rejects.toThrow()
  })

  it('removes a newly created destination folder cleanly on mid-copy failure', async () => {
    await mkdir(path.join(dir, 'stored'), { recursive: true })
    const freshDir = path.join(dir, 'brand-new-export')
    const files: ArtifactContentFile[] = [
      await storedFile('index.html', '<h1>ok</h1>'),
      await storedFile('assets/a.js', '1'),
      {
        path: 'assets/missing.js',
        file: path.join(dir, 'stored', 'missing'),
        size: 1,
      },
    ]

    await expect(writeArtifactFolder(freshDir, files, null)).rejects.toThrow()
    await expect(access(freshDir)).rejects.toThrow()
  })

  it('cleans up newly created files and folders on mid-copy failure without touching pre-existing user files', async () => {
    await mkdir(path.join(dir, 'stored'), { recursive: true })
    const existingDir = path.join(dir, 'existing-dest')
    await mkdir(path.join(existingDir, 'assets'), { recursive: true })
    await writeFile(path.join(existingDir, 'keep.txt'), 'user-file', 'utf8')
    await writeFile(path.join(existingDir, 'index.html'), 'original-index', 'utf8')
    await writeFile(path.join(existingDir, 'assets', 'existing.png'), 'user-img', 'utf8')

    const files: ArtifactContentFile[] = [
      await storedFile('index.html', 'new-index'),
      await storedFile('assets/new.js', 'console.log(1)'),
      await storedFile('fresh/deep/file.txt', 'deep'),
      {
        path: 'fresh/deep/missing.txt',
        file: path.join(dir, 'stored', 'does-not-exist'),
        size: 5,
      },
    ]

    await expect(writeArtifactFolder(existingDir, files, null)).rejects.toThrow()

    // Pre-existing files and folders stay completely untouched with original contents.
    expect(await readFile(path.join(existingDir, 'keep.txt'), 'utf8')).toBe('user-file')
    expect(await readFile(path.join(existingDir, 'index.html'), 'utf8')).toBe('original-index')
    expect(await readFile(path.join(existingDir, 'assets', 'existing.png'), 'utf8')).toBe(
      'user-img',
    )
    // Newly created files and directories are removed, with no leftover temp files.
    await expect(access(path.join(existingDir, 'assets', 'new.js'))).rejects.toThrow()
    await expect(access(path.join(existingDir, 'fresh'))).rejects.toThrow()
    expect((await readdir(existingDir)).sort()).toEqual(['assets', 'index.html', 'keep.txt'])
    expect(await readdir(path.join(existingDir, 'assets'))).toEqual(['existing.png'])
  })

  it('restores overwritten pre-existing files and deletes newly created items when commit rename fails partway', async () => {
    await mkdir(path.join(dir, 'stored'), { recursive: true })
    const existingDir = path.join(dir, 'existing-commit-fail')
    await mkdir(existingDir, { recursive: true })
    await writeFile(path.join(existingDir, 'index.html'), 'original-index', 'utf8')
    await writeFile(path.join(existingDir, 'keep.txt'), 'untouched', 'utf8')

    const files: ArtifactContentFile[] = [
      await storedFile('index.html', 'updated-index'),
      await storedFile('sub/added.js', 'added'),
      await storedFile('sub/fails.js', 'fails'),
    ]

    await expect(
      writeArtifactFolder(existingDir, files, null, {
        platform: 'linux',
        rename: async (from, to) => {
          if (to.endsWith(path.join('sub', 'fails.js'))) {
            const err = new Error('Simulated rename failure') as NodeJS.ErrnoException
            err.code = 'EACCES'
            throw err
          }
          await rename(from, to)
        },
      }),
    ).rejects.toThrow('Simulated rename failure')

    expect(await readFile(path.join(existingDir, 'index.html'), 'utf8')).toBe('original-index')
    expect(await readFile(path.join(existingDir, 'keep.txt'), 'utf8')).toBe('untouched')
    await expect(access(path.join(existingDir, 'sub'))).rejects.toThrow()
    expect((await readdir(existingDir)).sort()).toEqual(['index.html', 'keep.txt'])
  })
})
