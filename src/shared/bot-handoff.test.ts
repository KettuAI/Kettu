import { describe, expect, it, vi } from 'vitest'
import {
  BOT_HANDOFF_TEXT_LIMIT,
  buildBotHandoffRequest,
  executeBotHandoff,
  fileUriToHostPath,
  formatHandoffResourcePath,
  planBotHandoffAttachments,
} from './bot-handoff'
import { formatBotHandoffResources } from './mention-menu'
import type { Attachment } from './thread'

function makeAttachment(
  overrides: Partial<Attachment> & Pick<Attachment, 'id' | 'type' | 'name'>,
): Attachment {
  return {
    uri: null,
    mimeType: null,
    size: null,
    sent: null,
    thumb: null,
    blob: null,
    ...overrides,
  }
}

describe('fileUriToHostPath', () => {
  it('converts Windows file:// URIs to native Windows paths without leading slashes', () => {
    expect(fileUriToHostPath('file:///C:/repo/src/index.ts', 'win32')).toBe(
      'C:\\repo\\src\\index.ts',
    )
    expect(fileUriToHostPath('file:///C:/repo/src/components/', 'win32')).toBe(
      'C:\\repo\\src\\components',
    )
    expect(fileUriToHostPath('file:///C:/', 'win32')).toBe('C:\\')
    expect(fileUriToHostPath('file:///C%3A/my%20repo/%E6%B5%8B%E8%AF%95.ts', 'win32')).toBe(
      'C:\\my repo\\测试.ts',
    )
    expect(fileUriToHostPath('file://localhost/C:/repo/src/index.ts', 'win32')).toBe(
      'C:\\repo\\src\\index.ts',
    )
    expect(fileUriToHostPath('file://fileserver/share/repo/app.ts', 'win32')).toBe(
      '\\\\fileserver\\share\\repo\\app.ts',
    )
  })

  it('converts POSIX file:// URIs without introducing Windows backslashes', () => {
    expect(fileUriToHostPath('file:///Users/dev/repo/src/index.ts', 'darwin')).toBe(
      '/Users/dev/repo/src/index.ts',
    )
    expect(fileUriToHostPath('file:///home/dev/repo/docs/', 'linux')).toBe('/home/dev/repo/docs')
    expect(fileUriToHostPath('file:///', 'linux')).toBe('/')
    expect(fileUriToHostPath('file:///Users/dev/my%20repo/%E8%AE%BE%E8%AE%A1.png', 'darwin')).toBe(
      '/Users/dev/my repo/设计.png',
    )
  })

  it('returns null for non-file or malformed URIs', () => {
    expect(fileUriToHostPath('https://example.com/a.png', 'darwin')).toBeNull()
    expect(fileUriToHostPath('not a url', 'win32')).toBeNull()
    expect(fileUriToHostPath('file:///C:/%E0%A4%A', 'win32')).toBeNull()
  })
})

