import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readCodexGeneratedImage } from './generated-image'

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
])
const WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1')

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-codex-gen-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('readCodexGeneratedImage', () => {
  it('reads a valid raster image strictly inside CODEX_HOME/generated_images/<threadId>/', async () => {
    const root = await tempDir()
    const codexHome = path.join(root, '.codex')
    const threadDir = path.join(codexHome, 'generated_images', 'thread-1')
    await mkdir(threadDir, { recursive: true })
    const pngFile = path.join(threadDir, 'exec-1.png')
    const nestedDir = path.join(threadDir, 'nested')
    await mkdir(nestedDir, { recursive: true })
    const webpFile = path.join(nestedDir, 'exec-2.webp')
    await writeFile(pngFile, PNG_BYTES)
    await writeFile(webpFile, WEBP_BYTES)

    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: 'thread-1',
        savedPath: pngFile,
        platform: process.platform,
      }),
    ).toBe(PNG_BYTES.toString('base64'))

    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: 'thread-1',
        savedPath: webpFile,
        platform: process.platform,
      }),
    ).toBe(WEBP_BYTES.toString('base64'))
  })

  it('refuses paths outside CODEX_HOME, other threads, traversal, and unsafe threadIds', async () => {
    const root = await tempDir()
    const codexHome = path.join(root, '.codex')
    const thread1Dir = path.join(codexHome, 'generated_images', 'thread-1')
    const thread2Dir = path.join(codexHome, 'generated_images', 'thread-2')
    await mkdir(thread1Dir, { recursive: true })
    await mkdir(thread2Dir, { recursive: true })

    const otherThreadFile = path.join(thread2Dir, 'exec-1.png')
    const outsideFile = path.join(root, 'outside.png')
    await writeFile(otherThreadFile, PNG_BYTES)
    await writeFile(outsideFile, PNG_BYTES)

    // Another thread's image.
    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: 'thread-1',
        savedPath: otherThreadFile,
        platform: process.platform,
      }),
    ).toBeNull()

    // Traversal via .. from thread-1 into thread-2.
    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: 'thread-1',
        savedPath: path.join(thread1Dir, '..', 'thread-2', 'exec-1.png'),
        platform: process.platform,
      }),
    ).toBeNull()

    // Outside CODEX_HOME.
    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: 'thread-1',
        savedPath: outsideFile,
        platform: process.platform,
      }),
    ).toBeNull()

    // Unsafe threadId containing path traversal.
    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: '../thread-2',
        savedPath: otherThreadFile,
        platform: process.platform,
      }),
    ).toBeNull()
  })

  it('refuses symlink escapes at file, subdir, thread directory, and generated_images directory levels', async () => {
    const root = await tempDir()
    const secretFile = path.join(root, 'secret.png')
    await writeFile(secretFile, PNG_BYTES)

    // 1. Symlink file inside thread dir pointing outside (and even pointing inside).
    const home1 = path.join(root, 'home1')
    const dir1 = path.join(home1, 'generated_images', 'thread-1')
    await mkdir(dir1, { recursive: true })
    const realInside = path.join(dir1, 'real.png')
    await writeFile(realInside, PNG_BYTES)
    const linkOutside = path.join(dir1, 'escape.png')
    const linkInside = path.join(dir1, 'alias.png')
    await symlink(secretFile, linkOutside)
    await symlink(realInside, linkInside)

    expect(
      await readCodexGeneratedImage({
        codexHome: home1,
        threadId: 'thread-1',
        savedPath: linkOutside,
        platform: process.platform,
      }),
    ).toBeNull()
    expect(
      await readCodexGeneratedImage({
        codexHome: home1,
        threadId: 'thread-1',
        savedPath: linkInside,
        platform: process.platform,
      }),
    ).toBeNull()

    // 2. Symlinked subdirectory inside thread dir pointing outside.
    const externalDir = path.join(root, 'external')
    await mkdir(externalDir, { recursive: true })
    await writeFile(path.join(externalDir, 'stolen.png'), PNG_BYTES)
    await symlink(externalDir, path.join(dir1, 'sub'))
    expect(
      await readCodexGeneratedImage({
        codexHome: home1,
        threadId: 'thread-1',
        savedPath: path.join(dir1, 'sub', 'stolen.png'),
        platform: process.platform,
      }),
    ).toBeNull()

    // 3. Symlinked thread directory itself pointing outside.
    const home2 = path.join(root, 'home2')
    await mkdir(path.join(home2, 'generated_images'), { recursive: true })
    await symlink(externalDir, path.join(home2, 'generated_images', 'thread-1'))
    expect(
      await readCodexGeneratedImage({
        codexHome: home2,
        threadId: 'thread-1',
        savedPath: path.join(home2, 'generated_images', 'thread-1', 'stolen.png'),
        platform: process.platform,
      }),
    ).toBeNull()

    // 4. Symlinked generated_images directory pointing outside.
    const home3 = path.join(root, 'home3')
    const externalImages = path.join(root, 'external-images')
    await mkdir(path.join(externalImages, 'thread-1'), { recursive: true })
    await writeFile(path.join(externalImages, 'thread-1', 'stolen.png'), PNG_BYTES)
    await mkdir(home3, { recursive: true })
    await symlink(externalImages, path.join(home3, 'generated_images'))
    expect(
      await readCodexGeneratedImage({
        codexHome: home3,
        threadId: 'thread-1',
        savedPath: path.join(home3, 'generated_images', 'thread-1', 'stolen.png'),
        platform: process.platform,
      }),
    ).toBeNull()
  })

  it('refuses non-image payloads, SVGs, and oversized files', async () => {
    const root = await tempDir()
    const codexHome = path.join(root, '.codex')
    const threadDir = path.join(codexHome, 'generated_images', 'thread-1')
    await mkdir(threadDir, { recursive: true })

    const textFile = path.join(threadDir, 'fake.png')
    const svgFile = path.join(threadDir, 'vector.svg')
    const largeFile = path.join(threadDir, 'large.png')
    await writeFile(textFile, 'not a png')
    await writeFile(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    await writeFile(largeFile, Buffer.concat([PNG_BYTES, Buffer.alloc(128)]))

    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: 'thread-1',
        savedPath: textFile,
        platform: process.platform,
      }),
    ).toBeNull()
    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: 'thread-1',
        savedPath: svgFile,
        platform: process.platform,
      }),
    ).toBeNull()
    expect(
      await readCodexGeneratedImage({
        codexHome,
        threadId: 'thread-1',
        savedPath: largeFile,
        platform: process.platform,
        maxBytes: 64,
      }),
    ).toBeNull()
  })
})
