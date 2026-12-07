import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EMBED_BYTES, PROMPT_BYTES, promptShare, sentBytes } from '@shared/attachments'
import { Attachments, blockBytes, sendAttachment } from './attachments'

const tempDirs: string[] = []

async function createStore(): Promise<{ dir: string; store: Attachments }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-attachments-test-'))
  tempDirs.push(dir)
  const store = new Attachments({ userDataPath: dir, log: () => {} })
  await store.load()
  return { dir, store }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Attachments 大文本与远端字节附件处理', () => {
  it('远端上传超过内联阈值的大 XML 文件应存为 file 并以 resource_link 发送且不计入 PROMPT_BYTES', async () => {
    const { store } = await createStore()
    // 构造约 12 MB 的 XML（过去会触发 10 MB promptTooLarge 并整段塞进上下文）
    const payload = `<root><data>${'A'.repeat(12 * 1024 * 1024)}</data></root>`
    const bytes = new TextEncoder().encode(payload)

    const added = await store.add(
      {
        bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        mimeType: 'application/xml',
        name: 'payload.xml',
      },
      null,
    )

    expect(added.type).toBe('file')
    expect(added.mimeType).toBe('application/xml')
    expect(added.size).toBe(bytes.byteLength)
    expect(added.thumb).toBeNull()
    expect(promptShare(added)).toBe(0)

    const sent = await sendAttachment(store, store.get(added.id), {
      image: true,
      audio: false,
      embeddedContext: true,
    })
    expect(sent.changes.sent).toBe('linked')
    expect(sent.block.type).toBe('resource_link')
    expect(blockBytes(sent.block)).toBe(0)
    if (sent.block.type === 'resource_link') {
      expect(sent.block.name).toBe('payload.xml')
      expect(sent.block.mimeType).toBe('application/xml')
      expect(sent.block.uri.endsWith('.xml')).toBe(true)
      const saved = await readFile(fileURLToPath(sent.block.uri), 'utf8')
      expect(saved.length).toBe(payload.length)
    }
  })

  it('无扩展名的超大粘贴文本应存为 file 并在落盘时按 MIME 补全 .txt 后缀', async () => {
    const { store } = await createStore()
    const bigPaste = 'x'.repeat(EMBED_BYTES + 1024)
    const bytes = new TextEncoder().encode(bigPaste)

    const added = await store.add(
      {
        bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        mimeType: 'text/plain',
        name: 'Pasted text 1',
      },
      null,
    )

    expect(added.type).toBe('file')
    expect(promptShare(added)).toBe(0)

    const sent = await sendAttachment(store, store.get(added.id), {
      image: true,
      audio: false,
      embeddedContext: true,
    })
    expect(sent.changes.sent).toBe('linked')
    expect(sent.block.type).toBe('resource_link')
    if (sent.block.type === 'resource_link') {
      expect(sent.block.uri.endsWith('.txt')).toBe(true)
    }
  })

  it('非 UTF-8 编码（例如 GBK）的文本类文件应优雅降级为 file 链接而不拒绝上传', async () => {
    const { store } = await createStore()
    // 含合法 XML 头与 GBK 非法 UTF-8 字节序列
    const gbkBytes = new Uint8Array([
      0x3c, 0x61, 0x3e, 0xd6, 0xd0, 0xce, 0xc4, 0x3c, 0x2f, 0x61, 0x3e,
    ])

    const added = await store.add(
      {
        bytes: gbkBytes.buffer,
        mimeType: 'application/xml',
        name: 'legacy-gbk.xml',
      },
      null,
    )

    expect(added.type).toBe('file')
    expect(added.mimeType).toBe('application/xml')
    expect(added.size).toBe(gbkBytes.byteLength)

    const sent = await sendAttachment(store, store.get(added.id), {
      image: true,
      audio: false,
      embeddedContext: true,
    })
    expect(sent.changes.sent).toBe('linked')
    expect(sent.block.type).toBe('resource_link')
    if (sent.block.type === 'resource_link') {
      expect(sent.block.uri.endsWith('.xml')).toBe(true)
    }
  })

  it('不超过内联阈值的有效 UTF-8 小文本文件仍保持 text 类型并内联发送', async () => {
    const { store } = await createStore()
    const xml = '<root><item>ok</item></root>'
    const bytes = new TextEncoder().encode(xml)

    const added = await store.add(
      {
        bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        mimeType: 'application/xml',
        name: 'small.xml',
      },
      null,
    )

    expect(added.type).toBe('text')
    expect(added.thumb).toContain('data:text/plain;charset=utf-8;lines=1,')
    expect(promptShare(added)).toBe(bytes.byteLength)

    const sent = await sendAttachment(store, store.get(added.id), {
      image: true,
      audio: false,
      embeddedContext: true,
    })
    expect(sent.changes.sent).toBe('embedded')
    expect(sent.block.type).toBe('resource')
    if (sent.block.type === 'resource') {
      expect(sent.block.resource.text).toBe(xml)
      expect(sent.block.resource.uri.endsWith('.xml')).toBe(true)
    }
  })

  it('历史遗留的超大 text 记录在 promptShare 中记为 0 并在发送时兜底转为 resource_link', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-attachments-legacy-'))
    tempDirs.push(dir)

    const largeText = 'L'.repeat(EMBED_BYTES + 4096)
    const raw = Buffer.from(largeText, 'utf8')
    const { createHash } = await import('node:crypto')
    const hash = createHash('sha256').update(raw).digest('hex')

    await mkdir(path.join(dir, 'attachments'), { recursive: true })
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(path.join(dir, 'attachments', `${hash}.xml`), raw)
    await writeFile(
      path.join(dir, 'state', 'attachments.json'),
      JSON.stringify({
        version: 1,
        attachments: [
          {
            id: 'legacy-1',
            type: 'text',
            name: 'legacy.xml',
            mimeType: 'application/xml',
            size: raw.byteLength,
            hash,
            path: null,
            thumb: 'data:text/plain;charset=utf-8;lines=1,LLL',
            addedAt: Date.now(),
            extension: '.xml',
          },
        ],
      }),
    )

    const store = new Attachments({ userDataPath: dir, log: () => {} })
    await store.load()
    const view = store.view('legacy-1')

    expect(view.type).toBe('text')
    expect(promptShare(view)).toBe(0)

    const sent = await sendAttachment(store, store.get('legacy-1'), {
      image: true,
      audio: false,
      embeddedContext: true,
    })
    expect(sent.changes.sent).toBe('linked')
    expect(sent.block.type).toBe('resource_link')
    expect(blockBytes(sent.block)).toBe(0)
  })

  it('PROMPT_BYTES 放宽至 20 MB 后可容纳多张合规压缩图片', () => {
    expect(PROMPT_BYTES).toBe(20 * 1024 * 1024)
    // 3 张 3.75 MB 的满额合规图片，base64 后共 15 MB，可在 20 MB 内正常发送
    const threeImages =
      promptShare({ type: 'image', mimeType: 'image/jpeg', size: 3.75 * 1024 * 1024 }) * 3
    expect(threeImages).toBe(sentBytes(3.75 * 1024 * 1024) * 3)
    expect(threeImages).toBeLessThanOrEqual(PROMPT_BYTES)
  })
})