describe('formatHandoffResourcePath', () => {
  it('resolves Windows remote host file:// URIs relative to Windows workspace paths from macOS/Linux controllers', () => {
    expect(
      formatHandoffResourcePath('file:///C:/repo/src/index.ts', 'index.ts', 'C:\\repo', 'win32'),
    ).toBe('src/index.ts')

    // Case-insensitive drive letter and directory matching on Windows.
    expect(
      formatHandoffResourcePath('file:///c:/Repo/src/App.tsx', 'App.tsx', 'C:\\repo', 'win32'),
    ).toBe('src/App.tsx')

    // Forward-slash Windows workspace paths match as well.
    expect(
      formatHandoffResourcePath('file:///C:/repo/assets/logo.png', 'logo.png', 'C:/repo', 'win32'),
    ).toBe('assets/logo.png')

    // Outside-workspace Windows paths drop the leading slash instead of returning `/D:/...`.
    expect(
      formatHandoffResourcePath('file:///D:/shared/spec.md', 'spec.md', 'C:\\repo', 'win32'),
    ).toBe('D:/shared/spec.md')

    // UNC workspace and outside-workspace UNC paths.
    expect(
      formatHandoffResourcePath(
        'file://fileserver/share/repo/src/app.ts',
        'app.ts',
        '\\\\fileserver\\share\\repo',
        'win32',
      ),
    ).toBe('src/app.ts')
    expect(
      formatHandoffResourcePath(
        'file://fileserver/other/docs/',
        'docs',
        '\\\\fileserver\\share\\repo',
        'win32',
      ),
    ).toBe('\\\\fileserver\\other\\docs')
  })

  it('resolves POSIX remote host file:// URIs relative to POSIX workspaces from Windows controllers', () => {
    expect(
      formatHandoffResourcePath(
        'file:///Users/dev/repo/src/index.ts',
        'index.ts',
        '/Users/dev/repo',
        'darwin',
      ),
    ).toBe('src/index.ts')

    // POSIX matching remains case-sensitive so sibling directories with different casing stay absolute.
    expect(
      formatHandoffResourcePath(
        'file:///home/dev/Repo/src/index.ts',
        'index.ts',
        '/home/dev/repo',
        'linux',
      ),
    ).toBe('/home/dev/Repo/src/index.ts')

    expect(formatHandoffResourcePath('file:///etc/hosts', 'hosts', '/home/dev/repo', 'linux')).toBe(
      '/etc/hosts',
    )
  })

  it('falls back to the attachment name when URI is missing or invalid', () => {
    expect(formatHandoffResourcePath(null, 'notes.md', '/repo', 'darwin')).toBe('notes.md')
    expect(formatHandoffResourcePath('https://example.com/a', 'notes.md', '/repo', 'win32')).toBe(
      'notes.md',
    )
  })
})

