import { describe, expect, it } from 'vitest'
import type { HostParams } from './agent-host'
import { ATTACHMENT_BYTES } from './attachments'
import type { Attachment } from './thread'
import {
  ensureStepAttachmentsUploaded,
  inferStepAttachmentMimeType,
  removeUploadedStepAttachment,
  uploadStepAttachments,
  type StepAttachmentFileLike,
} from './workflow-step-attachments'

function makeFile(
  name: string,
  content: string | Uint8Array,
  options?: { type?: string; size?: number },
): StepAttachmentFileLike {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
  return {
    name,
    type: options?.type ?? '',
    size: options?.size ?? bytes.byteLength,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  }
}

function makeUploadedAttachment(
  id: string,
  name: string,
  mimeType: string | null,
  size: number | null,
): Attachment {
  return {
    id,
    type: mimeType?.startsWith('image/') ? 'image' : 'file',
    name,
    uri: null,
    mimeType,
    size,
    sent: null,
    thumb: null,
    blob: null,
  }
}

describe('workflow step attachments (#7074)', () => {
  it('uploads plain text files without File.path to the target host and preserves attachmentId', async () => {
    const calls: Array<{ hostId: string | null; params: HostParams<'attachments.add'> }> = []
    const brief = makeFile('brief.txt', 'UNIQUE_MARKER_7074', { type: 'text/plain' })

    const result = await uploadStepAttachments([brief], 0, {
      hostId: null,
      upload: async (hostId, params) => {
        calls.push({ hostId, params })
        const size = 'bytes' in params.source ? params.source.bytes.byteLength : null
        return makeUploadedAttachment('att-brief-1', 'brief.txt', 'text/plain', size)
      },
    })

    expect(result.errors).toEqual([])
    expect(result.drafts).toHaveLength(1)
    expect(result.drafts[0]!.error).toBeUndefined()
    expect(result.drafts[0]!.uploadedHostId).toBeNull()
    expect(result.drafts[0]!.attachment).toEqual({
      kind: 'file',
      name: 'brief.txt',
      mimeType: 'text/plain',
      attachmentId: 'att-brief-1',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.hostId).toBeNull()
    expect('bytes' in calls[0]!.params.source).toBe(true)
    if ('bytes' in calls[0]!.params.source) {
      expect(new TextDecoder().decode(calls[0]!.params.source.bytes)).toBe('UNIQUE_MARKER_7074')
      expect(calls[0]!.params.source.mimeType).toBe('text/plain')
      expect(calls[0]!.params.source.name).toBe('brief.txt')
    }
  })

  it('infers non-empty MIME types when browser File.type is empty', () => {
    expect(inferStepAttachmentMimeType({ name: 'notes.md', type: '' })).toBe('text/markdown')
    expect(inferStepAttachmentMimeType({ name: 'config.yaml', type: '' })).toBe('application/yaml')
    expect(inferStepAttachmentMimeType({ name: 'blob.unknown', type: '' })).toBe(
      'application/octet-stream',
    )
    expect(inferStepAttachmentMimeType({ name: 'brief.txt', type: 'text/plain' })).toBe(
      'text/plain',
    )
  })

  it('uploads bytes directly to remote task hosts without calling local grantFiles', async () => {
    let grantCalls = 0
    const uploadedHosts: Array<string | null> = []
    const brief = makeFile('remote-brief.md', '# Remote spec', { type: '' })

    const result = await uploadStepAttachments([brief], 0, {
      hostId: 'worker-host-1',
      grantFiles: async () => {
        grantCalls += 1
        return []
      },
      upload: async (hostId, params) => {
        uploadedHosts.push(hostId)
        expect('bytes' in params.source).toBe(true)
        if ('bytes' in params.source) {
          expect(params.source.mimeType).toBe('text/markdown')
        }
        return makeUploadedAttachment('att-remote-1', 'remote-brief.md', 'text/markdown', 13)
      },
    })

    expect(grantCalls).toBe(0)
    expect(uploadedHosts).toEqual(['worker-host-1'])
    expect(result.errors).toEqual([])
    expect(result.drafts[0]!.attachment).toEqual({
      kind: 'file',
      name: 'remote-brief.md',
      mimeType: 'text/markdown',
      attachmentId: 'att-remote-1',
    })
  })

  it('falls back to local grantFiles for oversized local files and fails cleanly on remote hosts', async () => {
    const hugeLocal = makeFile('huge.log', 'x', {
      type: 'text/plain',
      size: ATTACHMENT_BYTES + 1,
    })
    const uploadedSources: HostParams<'attachments.add'>['source'][] = []

    const localResult = await uploadStepAttachments([hugeLocal], 0, {
      hostId: null,
      grantFiles: async () => [
        { grantId: 'grant-big', kind: 'file', name: 'huge.log', size: ATTACHMENT_BYTES + 1 },
      ],
      upload: async (_hostId, params) => {
        uploadedSources.push(params.source)
        return makeUploadedAttachment('att-big-1', 'huge.log', 'text/plain', ATTACHMENT_BYTES + 1)
      },
    })

    expect(localResult.errors).toEqual([])
    expect(uploadedSources).toEqual([{ grantId: 'grant-big' }])
    expect(localResult.drafts[0]!.attachment.attachmentId).toBe('att-big-1')

    let remoteGrantCalls = 0
    const remoteResult = await uploadStepAttachments([hugeLocal], 0, {
      hostId: 'remote-box',
      grantFiles: async () => {
        remoteGrantCalls += 1
        return []
      },
      upload: async () => {
        throw new Error('should not upload oversized bytes to remote host')
      },
    })

    expect(remoteGrantCalls).toBe(0)
    expect(remoteResult.errors).toHaveLength(1)
    expect(remoteResult.errors[0]).toContain('huge.log')
    expect(remoteResult.drafts[0]!.attachment.attachmentId).toBeUndefined()
    expect(remoteResult.drafts[0]!.error).toBe(remoteResult.errors[0])
    expect(remoteResult.drafts[0]!.file).toBe(hugeLocal)
  })

  it('preserves failed attachments and input drafts on upload failure, blocks hollow submit, and retries only failed files', async () => {
    const okFile = makeFile('ok.txt', 'OK_CONTENT', { type: 'text/plain' })
    const flakyFile = makeFile('flaky.txt', 'RETRY_MARKER_7074', { type: 'text/plain' })
    let flakyAttempts = 0
    const uploadedNames: string[] = []

    const initial = await uploadStepAttachments([okFile, flakyFile], 0, {
      hostId: null,
      upload: async (_hostId, params) => {
        const name = 'name' in params.source ? params.source.name : ''
        uploadedNames.push(name)
        if (name === 'flaky.txt') {
          flakyAttempts += 1
          throw new Error('host disconnected')
        }
        return makeUploadedAttachment('att-ok-1', name, 'text/plain', 10)
      },
    })

    expect(initial.drafts).toHaveLength(2)
    expect(initial.drafts[0]!.attachment.attachmentId).toBe('att-ok-1')
    expect(initial.drafts[0]!.error).toBeUndefined()
    expect(initial.drafts[1]!.attachment.attachmentId).toBeUndefined()
    expect(initial.drafts[1]!.file).toBe(flakyFile)
    expect(initial.drafts[1]!.error).toContain('host disconnected')
    expect(initial.errors).toHaveLength(1)

    // First submit attempt still fails: must refuse submission, keep both drafts, and never re-upload ok.txt.
    const failedSubmit = await ensureStepAttachmentsUploaded(initial.drafts, {
      hostId: null,
      upload: async (_hostId, params) => {
        const name = 'name' in params.source ? params.source.name : ''
        uploadedNames.push(name)
        flakyAttempts += 1
        throw new Error('still offline')
      },
    })

    expect(failedSubmit.ok).toBe(false)
    if (!failedSubmit.ok) {
      expect(failedSubmit.error).toContain('flaky.txt')
      expect(failedSubmit.error).toContain('still offline')
      expect(failedSubmit.drafts).toHaveLength(2)
      expect(failedSubmit.drafts[0]!.attachment.attachmentId).toBe('att-ok-1')
      expect(failedSubmit.drafts[1]!.file).toBe(flakyFile)
      expect(failedSubmit.drafts[1]!.attachment.attachmentId).toBeUndefined()
    }
    expect(flakyAttempts).toBe(2)
    expect(uploadedNames).toEqual(['ok.txt', 'flaky.txt', 'flaky.txt'])

    // Once host recovers, retry uploads only flaky.txt and yields complete attachmentIds for both files.
    const recoveredSubmit = await ensureStepAttachmentsUploaded(failedSubmit.drafts, {
      hostId: null,
      upload: async (_hostId, params) => {
        const name = 'name' in params.source ? params.source.name : ''
        uploadedNames.push(name)
        return makeUploadedAttachment('att-flaky-2', name, 'text/plain', 17)
      },
    })

    expect(recoveredSubmit.ok).toBe(true)
    if (recoveredSubmit.ok) {
      expect(recoveredSubmit.attachments).toEqual([
        { kind: 'file', name: 'ok.txt', mimeType: 'text/plain', attachmentId: 'att-ok-1' },
        { kind: 'file', name: 'flaky.txt', mimeType: 'text/plain', attachmentId: 'att-flaky-2' },
      ])
    }
    expect(uploadedNames).toEqual(['ok.txt', 'flaky.txt', 'flaky.txt', 'flaky.txt'])
  })

  it('refuses hollow drafts without attachmentId or File and removes uploaded drafts on owning host', async () => {
    const hollowResult = await ensureStepAttachmentsUploaded(
      [{ id: 'd1', attachment: { kind: 'file', name: 'hollow.txt', mimeType: 'text/plain' } }],
      {
        hostId: null,
        upload: async () => {
          throw new Error('unreachable')
        },
      },
    )
    expect(hollowResult.ok).toBe(false)
    if (!hollowResult.ok) {
      expect(hollowResult.error).toContain('hollow.txt')
    }

    const removed: Array<{ hostId: string | null; id: string }> = []
    await removeUploadedStepAttachment(
      {
        id: 'd2',
        uploadedHostId: 'remote-mac',
        attachment: {
          kind: 'file',
          name: 'brief.txt',
          mimeType: 'text/plain',
          attachmentId: 'att-rem-9',
        },
      },
      async (hostId, id) => {
        removed.push({ hostId, id })
      },
      null,
    )
    expect(removed).toEqual([{ hostId: 'remote-mac', id: 'att-rem-9' }])
  })
})
