import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment } from '@shared/thread'
import type { ImageJob, ImageResult, PreparedImage } from './image-work'

const mockState = vi.hoisted(() => {
  class FakeImageWorker {
    onmessage: ((event: MessageEvent<ImageResult>) => void) | null = null
    onerror: ((event: ErrorEvent) => void) | null = null
    onmessageerror: ((event: MessageEvent) => void) | null = null
    readonly posted: ImageJob[] = []
    terminated = 0
    postMessageImpl: ((job: ImageJob) => void) | null = null
    terminateImpl: (() => void) | null = null

    postMessage(job: ImageJob): void {
      this.posted.push(job)
      this.postMessageImpl?.(job)
    }

    terminate(): void {
      this.terminated += 1
      this.terminateImpl?.()
    }

    emitMessage(data: ImageResult): void {
      this.onmessage?.({ data } as MessageEvent<ImageResult>)
    }

    emitError(event: Partial<ErrorEvent> = {}): void {
      this.onerror?.(event as ErrorEvent)
    }

    emitMessageError(event: Partial<MessageEvent> = {}): void {
      this.onmessageerror?.(event as MessageEvent)
    }
  }

  const workers: FakeImageWorker[] = []
  let constructError: Error | null = null
  const hostMock = vi.fn()
  const hostAtMock = vi.fn()

  return {
    FakeImageWorker,
    workers,
    getConstructError: () => constructError,
    setConstructError: (error: Error | null) => {
      constructError = error
    },
    hostMock,
    hostAtMock,
  }
})

vi.mock('./image-worker?worker', () => ({
  default: class MockImageWorker extends mockState.FakeImageWorker {
    constructor() {
      super()
      const error = mockState.getConstructError()
      if (error) throw error
      mockState.workers.push(this)
    }
  },
}))

vi.mock('@renderer/lib/i18n', () => ({
  i18n: {
    t: (key: string, params?: Record<string, unknown>) =>
      params && 'number' in params ? `${key}:${String(params.number)}` : key,
  },
}))

vi.mock('@renderer/lib/platform', () => ({
  hostPlatform: () => 'darwin',
  isWeb: false,
}))

vi.mock('@renderer/lib/host', () => ({
  attachmentHost: () => null,
  errorCode: () => null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  host: (...args: unknown[]) => mockState.hostMock(...args),
  hostAt: (...args: unknown[]) => mockState.hostAtMock(...args),
  learnAttachmentHost: () => {},
}))

import { draftAttachments, setDraftAttachments } from '@renderer/stores/attachments'
import { attachImages, attachmentsBlock, removeAttachment } from './attachments'
import { _imageWorkForTests, prepareImage } from './image-work'

function makePreparedImage(overrides: Partial<PreparedImage> = {}): PreparedImage {
  return {
    thumb: 'data:image/webp;base64,AA==',
    width: 64,
    height: 48,
    bytes: new Uint8Array([1, 2, 3, 4]).buffer,
    mimeType: 'image/png',
    scaled: null,
    animated: false,
    ms: 3,
    ...overrides,
  }
}