describe('planBotHandoffAttachments', () => {
  it('preserves clipboard images, disk images, long pasted text, and URI-less files while releasing unconsumed workspace records', () => {
    const pastedImage = makeAttachment({
      id: 'att-img-pasted',
      type: 'image',
      name: 'Image 1',
      mimeType: 'image/png',
      size: 4096,
      thumb: 'data:image/webp;base64,AAA',
    })
    const diskImage = makeAttachment({
      id: 'att-img-disk',
      type: 'image',
      name: 'mockup.png',
      uri: 'file:///C:/repo/assets/mockup.png',
      mimeType: 'image/png',
      size: 8192,
      thumb: 'data:image/webp;base64,BBB',
    })
    const pastedText = makeAttachment({
      id: 'att-text-1',
      type: 'text',
      name: 'Pasted text 1',
      mimeType: 'text/plain',
      size: 6000,
    })
    const uploadedFile = makeAttachment({
      id: 'att-upload-1',
      type: 'file',
      name: 'Pasted text 2',
      mimeType: 'text/plain',
      size: 300_000,
    })
    const workspaceFile = makeAttachment({
      id: 'att-file-1',
      type: 'file',
      name: 'index.ts',
      uri: 'file:///C:/repo/src/index.ts',
      mimeType: 'text/x-typescript',
      size: 1024,
    })
    const workspaceFolder = makeAttachment({
      id: 'att-folder-1',
      type: 'folder',
      name: 'components',
      uri: 'file:///C:/repo/src/components/',
    })

    const plan = planBotHandoffAttachments({
      attachments: [
        { name: pastedImage.name, attachment: pastedImage, hostId: 'win-host', platform: 'win32' },
        { name: diskImage.name, attachment: diskImage, hostId: 'win-host', platform: 'win32' },
        { name: pastedText.name, attachment: pastedText, hostId: 'win-host', platform: 'win32' },
        {
          name: uploadedFile.name,
          attachment: uploadedFile,
          hostId: 'win-host',
          platform: 'win32',
        },
        {
          name: workspaceFile.name,
          attachment: workspaceFile,
          hostId: 'win-host',
          platform: 'win32',
        },
        {
          name: workspaceFolder.name,
          attachment: workspaceFolder,
          hostId: 'win-host',
          platform: 'win32',
        },
      ],
      workspaceFolder: 'C:\\repo',
      botHostId: 'win-host',
    })

    expect(plan.resources).toEqual([
      { path: 'assets/mockup.png', folder: false },
      { path: 'src/index.ts', folder: false },
      { path: 'src/components', folder: true },
    ])
    expect(plan.carried).toEqual([
      { attachment: pastedImage, sourceHostId: 'win-host', needsStage: false },
      { attachment: diskImage, sourceHostId: 'win-host', needsStage: false },
      { attachment: pastedText, sourceHostId: 'win-host', needsStage: false },
      { attachment: uploadedFile, sourceHostId: 'win-host', needsStage: false },
    ])
    // Same-host carried attachments are consumed by `bots.handoff`; only unconsumed file/folder
    // records need explicit removal after success.
    expect(plan.releaseOnSuccess).toEqual([
      { attachment: workspaceFile, sourceHostId: 'win-host' },
      { attachment: workspaceFolder, sourceHostId: 'win-host' },
    ])
  })

  it('marks carried attachments for cross-host staging and original cleanup when source host differs from Bot home', () => {
    const pastedImage = makeAttachment({
      id: 'att-remote-img',
      type: 'image',
      name: 'Image 1',
      mimeType: 'image/png',
      size: 2048,
      thumb: 'data:image/webp;base64,CCC',
    })
    const pastedText = makeAttachment({
      id: 'att-remote-text',
      type: 'text',
      name: 'Pasted text 1',
      mimeType: 'text/plain',
      size: 5000,
    })

    const plan = planBotHandoffAttachments({
      attachments: [
        {
          name: pastedImage.name,
          attachment: pastedImage,
          hostId: 'remote-win',
          platform: 'win32',
        },
        {
          name: pastedText.name,
          attachment: pastedText,
          hostId: 'remote-win',
          platform: 'win32',
        },
      ],
      workspaceFolder: 'C:\\repo',
      botHostId: null,
    })

    expect(plan.carried).toEqual([
      { attachment: pastedImage, sourceHostId: 'remote-win', needsStage: true },
      { attachment: pastedText, sourceHostId: 'remote-win', needsStage: true },
    ])
    expect(plan.releaseOnSuccess).toEqual([
      { attachment: pastedImage, sourceHostId: 'remote-win' },
      { attachment: pastedText, sourceHostId: 'remote-win' },
    ])
  })
})

describe('buildBotHandoffRequest', () => {
  it('omits content for short text-only handoffs', () => {
    expect(
      buildBotHandoffRequest({
        botId: 'bot-1',
        sessionId: 'sess-1',
        text: 'Investigate flaky tests',
        carriedAttachments: [],
        contextSummary: 'Auth refactor',
      }),
    ).toEqual({
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: 'Investigate flaky tests',
      contextSummary: 'Auth refactor',
    })
  })

  it('builds image-only and pasted-text-only payloads with empty text and structured content', () => {
    const image = makeAttachment({
      id: 'att-img-1',
      type: 'image',
      name: 'Image 1',
      mimeType: 'image/png',
      size: 1024,
    })
    expect(
      buildBotHandoffRequest({
        botId: 'bot-1',
        sessionId: 'sess-1',
        text: '',
        carriedAttachments: [image],
      }),
    ).toEqual({
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: '',
      content: [{ type: 'ref', ref: { kind: 'attachment', attachment: image } }],
    })
  })

  it('preserves text longer than BOT_HANDOFF_TEXT_LIMIT in content while bounding the summary text', () => {
    const longText = 'x'.repeat(BOT_HANDOFF_TEXT_LIMIT + 500)
    const payload = buildBotHandoffRequest({
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: longText,
      carriedAttachments: [],
    })
    expect(payload.text.length).toBe(BOT_HANDOFF_TEXT_LIMIT)
    expect(payload.content).toEqual([{ type: 'text', text: longText }])
  })
})

