import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostFsService } from './host-fs'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function createHarness() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-host-fs-'))
  tempDirs.push(home)
  await mkdir(path.join(home, 'Downloads'), { recursive: true })
  await mkdir(path.join(home, 'Documents'), { recursive: true })

  const trashed: string[][] = []
  const service = new HostFsService({
    platform: process.platform,
    homeDir: () => home,
    media: vi.fn(async () => null),
    describeMedia: vi.fn(async () => null),
    trash: async (paths) => {
      trashed.push(paths)
      for (const target of paths) {
        await rm(target, { recursive: true, force: true })
      }
    },
  })

  return { home, service, trashed }
}

describe('HostFsService (fs.*)', () => {
  it('returns existing roots and lists directories with hidden toggle and symlink info', async () => {
    const { home, service } = await createHarness()
    const roots = await service.roots()
    expect(roots.home).toBe(home)
    expect(roots.roots.map((r) => r.kind)).toContain('home')
    expect(roots.roots.map((r) => r.kind)).toContain('downloads')
    expect(roots.roots.map((r) => r.kind)).toContain('documents')

    await writeFile(path.join(home, 'notes.txt'), 'hello world', 'utf8')
    await writeFile(path.join(home, '.secret'), 'hidden', 'utf8')
    await symlink(path.join(home, 'notes.txt'), path.join(home, 'link.txt'))
    await symlink(path.join(home, 'missing.txt'), path.join(home, 'broken.txt'))

    const visible = await service.listDir({ path: '~' })
    expect(visible.path).toBe(home)
    expect(visible.entries.map((e) => e.name)).not.toContain('.secret')
    expect(visible.entries.find((e) => e.name === 'link.txt')).toMatchObject({
      kind: 'symlink',
      targetKind: 'file',
    })
    expect(visible.entries.find((e) => e.name === 'broken.txt')).toMatchObject({
      kind: 'symlink',
      targetKind: 'broken',
    })

    const withHidden = await service.listDir({ path: home, includeHidden: true })
    expect(withHidden.entries.map((e) => e.name)).toContain('.secret')
  })

  it('supports stat, read, version-checked write, mkdir, rename and delete', async () => {
    const { home, service, trashed } = await createHarness()
    const subDir = path.join(home, 'work', 'nested')
    await service.mkdir(subDir)

    const filePath = path.join(subDir, 'config.json')
    const written = await service.write(filePath, '{"ok":true}\n', null)
    expect(written.size).toBe(12)

    const st = await service.stat(filePath)
    expect(st.kind).toBe('file')
    expect(st.isText).toBe(true)

    const readRes = await service.read(filePath)
    expect(readRes).toMatchObject({
      kind: 'text',
      text: '{"ok":true}\n',
      editable: true,
      version: written.version,
    })

    await expect(service.write(filePath, 'stale', 'wrong-hash')).rejects.toMatchObject({
      code: 'conflict',
    })

    const updated = await service.write(filePath, '{"ok":false}\n', written.version)
    expect(updated.version).not.toBe(written.version)

    const renamedPath = path.join(subDir, 'config.bak.json')
    await service.rename(filePath, renamedPath)
    expect(await readFile(renamedPath, 'utf8')).toBe('{"ok":false}\n')

    // Binary probe
    const binPath = path.join(subDir, 'data.bin')
    await writeFile(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    expect(await service.read(binPath)).toMatchObject({ kind: 'binary', size: 6 })
    expect((await service.stat(binPath)).isText).toBe(false)

    // Delete via trash and permanently
    await service.delete([renamedPath], false)
    expect(trashed).toEqual([[renamedPath]])

    await service.delete([binPath], true)
    await expect(service.stat(binPath)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('rejects relative paths and NUL bytes', async () => {
    const { service } = await createHarness()
    await expect(service.listDir({ path: 'relative/path' })).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(service.stat('/tmp/bad\0path')).rejects.toMatchObject({
      code: 'invalid_params',
    })
  })
})
