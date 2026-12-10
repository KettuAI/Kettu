import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Attachments, blockBytes, resolvePath, sendAttachment } from './attachments'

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

  it('sends audio as inline audio blocks and PDF/video as embedded blob resources when supported, falling back to links otherwise', async () => {
    const { store } = await makeStore()
    const audioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00])
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n'))
    const videoBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])

    const audio = await store.add(
      {
        bytes: audioBytes.buffer.slice(0),
        mimeType: 'audio/wav',
        name: 'note.wav',
      },
      null,
    )
    const pdf = await store.add(
      {
        bytes: pdfBytes.buffer.slice(0),
        mimeType: 'application/pdf',
        name: 'spec.pdf',
      },
      null,
    )
    const video = await store.add(
      {
        bytes: videoBytes.buffer.slice(0),
        mimeType: 'video/mp4',
        name: 'clip.mp4',
      },
      null,
    )

    const agyPrompt = { image: true, audio: true, embeddedContext: true, embeddedMedia: true }
    const sentAudio = await sendAttachment(store, store.get(audio.id), agyPrompt)
    expect(sentAudio.block).toMatchObject({
      type: 'audio',
      mimeType: 'audio/wav',
      data: Buffer.from(audioBytes).toString('base64'),
    })
    expect(sentAudio.changes.sent).toBe('embedded')
    expect(blockBytes(sentAudio.block)).toBe(Buffer.from(audioBytes).toString('base64').length)

    const sentPdf = await sendAttachment(store, store.get(pdf.id), agyPrompt)
    expect(sentPdf.block).toMatchObject({
      type: 'resource',
      resource: {
        mimeType: 'application/pdf',
        blob: Buffer.from(pdfBytes).toString('base64'),
      },
    })
    expect(sentPdf.changes.sent).toBe('embedded')
    expect(blockBytes(sentPdf.block)).toBe(Buffer.from(pdfBytes).toString('base64').length)

    const sentVideo = await sendAttachment(store, store.get(video.id), agyPrompt)
    expect(sentVideo.block).toMatchObject({
      type: 'resource',
      resource: {
        mimeType: 'video/mp4',
        blob: Buffer.from(videoBytes).toString('base64'),
      },
    })

    // Agents without audio/embeddedMedia still get safe resource_links.
    const textOnlyPrompt = { image: true, audio: false, embeddedContext: true }
    expect((await sendAttachment(store, store.get(audio.id), textOnlyPrompt)).block.type).toBe(
      'resource_link',
    )
    expect((await sendAttachment(store, store.get(pdf.id), textOnlyPrompt)).block.type).toBe(
      'resource_link',
    )

    // Budget exhaustion gracefully falls back to a resource_link instead of overflowing PROMPT_BYTES.
    const overBudget = await sendAttachment(store, store.get(pdf.id), agyPrompt, {
      remainingPromptBytes: 4,
    })
    expect(overBudget.block.type).toBe('resource_link')
    expect(overBudget.changes.sent).toBe('linked')

    await store.flush()
  })
})
