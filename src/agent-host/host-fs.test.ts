import { link, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createHostFilePreviewState,
  getHostFileSaveTarget,
  hostFilePreviewReducer,
} from '@shared/files'
import { HostFsService } from './host-fs'
import { encodeAs } from './testing/encode'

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

  it('rejects renaming onto an existing destination while allowing safe case-only rename', async () => {
    const { home, service } = await createHarness()
    const from = path.join(home, 'a.txt')
    const to = path.join(home, 'b.txt')
    const existingDir = path.join(home, 'existing-dir')
    const brokenLink = path.join(home, 'broken-target')
    const hardLink = path.join(home, 'a-hardlink.txt')
    await writeFile(from, 'source document', 'utf8')
    await writeFile(to, 'target document that must be retained', 'utf8')
    await mkdir(existingDir)
    await symlink(path.join(home, 'does-not-exist'), brokenLink)
    await link(from, hardLink)

    await expect(service.rename(from, to)).rejects.toMatchObject({ code: 'conflict' })
    expect(await readFile(to, 'utf8')).toBe('target document that must be retained')
    expect(await readFile(from, 'utf8')).toBe('source document')

    await expect(service.rename(from, existingDir)).rejects.toMatchObject({ code: 'conflict' })
    await expect(service.rename(from, brokenLink)).rejects.toMatchObject({ code: 'conflict' })
    await expect(service.rename(from, hardLink)).rejects.toMatchObject({ code: 'conflict' })
    await expect(service.rename(path.join(home, 'missing.txt'), to)).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(await readFile(to, 'utf8')).toBe('target document that must be retained')

    // Case-only rename of the same entry succeeds without losing content.
    const lower = path.join(home, 'case-note.txt')
    const upper = path.join(home, 'Case-Note.txt')
    await writeFile(lower, 'case body', 'utf8')
    await service.rename(lower, upper)
    expect(await readFile(upper, 'utf8')).toBe('case body')
    expect(await readdir(home)).toContain('Case-Note.txt')
  })

  it('serializes competing host renames and concurrent version-checked writes', async () => {
    const { home, service } = await createHarness()
    const first = path.join(home, 'first.txt')
    const second = path.join(home, 'second.txt')
    const target = path.join(home, 'winner.txt')
    await writeFile(first, 'from first', 'utf8')
    await writeFile(second, 'from second', 'utf8')

    const renameResults = await Promise.allSettled([
      service.rename(first, target),
      service.rename(second, target),
    ])
    const renameFulfilled = renameResults.filter((result) => result.status === 'fulfilled')
    const renameRejected = renameResults.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    expect(renameFulfilled).toHaveLength(1)
    expect(renameRejected).toHaveLength(1)
    expect(renameRejected[0]!.reason).toMatchObject({ code: 'conflict' })
    const targetBody = await readFile(target, 'utf8')
    expect(['from first', 'from second']).toContain(targetBody)
    const loserPath = targetBody === 'from first' ? second : first
    expect(await readFile(loserPath, 'utf8')).toBe(
      targetBody === 'from first' ? 'from second' : 'from first',
    )

    const base = await service.read(target, true)
    expect(base.kind).toBe('text')
    if (base.kind !== 'text') return
    const writeResults = await Promise.allSettled([
      service.write(target, 'edit A', base.version),
      service.write(target, 'edit B', base.version),
    ])
    const writeFulfilled = writeResults.filter((result) => result.status === 'fulfilled')
    const writeRejected = writeResults.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    expect(writeFulfilled).toHaveLength(1)
    expect(writeRejected).toHaveLength(1)
    expect(writeRejected[0]!.reason).toMatchObject({ code: 'conflict' })
  })

  it('preserves UTF-8 BOM across read and version-checked write while leaving BOM-less files without one', async () => {
    const { home, service } = await createHarness()
    const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf])

    // File with UTF-8 BOM and non-ASCII text keeps its leading EF BB BF after edit and save.
    const withBomPath = path.join(home, 'with-bom.txt')
    await writeFile(withBomPath, Buffer.concat([utf8Bom, Buffer.from('before 汉字', 'utf8')]))

    const readBom = await service.read(withBomPath, true)
    expect(readBom.kind).toBe('text')
    if (readBom.kind !== 'text') return
    expect(readBom.editable).toBe(true)
    expect(readBom.text).toBe('\uFEFFbefore 汉字')

    const editedBom = readBom.text.replace('before', 'after')
    const writtenBom = await service.write(withBomPath, editedBom, readBom.version)
    const savedBomBytes = await readFile(withBomPath)
    expect(savedBomBytes.subarray(0, 3).equals(utf8Bom)).toBe(true)
    expect(savedBomBytes.subarray(3).toString('utf8')).toBe('after 汉字')
    expect(writtenBom.size).toBe(savedBomBytes.length)

    // Invalid UTF-8 following a BOM stays read-only and still preserves the leading BOM character.
    const invalidBomPath = path.join(home, 'invalid-bom.txt')
    await writeFile(invalidBomPath, Buffer.concat([utf8Bom, Buffer.from([0xff, 0x61])]))
    const readInvalidBom = await service.read(invalidBomPath, true)
    expect(readInvalidBom.kind).toBe('text')
    if (readInvalidBom.kind !== 'text') return
    expect(readInvalidBom.editable).toBe(false)
    expect(readInvalidBom.text.charCodeAt(0)).toBe(0xfeff)

    // File without UTF-8 BOM stays BOM-less across edit and save.
    const plainPath = path.join(home, 'plain.txt')
    await writeFile(plainPath, Buffer.from('before 汉字', 'utf8'))

    const readPlain = await service.read(plainPath, true)
    expect(readPlain.kind).toBe('text')
    if (readPlain.kind !== 'text') return
    expect(readPlain.editable).toBe(true)
    expect(readPlain.text).toBe('before 汉字')

    await service.write(plainPath, readPlain.text.replace('before', 'after'), readPlain.version)
    const savedPlainBytes = await readFile(plainPath)
    expect(savedPlainBytes.subarray(0, 3).equals(utf8Bom)).toBe(false)
    expect(savedPlainBytes.toString('utf8')).toBe('after 汉字')
  })

  it('targets exact files with trailing Unicode whitespace without touching plain sibling files (#7218)', async () => {
    const { home, service, trashed } = await createHarness()
    const plainPath = path.join(home, 'demo.txt')
    const fullwidthPath = path.join(home, 'demo.txt\u3000')
    const nbspPath = path.join(home, 'demo.txt\u00a0')
    const renamedPath = path.join(home, 'fresh.txt')

    await writeFile(plainPath, 'plain', 'utf8')
    await writeFile(fullwidthPath, 'selected', 'utf8')
    await writeFile(nbspPath, 'nbsp-selected', 'utf8')

    // Read, stat, and write operate on the exact trailing-whitespace entry.
    const readFullwidth = await service.read(fullwidthPath, true)
    expect(readFullwidth).toMatchObject({
      kind: 'text',
      path: fullwidthPath,
      text: 'selected',
    })
    const statNbsp = await service.stat(nbspPath)
    expect(statNbsp.path).toBe(nbspPath)
    expect(statNbsp.name).toBe('demo.txt\u00a0')

    // Rename demo.txt\u3000 -> fresh.txt leaves demo.txt untouched.
    await service.rename(fullwidthPath, renamedPath)
    expect(await readFile(renamedPath, 'utf8')).toBe('selected')
    expect(await readFile(plainPath, 'utf8')).toBe('plain')
    await expect(service.stat(fullwidthPath)).rejects.toMatchObject({ code: 'not_found' })

    // Delete demo.txt\u00a0 passes the exact path to trash and leaves demo.txt untouched.
    await service.delete([nbspPath], false)
    expect(trashed).toEqual([[nbspPath]])
    expect(await readFile(plainPath, 'utf8')).toBe('plain')
    await expect(service.stat(nbspPath)).rejects.toMatchObject({ code: 'not_found' })

    // Blank / whitespace-only paths are still rejected cleanly.
    await expect(service.read('   ')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(service.read('\u3000')).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('remaps preview writes after parent directory rename and rejects stale versioned writes to missing paths (#7219)', async () => {
    const { home, service } = await createHarness()
    const subDir = path.join(home, 'sub')
    const sub2Dir = path.join(home, 'sub2')
    const oldFile = path.join(subDir, 'f.txt')
    const movedFile = path.join(sub2Dir, 'f.txt')

    await mkdir(subDir, { recursive: true })
    await writeFile(oldFile, 'before', 'utf8')

    const listed = await service.listDir({ path: subDir })
    const entry = listed.entries.find((item) => item.name === 'f.txt')!
    const content = await service.read(entry.path, true)
    expect(content.kind).toBe('text')
    if (content.kind !== 'text') return

    let preview = createHostFilePreviewState(null)
    preview = hostFilePreviewReducer(preview, { type: 'startRead', seq: 1, hostId: null, entry })
    preview = hostFilePreviewReducer(preview, {
      type: 'finishRead',
      seq: 1,
      hostId: null,
      path: entry.path,
      content,
    })

    // Rename parent folder sub -> sub2 and recreate an empty sub folder.
    await service.rename(subDir, sub2Dir)
    await service.mkdir(subDir)

    // Defense-in-depth: a stale versioned write to the old path inside recreated sub/ fails closed.
    await expect(service.write(oldFile, 'stale', content.version)).rejects.toMatchObject({
      code: 'not_found',
    })
    await expect(service.stat(oldFile)).rejects.toMatchObject({ code: 'not_found' })

    // Remapping the open preview writes edits into sub2/f.txt and leaves recreated sub/ empty.
    preview = hostFilePreviewReducer(preview, {
      type: 'remapPath',
      seq: 2,
      hostId: null,
      from: subDir,
      to: sub2Dir,
      platform: process.platform,
    })
    preview = hostFilePreviewReducer(preview, { type: 'editDraft', text: 'edited' })
    const saveTarget = getHostFileSaveTarget(preview, null)
    expect(saveTarget?.path).toBe(movedFile)

    await service.write(saveTarget!.path, saveTarget!.text, saveTarget!.version)
    expect(await readFile(movedFile, 'utf8')).toBe('edited')
    await expect(service.stat(oldFile)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('preserves CRLF, LF, and CR line endings on disk when saving textarea edits (#7215)', async () => {
    const { home, service } = await createHarness()

    for (const tc of [
      {
        name: 'crlf.txt',
        initial: 'L1\r\nL2\r\nL3\r\n',
        editedTextarea: 'L1\nX2\nL3\n',
        expected: 'L1\r\nX2\r\nL3\r\n',
        expectedBytes: 12,
      },
      {
        name: 'lf.txt',
        initial: 'L1\nL2\nL3\n',
        editedTextarea: 'L1\nX2\nL3\n',
        expected: 'L1\nX2\nL3\n',
        expectedBytes: 9,
      },
      {
        name: 'cr.txt',
        initial: 'L1\rL2\rL3\r',
        editedTextarea: 'L1\nX2\nL3\n',
        expected: 'L1\rX2\rL3\r',
        expectedBytes: 9,
      },
    ]) {
      const filePath = path.join(home, tc.name)
      await writeFile(filePath, Buffer.from(tc.initial, 'utf8'))
      const entry = await service.stat(filePath)
      const content = await service.read(filePath, true)
      expect(content.kind).toBe('text')
      if (content.kind !== 'text') return

      let preview = createHostFilePreviewState(null)
      preview = hostFilePreviewReducer(preview, { type: 'startRead', seq: 1, hostId: null, entry })
      preview = hostFilePreviewReducer(preview, {
        type: 'finishRead',
        seq: 1,
        hostId: null,
        path: filePath,
        content,
      })
      preview = hostFilePreviewReducer(preview, { type: 'editDraft', text: tc.editedTextarea })
      const saveTarget = getHostFileSaveTarget(preview, null)!
      const written = await service.write(saveTarget.path, saveTarget.text, saveTarget.version)

      const diskBytes = await readFile(filePath)
      expect(diskBytes.equals(Buffer.from(tc.expected, 'utf8'))).toBe(true)
      expect(diskBytes.length).toBe(tc.expectedBytes)
      expect(written.size).toBe(tc.expectedBytes)
    }
  })

  it('shows text in a legacy encoding, which cannot be saved over (#6679)', async () => {
    const { home, service } = await createHarness()
    const text = '// 初始化数据库连接，失败时返回错误\n'
    const file = path.join(home, 'a.cs')
    await writeFile(file, encodeAs(text, 'gb18030'))
    expect(await service.read(file)).toMatchObject({ kind: 'text', text, editable: false })
  })
})
