import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Attachments, resolvePath, sendAttachment } from './attachments'

describe('Attachments.addFolder', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function makeStore() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-attachments-'))
    dirs.push(root)
    const store = new Attachments({
      userDataPath: path.join(root, 'user-data'),
      log: () => {},
    })
    await store.load()
    return { root, store }
  }

  it('attaches a readable outside folder temporarily, canonicalizes it, and sends a resource_link', async () => {
    const { root, store } = await makeStore()
    const outside = path.join(root, 'shared-datasets', 'exp-01')
    await mkdir(outside, { recursive: true })
    const nonCanonical = path.join(root, 'shared-datasets', 'exp-01', '..', 'exp-01')

    const attachment = await store.addFolder(nonCanonical, process.platform)
    expect(attachment.type).toBe('folder')
    expect(attachment.name).toBe('exp-01')
    expect(attachment.size).toBeNull()
    expect(attachment.mimeType).toBeNull()
    expect(attachment.uri).toMatch(/^file:\/\/.*\/exp-01\/$/)
    expect(attachment.sent).toBeNull()

    const record = store.get(attachment.id)
    expect(record.path).toBe((await store.resolve(record)).real)

    const sent = await sendAttachment(store, record, null)
    expect(sent.block).toEqual({
      type: 'resource_link',
      uri: attachment.uri,
      name: 'exp-01',
    })
    expect(sent.changes).toEqual({
      uri: attachment.uri,
      sent: 'linked',
      size: null,
      blob: null,
    })

    // Releasing the draft record drops it without affecting any project storage.
    await store.release([attachment.id])
    expect(() => store.get(attachment.id)).toThrow()
    await store.flush()
  })

  it('resolves symlinked directories to their canonical target', async () => {
    const { root, store } = await makeStore()
    const target = path.join(root, 'real-data')
    const link = path.join(root, 'data-link')
    await mkdir(target, { recursive: true })
    await symlink(target, link)

    const attachment = await store.addFolder(link, process.platform)
    expect(attachment.type).toBe('folder')
    expect(attachment.name).toBe('real-data')
    expect(attachment.uri).toMatch(/\/real-data\/$/)
    await store.flush()
  })

  it('rejects relative paths, NUL bytes, missing folders, and regular files', async () => {
    const { root, store } = await makeStore()
    const file = path.join(root, 'notes.txt')
    await writeFile(file, 'hello')

    await expect(store.addFolder('relative/dir', process.platform)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await expect(
      store.addFolder(path.join(root, 'bad\0dir'), process.platform),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      store.addFolder(path.join(root, 'does-not-exist'), process.platform),
    ).rejects.toMatchObject({ code: 'not_found' })
    await expect(store.addFolder(file, process.platform)).rejects.toMatchObject({
      code: 'invalid_params',
    })
    await store.flush()
  })

  it('surfaces permission errors as restricted when stat or opendir fails with EACCES/EPERM', async () => {
    const { root, store } = await makeStore()
    const protectedDir = path.join(root, 'restricted')
    await mkdir(protectedDir, { recursive: true })

    for (const errCode of ['EACCES', 'EPERM'] as const) {
      const denied = Object.assign(new Error(`${errCode}: permission denied`), { code: errCode })
      await expect(
        store.addFolder(protectedDir, process.platform, {
          opendir: async () => {
            throw denied
          },
        }),
      ).rejects.toMatchObject({ code: 'restricted' })

      await expect(
        store.addFolder(protectedDir, process.platform, {
          realpath: async () => {
            throw denied
          },
        }),
      ).rejects.toMatchObject({ code: 'restricted' })

      await expect(
        resolvePath(protectedDir, 'folder', 'restricted', {
          opendir: async () => {
            throw denied
          },
        }),
      ).rejects.toMatchObject({ code: 'restricted' })
    }
    await store.flush()
  })
})
