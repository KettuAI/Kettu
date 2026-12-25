import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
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

  it.skipIf(process.platform === 'win32')(
    'rejects existing symlinked subdirectories (direct, nested, dangling) before writing any file',
    async () => {
      await mkdir(path.join(dir, 'stored'), { recursive: true })
      const outside = path.join(dir, 'outside-target')
      await mkdir(outside, { recursive: true })
      await writeFile(path.join(outside, 'report.html'), 'original-outside', 'utf8')

      const files: ArtifactContentFile[] = [
        await storedFile('index.html', '<h1>new</h1>'),
        await storedFile('assets/report.html', '<h1>overwritten</h1>'),
      ]

      // 1. Direct symlinked subdirectory inside destination folder.
      const dest1 = path.join(dir, 'export-symlink-sub')
      await mkdir(dest1, { recursive: true })
      await writeFile(path.join(dest1, 'index.html'), 'original-index', 'utf8')
      await symlink(outside, path.join(dest1, 'assets'))

      const err1 = await writeArtifactFolder(dest1, files, null).catch((e: Error) => e)
      expect(err1).toBeInstanceOf(Error)
      expect((err1 as Error).message).toContain('assets')
      expect((err1 as Error).message).not.toContain(dest1)
      expect(await readFile(path.join(dest1, 'index.html'), 'utf8')).toBe('original-index')
      expect(await readFile(path.join(outside, 'report.html'), 'utf8')).toBe('original-outside')
      expect(await readdir(outside)).toEqual(['report.html'])

      // 2. Nested symlinked subdirectory (a/b -> outside) for entry a/b/c/file.txt.
      const dest2 = path.join(dir, 'export-nested-symlink')
      await mkdir(path.join(dest2, 'a'), { recursive: true })
      await symlink(outside, path.join(dest2, 'a', 'b'))
      const nestedFiles: ArtifactContentFile[] = [
        await storedFile('index.html', '<h1>new</h1>'),
        await storedFile('a/b/c/file.txt', 'nested-data'),
      ]
      const err2 = await writeArtifactFolder(dest2, nestedFiles, null).catch((e: Error) => e)
      expect(err2).toBeInstanceOf(Error)
      expect((err2 as Error).message).toContain('a/b')
      expect((err2 as Error).message).not.toContain(dest2)
      await expect(access(path.join(dest2, 'index.html'))).rejects.toThrow()
      await expect(access(path.join(outside, 'c'))).rejects.toThrow()

      // 3. Dangling symlink subdirectory.
      const dest3 = path.join(dir, 'export-dangling-symlink')
      await mkdir(dest3, { recursive: true })
      await symlink(path.join(dir, 'does-not-exist'), path.join(dest3, 'assets'))
      const err3 = await writeArtifactFolder(dest3, files, null).catch((e: Error) => e)
      expect(err3).toBeInstanceOf(Error)
      expect((err3 as Error).message).toContain('assets')
      expect((err3 as Error).message).not.toContain(dest3)
      await expect(access(path.join(dest3, 'index.html'))).rejects.toThrow()
    },
  )

  it.skipIf(process.platform === 'win32')(
    'allows a symlinked export root while still rejecting symlinked subdirectories inside it',
    async () => {
      await mkdir(path.join(dir, 'stored'), { recursive: true })
      const realRoot = path.join(dir, 'real-export-root')
      const linkRoot = path.join(dir, 'link-export-root')
      await mkdir(realRoot, { recursive: true })
      await symlink(realRoot, linkRoot)

      const files: ArtifactContentFile[] = [
        await storedFile('index.html', '<h1>ok</h1>'),
        await storedFile('assets/app.js', 'console.log(1)'),
      ]
      await writeArtifactFolder(linkRoot, files, null)
      expect(await readFile(path.join(realRoot, 'index.html'), 'utf8')).toBe('<h1>ok</h1>')
      expect(await readFile(path.join(realRoot, 'assets', 'app.js'), 'utf8')).toBe('console.log(1)')

      // Now add a symlinked subdirectory inside the symlinked export root: must be rejected.
      const outside = path.join(dir, 'outside-from-link-root')
      await mkdir(outside, { recursive: true })
      await symlink(outside, path.join(realRoot, 'nested'))
      const badFiles: ArtifactContentFile[] = [
        await storedFile('index.html', '<h1>changed</h1>'),
        await storedFile('nested/out.txt', 'nope'),
      ]
      const err = await writeArtifactFolder(linkRoot, badFiles, null).catch((e: Error) => e)
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toContain('nested')
      expect((err as Error).message).not.toContain(linkRoot)
      expect(await readFile(path.join(realRoot, 'index.html'), 'utf8')).toBe('<h1>ok</h1>')
      expect(await readdir(outside)).toEqual([])
    },
  )

  it('rejects a Windows junction subdirectory before writing any file', async () => {
    await mkdir(path.join(dir, 'stored'), { recursive: true })
    const dest = path.join(dir, 'win-junction-dest')
    const files: ArtifactContentFile[] = [
      await storedFile('index.html', '<h1>ok</h1>'),
      await storedFile('assets/report.html', '<p>hi</p>'),
    ]
    const junctionPath = path.join(dest, 'assets')
    const err = await writeArtifactFolder(dest, files, null, {
      platform: 'win32',
      lstat: async (targetPath) => {
        if (targetPath === junctionPath) {
          return {
            isDirectory: () => false,
            isFile: () => false,
            isSymbolicLink: () => true,
            mode: 0o120777,
          }
        }
        return lstat(targetPath)
      },
    }).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('assets')
    expect((err as Error).message).not.toContain(dest)
    await expect(access(dest)).rejects.toThrow()
  })

  it('rejects a subdirectory replaced by a symlink mid-export and rolls back staged files', async () => {
    await mkdir(path.join(dir, 'stored'), { recursive: true })
    const dest = path.join(dir, 'race-dest')
    await mkdir(dest, { recursive: true })
    await writeFile(path.join(dest, 'index.html'), 'original-index', 'utf8')
    const files: ArtifactContentFile[] = [
      await storedFile('index.html', 'updated-index'),
      await storedFile('sub/file.txt', 'hello'),
    ]
    const subPath = path.join(dest, 'sub')
    let swapped = false

    const err = await writeArtifactFolder(dest, files, null, {
      mkdir: async (dirPath) => {
        if (dirPath === subPath) {
          swapped = true
          const e = new Error('EEXIST') as NodeJS.ErrnoException
          e.code = 'EEXIST'
          throw e
        }
        await mkdir(dirPath)
      },
      stat: async (targetPath) => {
        if (swapped && targetPath === subPath) {
          return {
            isDirectory: () => true,
            isFile: () => false,
            mode: 0o40755,
          }
        }
        return lstat(targetPath)
      },
      lstat: async (targetPath) => {
        if (swapped && targetPath === subPath) {
          return {
            isDirectory: () => false,
            isFile: () => false,
            isSymbolicLink: () => true,
            mode: 0o120777,
          }
        }
        return lstat(targetPath)
      },
    }).catch((e: Error) => e)

    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('sub')
    expect((err as Error).message).not.toContain(dest)
    expect(await readFile(path.join(dest, 'index.html'), 'utf8')).toBe('original-index')
    expect(await readdir(dest)).toEqual(['index.html'])
  })

  it.skipIf(process.platform === 'win32')(
    'replaces a symlinked target file in place without modifying its target',
    async () => {
      await mkdir(path.join(dir, 'stored'), { recursive: true })
      const outsideFile = path.join(dir, 'outside-secret.txt')
      await writeFile(outsideFile, 'keep-outside', 'utf8')

      const dest = path.join(dir, 'dest-symlink-file')
      await mkdir(dest, { recursive: true })
      const targetLink = path.join(dest, 'index.html')
      await symlink(outsideFile, targetLink)

      const files: ArtifactContentFile[] = [await storedFile('index.html', '<h1>replaced</h1>')]
      await writeArtifactFolder(dest, files, null)

      expect((await lstat(targetLink)).isSymbolicLink()).toBe(false)
      expect(await readFile(targetLink, 'utf8')).toBe('<h1>replaced</h1>')
      expect(await readFile(outsideFile, 'utf8')).toBe('keep-outside')
    },
  )
})