function makeBlob(name = 'sample.png'): File {
  return new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('image-work worker error handling and recovery', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockState.workers.length = 0
    mockState.setConstructError(null)
    mockState.hostMock.mockReset()
    mockState.hostAtMock.mockReset()
    _imageWorkForTests.reset()
  })

  afterEach(() => {
    _imageWorkForTests.reset()
    setDraftAttachments('draft-worker-recovery', [])
    warnSpy.mockRestore()
  })

  it('reuses the singleton worker across jobs and forwards options', async () => {
    const first = prepareImage(makeBlob('a.png'), { preserveAnimated: false })
    const second = prepareImage(makeBlob('b.png'))

    expect(mockState.workers).toHaveLength(1)
    const worker = mockState.workers[0]!
    expect(worker.posted).toHaveLength(2)
    expect(worker.posted[0]!.preserveAnimated).toBe(false)
    expect('preserveAnimated' in worker.posted[1]!).toBe(false)
    expect(_imageWorkForTests.pendingCount()).toBe(2)

    const prepared1 = makePreparedImage({ width: 100 })
    const prepared2 = makePreparedImage({ width: 200 })
    worker.emitMessage({ id: worker.posted[1]!.id, ...prepared2 })
    worker.emitMessage({ id: worker.posted[0]!.id, ...prepared1 })

    await expect(first).resolves.toMatchObject({ width: 100 })
    await expect(second).resolves.toMatchObject({ width: 200 })
    expect(_imageWorkForTests.pendingCount()).toBe(0)
    expect(_imageWorkForTests.hasWorker()).toBe(true)
    expect(worker.terminated).toBe(0)
  })

  it('keeps the worker alive when the worker reports a per-image error', async () => {
    const failed = prepareImage(makeBlob('bad.png'))
    const worker = mockState.workers[0]!
    worker.emitMessage({
      id: worker.posted[0]!.id,
      error: 'too-large',
      detail: 'exceeds limit',
    })

    await expect(failed).rejects.toThrow('composer:attachments.imageTooLarge')
    expect(worker.terminated).toBe(0)
    expect(_imageWorkForTests.hasWorker()).toBe(true)

    const next = prepareImage(makeBlob('ok.png'))
    expect(mockState.workers).toHaveLength(1)
    worker.emitMessage({ id: worker.posted[1]!.id, ...makePreparedImage({ width: 320 }) })
    await expect(next).resolves.toMatchObject({ width: 320 })
  })

  it('rejects all concurrent jobs, terminates, and recreates the worker on onerror', async () => {
    const job1 = prepareImage(makeBlob('1.png'))
    const job2 = prepareImage(makeBlob('2.png'))
    const job3 = prepareImage(makeBlob('3.png'))

    expect(mockState.workers).toHaveLength(1)
    const deadWorker = mockState.workers[0]!
    const staleOnError = deadWorker.onerror
    const staleOnMessage = deadWorker.onmessage
    expect(_imageWorkForTests.pendingCount()).toBe(3)

    const preventDefault = vi.fn()
    const cause = new Error('Worker crashed: OOM')
    deadWorker.emitError({ message: 'Worker crashed: OOM', error: cause, preventDefault })

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(deadWorker.terminated).toBe(1)
    expect(deadWorker.onmessage).toBeNull()
    expect(deadWorker.onerror).toBeNull()
    expect(deadWorker.onmessageerror).toBeNull()
    expect(_imageWorkForTests.hasWorker()).toBe(false)
    expect(_imageWorkForTests.pendingCount()).toBe(0)

    const results = await Promise.allSettled([job1, job2, job3])
    for (const outcome of results) {
      expect(outcome.status).toBe('rejected')
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toBeInstanceOf(Error)
        expect(outcome.reason.message).toBe('composer:attachments.cannotRead')
        expect(outcome.reason.cause).toBe(cause)
      }
    }

    // Subsequent prepareImage spawns a brand-new worker and succeeds cleanly.
    const recovered = prepareImage(makeBlob('recovered.png'))
    expect(mockState.workers).toHaveLength(2)
    const freshWorker = mockState.workers[1]!
    expect(freshWorker).not.toBe(deadWorker)

    // Late events from the old worker must not disturb the replacement worker.
    staleOnError?.({ message: 'late error' } as ErrorEvent)
    staleOnMessage?.({
      data: { id: freshWorker.posted[0]!.id, error: 'unreadable', detail: 'stale' },
    } as MessageEvent<ImageResult>)
    expect(freshWorker.terminated).toBe(0)
    expect(_imageWorkForTests.hasWorker()).toBe(true)

    freshWorker.emitMessage({
      id: freshWorker.posted[0]!.id,
      ...makePreparedImage({ width: 512 }),
    })
    await expect(recovered).resolves.toMatchObject({ width: 512 })
    expect(_imageWorkForTests.pendingCount()).toBe(0)
  })

  it('rejects all concurrent jobs, terminates, and recreates the worker on onmessageerror', async () => {
    const job1 = prepareImage(makeBlob('1.png'))
    const job2 = prepareImage(makeBlob('2.png'))

    const deadWorker = mockState.workers[0]!
    expect(_imageWorkForTests.pendingCount()).toBe(2)

    deadWorker.emitMessageError({})

    expect(deadWorker.terminated).toBe(1)
    expect(_imageWorkForTests.hasWorker()).toBe(false)
    expect(_imageWorkForTests.pendingCount()).toBe(0)

    await expect(job1).rejects.toThrow('composer:attachments.cannotRead')
    await expect(job2).rejects.toThrow('composer:attachments.cannotRead')

    const recovered = prepareImage(makeBlob('after-messageerror.png'))
    expect(mockState.workers).toHaveLength(2)
    const freshWorker = mockState.workers[1]!
    freshWorker.emitMessage({
      id: freshWorker.posted[0]!.id,
      ...makePreparedImage({ height: 256 }),
    })
    await expect(recovered).resolves.toMatchObject({ height: 256 })
  })

  it('still clears pending and resets the singleton when terminate() throws', async () => {
    const job = prepareImage(makeBlob('1.png'))
    const deadWorker = mockState.workers[0]!
    deadWorker.terminateImpl = () => {
      throw new Error('terminate failed')
    }

    deadWorker.emitError({ message: 'Script load failed', error: null })

    expect(deadWorker.terminated).toBe(1)
    expect(_imageWorkForTests.hasWorker()).toBe(false)
    expect(_imageWorkForTests.pendingCount()).toBe(0)
    await expect(job).rejects.toThrow('composer:attachments.cannotRead')

    const recovered = prepareImage(makeBlob('2.png'))
    expect(mockState.workers).toHaveLength(2)
    const freshWorker = mockState.workers[1]!
    freshWorker.emitMessage({
      id: freshWorker.posted[0]!.id,
      ...makePreparedImage({ width: 800 }),
    })
    await expect(recovered).resolves.toMatchObject({ width: 800 })
  })

  it('returns a rejected promise when constructing the worker throws synchronously', async () => {
    mockState.setConstructError(new Error('CSP blocked worker'))

    const failed = prepareImage(makeBlob('blocked.png'))
    expect(mockState.workers).toHaveLength(0)
    expect(_imageWorkForTests.hasWorker()).toBe(false)
    expect(_imageWorkForTests.pendingCount()).toBe(0)
    await expect(failed).rejects.toThrow('composer:attachments.cannotRead')

    mockState.setConstructError(null)
    const recovered = prepareImage(makeBlob('ok.png'))
    expect(mockState.workers).toHaveLength(1)
    const freshWorker = mockState.workers[0]!
    freshWorker.emitMessage({
      id: freshWorker.posted[0]!.id,
      ...makePreparedImage({ width: 90 }),
    })
    await expect(recovered).resolves.toMatchObject({ width: 90 })
  })

  it('handles synchronous postMessage failures cleanly without leaking pending jobs', async () => {
    // 1. DataCloneError rejects only the offending job while keeping concurrent healthy jobs alive.
    const healthy = prepareImage(makeBlob('healthy.png'))
    const worker = mockState.workers[0]!
    worker.postMessageImpl = () => {
      throw new DOMException('Blob could not be cloned', 'DataCloneError')
    }

    const unclonable = prepareImage(makeBlob('unclonable.png'))
    await expect(unclonable).rejects.toThrow('composer:attachments.cannotRead')
    expect(worker.terminated).toBe(0)
    expect(_imageWorkForTests.hasWorker()).toBe(true)
    expect(_imageWorkForTests.pendingCount()).toBe(1)

    worker.postMessageImpl = null
    worker.emitMessage({ id: worker.posted[0]!.id, ...makePreparedImage({ width: 123 }) })
    await expect(healthy).resolves.toMatchObject({ width: 123 })
    expect(_imageWorkForTests.pendingCount()).toBe(0)

    // 2. Non-DataCloneError tears down the broken worker, fails all in-flight jobs, and resets.
    const inFlight = prepareImage(makeBlob('in-flight.png'))
    worker.postMessageImpl = () => {
      throw new Error('Worker transport closed')
    }
    const failingSend = prepareImage(makeBlob('failing-send.png'))

    expect(worker.terminated).toBe(1)
    expect(_imageWorkForTests.hasWorker()).toBe(false)
    expect(_imageWorkForTests.pendingCount()).toBe(0)
    await expect(inFlight).rejects.toThrow('composer:attachments.cannotRead')
    await expect(failingSend).rejects.toThrow('composer:attachments.cannotRead')

    // 3. Subsequent call creates a fresh worker and succeeds.
    const next = prepareImage(makeBlob('next.png'))
    expect(mockState.workers).toHaveLength(2)
    const freshWorker = mockState.workers[1]!
    freshWorker.emitMessage({ id: freshWorker.posted[0]!.id, ...makePreparedImage({ width: 456 }) })
    await expect(next).resolves.toMatchObject({ width: 456 })
  })

  it('handles synchronous onerror triggered inside postMessage without double teardown', async () => {
    const first = prepareImage(makeBlob('first.png'))
    const worker = mockState.workers[0]!
    worker.postMessageImpl = () => {
      worker.emitError({ message: 'sync error during postMessage' })
      throw new Error('postMessage threw after sync error')
    }

    const second = prepareImage(makeBlob('second.png'))

    expect(worker.terminated).toBe(1)
    expect(_imageWorkForTests.hasWorker()).toBe(false)
    expect(_imageWorkForTests.pendingCount()).toBe(0)
    await expect(first).rejects.toThrow('composer:attachments.cannotRead')
    await expect(second).rejects.toThrow('composer:attachments.cannotRead')
  })

  it('fails and resets the worker when an invalid message payload arrives', async () => {
    const job = prepareImage(makeBlob('bad-payload.png'))
    const worker = mockState.workers[0]!
    worker.onmessage?.({ data: null } as unknown as MessageEvent<ImageResult>)

    expect(worker.terminated).toBe(1)
    expect(_imageWorkForTests.hasWorker()).toBe(false)
    expect(_imageWorkForTests.pendingCount()).toBe(0)
    await expect(job).rejects.toThrow('composer:attachments.cannotRead')
  })

  it('transitions composer attachments out of adding on worker crash and unblocks subsequent images', async () => {
    const draft = 'draft-worker-recovery'
    setDraftAttachments(draft, [])

    const overflow = attachImages(draft, [makeBlob('a.png'), makeBlob('b.png')], null)
    expect(overflow).toBe(0)

    const initial = draftAttachments(draft)
    expect(initial).toHaveLength(2)
    expect(initial.every((item) => item.status === 'adding')).toBe(true)
    expect(attachmentsBlock(initial, 'hello')).toEqual({
      message: 'composer:attachments.adding',
      adding: true,
    })

    // Worker crashes while both images are in flight.
    const crashedWorker = mockState.workers[0]!
    crashedWorker.emitError({ message: 'Worker process crashed' })
    await flushMicrotasks()

    const afterCrash = draftAttachments(draft)
    expect(afterCrash).toHaveLength(2)
    expect(afterCrash.every((item) => item.status === 'failed')).toBe(true)
    expect(afterCrash.every((item) => item.error === 'composer:attachments.cannotRead')).toBe(true)
    expect(attachmentsBlock(afterCrash, 'hello')).toEqual({
      message: 'composer:attachments.removeFailed',
      adding: false,
    })

    // Removing the failed attachments clears the send block.
    for (const item of afterCrash) removeAttachment(draft, item.key)
    expect(draftAttachments(draft)).toHaveLength(0)
    expect(attachmentsBlock(draftAttachments(draft), 'hello')).toBeNull()

    // Pasting a new image spawns a fresh worker and transitions cleanly to ready.
    const hostAttachment: Attachment = {
      id: 'att-recovered',
      type: 'image',
      name: 'composer:attachments.imageName:1',
      uri: null,
      mimeType: 'image/png',
      size: 4,
      sent: null,
      thumb: 'data:image/webp;base64,AA==',
      blob: null,
    }
    mockState.hostMock.mockResolvedValueOnce(hostAttachment)

    attachImages(draft, [makeBlob('c.png')], null)
    expect(mockState.workers).toHaveLength(2)
    const freshWorker = mockState.workers[1]!
    freshWorker.emitMessage({ id: freshWorker.posted[0]!.id, ...makePreparedImage() })
    await flushMicrotasks()

    const recovered = draftAttachments(draft)
    expect(recovered).toHaveLength(1)
    expect(recovered[0]!.status).toBe('ready')
    expect(recovered[0]!.attachment).toEqual(hostAttachment)
    expect(attachmentsBlock(recovered, 'hello')).toBeNull()
  })
})
