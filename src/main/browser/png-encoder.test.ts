import { EventEmitter } from 'node:events'
import type { Worker } from 'node:worker_threads'
import { describe, expect, it, vi } from 'vitest'
import type { PngEncodeRequest } from './png-codec'
import { PngEncoderWorker } from './png-encoder'

class TestWorker extends EventEmitter {
  readonly unref = vi.fn()
  readonly terminate = vi.fn(async () => 1)
  readonly postMessage = vi.fn<(request: PngEncodeRequest) => void>()

  reply(): void {
    const [{ id }] = this.postMessage.mock.lastCall!
    this.emit('message', { id, ok: true, format: 'dataUrl', dataUrl: 'encoded' })
  }
}

function setup() {
  const workers: TestWorker[] = []
  const encoder = new PngEncoderWorker({
    workerPath: 'test-worker',
    idleTimeoutMs: 5,
    createWorker: () => {
      const worker = new TestWorker()
      workers.push(worker)
      return worker as unknown as Worker
    },
  })
  const encode = (): Promise<string> => encoder.encodeBgra(new ArrayBuffer(4), 1, 1, 'dataUrl')
  return { workers, encoder, encode }
}

describe('PNG worker lifetime', () => {
  it('ignores late idle exits even after more retirements than the crash budget', async () => {
    const { workers, encoder, encode } = setup()
    let request = encode()
    for (let index = 0; index < 5; index++) {
      const worker = workers[index]!
      worker.reply()
      await expect(request).resolves.toBe('encoded')
      await vi.waitFor(() => expect(worker.terminate).toHaveBeenCalledOnce(), { interval: 5 })
      request = encode()
      worker.emit('exit', 1)
    }
    workers.at(-1)!.reply()
    await expect(request).resolves.toBe('encoded')
    await encoder.shutdown()
    expect(workers).toHaveLength(6)
  })

  it('keeps a busy worker and rejects outstanding work on shutdown', async () => {
    const { workers, encoder, encode } = setup()
    const first = encode()
    const worker = workers[0]!
    worker.reply()
    await first
    const next = encode()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(worker.terminate).not.toHaveBeenCalled()
    const rejected = expect(next).rejects.toThrow()
    await encoder.shutdown()
    await rejected
    expect(worker.terminate).toHaveBeenCalledOnce()
  })
})