describe('executeBotHandoff', () => {
  it('stages cross-host images and pasted text onto the Bot host, sends handoff, and releases source records', async () => {
    const srcImage = makeAttachment({
      id: 'src-img-1',
      type: 'image',
      name: 'Image 1',
      mimeType: 'image/png',
      size: 16,
      thumb: 'data:image/webp;base64,DDD',
    })
    const srcText = makeAttachment({
      id: 'src-text-1',
      type: 'text',
      name: 'Pasted text 1',
      mimeType: 'text/plain',
      size: 32,
    })
    const srcFile = makeAttachment({
      id: 'src-file-1',
      type: 'file',
      name: 'index.ts',
      uri: 'file:///C:/repo/src/index.ts',
    })

    const plan = planBotHandoffAttachments({
      attachments: [
        { name: srcImage.name, attachment: srcImage, hostId: 'remote-win', platform: 'win32' },
        { name: srcText.name, attachment: srcText, hostId: 'remote-win', platform: 'win32' },
        { name: srcFile.name, attachment: srcFile, hostId: 'remote-win', platform: 'win32' },
      ],
      workspaceFolder: 'C:\\repo',
      botHostId: null,
    })

    const imgBytes = new Uint8Array([1, 2, 3, 4]).buffer
    const txtBytes = new TextEncoder().encode('full long pasted log').buffer
    const readAttachment = vi
      .fn()
      .mockResolvedValueOnce({ mimeType: 'image/png', bytes: imgBytes })
      .mockResolvedValueOnce({ mimeType: 'text/plain', bytes: txtBytes })

    const stagedImage = makeAttachment({ ...srcImage, id: 'staged-img-1' })
    const stagedText = makeAttachment({ ...srcText, id: 'staged-text-1' })
    const addAttachment = vi
      .fn()
      .mockResolvedValueOnce(stagedImage)
      .mockResolvedValueOnce(stagedText)
    const removeAttachment = vi.fn().mockResolvedValue(undefined)
    const sendHandoff = vi.fn().mockResolvedValue({ botSessionId: 'bot-s1', entryId: 'e1' })
    const releaseOriginals = vi.fn()

    const handoffText = formatBotHandoffResources('Check these', plan.resources)
    const result = await executeBotHandoff({
      plan,
      botHostId: null,
      buildRequest: (carriedAttachments) =>
        buildBotHandoffRequest({
          botId: 'bot-local',
          sessionId: 'sess-win',
          text: handoffText,
          carriedAttachments,
        }),
      readAttachment,
      addAttachment,
      removeAttachment,
      sendHandoff,
      releaseOriginals,
    })

    expect(result).toEqual({ botSessionId: 'bot-s1', entryId: 'e1' })
    expect(readAttachment).toHaveBeenNthCalledWith(1, 'remote-win', 'src-img-1')
    expect(readAttachment).toHaveBeenNthCalledWith(2, 'remote-win', 'src-text-1')
    expect(addAttachment).toHaveBeenNthCalledWith(1, null, {
      source: { bytes: imgBytes, mimeType: 'image/png', name: 'Image 1' },
      thumb: 'data:image/webp;base64,DDD',
    })
    expect(addAttachment).toHaveBeenNthCalledWith(2, null, {
      source: { bytes: txtBytes, mimeType: 'text/plain', name: 'Pasted text 1' },
      thumb: null,
    })
    expect(sendHandoff).toHaveBeenCalledWith({
      botId: 'bot-local',
      sessionId: 'sess-win',
      text: 'Check these\n\nReferenced workspace resource:\n- File: `src/index.ts`',
      content: [
        {
          type: 'text',
          text: 'Check these\n\nReferenced workspace resource:\n- File: `src/index.ts`',
        },
        { type: 'ref', ref: { kind: 'attachment', attachment: stagedImage } },
        { type: 'ref', ref: { kind: 'attachment', attachment: stagedText } },
      ],
    })
    expect(removeAttachment).not.toHaveBeenCalled()
    expect(releaseOriginals).toHaveBeenCalledWith([
      { attachment: srcImage, sourceHostId: 'remote-win' },
      { attachment: srcText, sourceHostId: 'remote-win' },
      { attachment: srcFile, sourceHostId: 'remote-win' },
    ])
  })

  it('rolls back staged Bot-host attachments and keeps source originals when handoff fails', async () => {
    const srcImage = makeAttachment({
      id: 'src-img-1',
      type: 'image',
      name: 'Image 1',
      mimeType: 'image/png',
      size: 16,
    })
    const plan = planBotHandoffAttachments({
      attachments: [
        { name: srcImage.name, attachment: srcImage, hostId: null, platform: 'darwin' },
      ],
      workspaceFolder: '/repo',
      botHostId: 'remote-bot-host',
    })

    const stagedImage = makeAttachment({ ...srcImage, id: 'staged-remote-1' })
    const readAttachment = vi.fn().mockResolvedValue({
      mimeType: 'image/png',
      bytes: new Uint8Array([9, 8]).buffer,
    })
    const addAttachment = vi.fn().mockResolvedValue(stagedImage)
    const removeAttachment = vi.fn().mockResolvedValue(undefined)
    const sendHandoff = vi.fn().mockRejectedValue(new Error('Bot is offline'))
    const releaseOriginals = vi.fn()

    await expect(
      executeBotHandoff({
        plan,
        botHostId: 'remote-bot-host',
        buildRequest: (carriedAttachments) =>
          buildBotHandoffRequest({
            botId: 'bot-remote',
            sessionId: 'sess-local',
            text: '',
            carriedAttachments,
          }),
        readAttachment,
        addAttachment,
        removeAttachment,
        sendHandoff,
        releaseOriginals,
      }),
    ).rejects.toThrow('Bot is offline')

    expect(removeAttachment).toHaveBeenCalledWith('remote-bot-host', 'staged-remote-1')
    expect(releaseOriginals).not.toHaveBeenCalled()
  })

  it('rolls back already-staged attachments if a subsequent attachment fails to stage', async () => {
    const img1 = makeAttachment({
      id: 'src-1',
      type: 'image',
      name: 'Image 1',
      mimeType: 'image/png',
    })
    const img2 = makeAttachment({
      id: 'src-2',
      type: 'text',
      name: 'Pasted text 1',
      mimeType: 'text/plain',
    })
    const plan = planBotHandoffAttachments({
      attachments: [
        { name: img1.name, attachment: img1, hostId: 'host-a', platform: 'linux' },
        { name: img2.name, attachment: img2, hostId: 'host-a', platform: 'linux' },
      ],
      workspaceFolder: '/repo',
      botHostId: null,
    })

    const staged1 = makeAttachment({ ...img1, id: 'staged-1' })
    const readAttachment = vi
      .fn()
      .mockResolvedValueOnce({ mimeType: 'image/png', bytes: new Uint8Array([1]).buffer })
      .mockRejectedValueOnce(new Error('Attachment expired'))
    const addAttachment = vi.fn().mockResolvedValueOnce(staged1)
    const removeAttachment = vi.fn().mockResolvedValue(undefined)
    const sendHandoff = vi.fn()
    const releaseOriginals = vi.fn()

    await expect(
      executeBotHandoff({
        plan,
        botHostId: null,
        buildRequest: (carriedAttachments) =>
          buildBotHandoffRequest({
            botId: 'bot-local',
            sessionId: 'sess-a',
            text: '',
            carriedAttachments,
          }),
        readAttachment,
        addAttachment,
        removeAttachment,
        sendHandoff,
        releaseOriginals,
      }),
    ).rejects.toThrow('Attachment expired')

    expect(sendHandoff).not.toHaveBeenCalled()
    expect(removeAttachment).toHaveBeenCalledWith(null, 'staged-1')
    expect(releaseOriginals).not.toHaveBeenCalled()
  })
})
