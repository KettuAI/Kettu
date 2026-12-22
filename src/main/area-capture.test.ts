import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AreaCapture, type AreaCaptureDeps } from './area-capture'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'area-capture-test-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function setup(deps: Partial<AreaCaptureDeps> = {}) {
  const run = vi.fn(async (file: string) => {
    await writeFile(file, PNG)
    return ''
  })
  const onResult = vi.fn()
  const capture = new AreaCapture({
    platform: 'darwin',
    tempDir: dir,
    mayRecordScreen: () => true,
    onResult,
    run,
    ...deps,
  })
  return { capture, run, onResult }
}

describe('AreaCapture', () => {
  it('hands the picture over once, from a private folder that is gone afterwards', async () => {
    let mode = 0
    const { capture, onResult } = setup({
      run: async (file) => {
        mode = (await stat(dirname(file))).mode & 0o777
        await writeFile(file, PNG)
        return ''
      },
    })
    await capture.start()
    if (process.platform !== 'win32') expect(mode).toBe(0o700)
    expect(onResult).toHaveBeenCalledTimes(1)
    expect(capture.take()).toEqual({ kind: 'captured', png: PNG })
    expect(capture.take()).toBeNull()
    expect(await readdir(dir)).toEqual([])
  })

  it('reports nothing when the picker was cancelled', async () => {
    const { capture, onResult } = setup({ run: async () => '' })
    await capture.start()
    expect(onResult).not.toHaveBeenCalled()
    expect(capture.take()).toBeNull()
    expect(await readdir(dir)).toEqual([])
  })

  it('opens one picker however often it is started, and another once that closed', async () => {
    const closes: (() => void)[] = []
    const run = vi.fn(() => new Promise<string>((resolve) => closes.push(() => resolve(''))))
    const { capture } = setup({ run })
    const first = capture.start()
    await capture.start()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    closes[0]!()
    await first
    const second = capture.start()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2))
    closes[1]!()
    await second
  })

  it('opens no picker without the permission, or on another system', async () => {
    const refused = setup({ mayRecordScreen: () => false })
    await refused.capture.start()
    expect(refused.run).not.toHaveBeenCalled()
    expect(refused.capture.take()).toEqual({ kind: 'no-permission' })

    const linux = setup({ platform: 'linux' })
    await linux.capture.start()
    expect(linux.run).not.toHaveBeenCalled()
    expect(linux.onResult).not.toHaveBeenCalled()
  })

  it('says when the system could not capture, and can be started again', async () => {
    const run = vi
      .fn<(file: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error('spawn ENOENT'))
      .mockResolvedValueOnce('could not create image from rect')
    const { capture, onResult } = setup({ run })
    await capture.start()
    await capture.start()
    expect(onResult).toHaveBeenCalledTimes(2)
    expect(capture.take()).toEqual({ kind: 'failed' })
    expect(capture.take()).toEqual({ kind: 'failed' })
    expect(await readdir(dir)).toEqual([])
  })

  it('closes the picker without a result when the app quits', async () => {
    const run = vi.fn(
      (_file: string, signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    )
    const { capture, onResult } = setup({ run })
    const open = capture.start()
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    capture.dispose()
    await open

    const opening = capture.start()
    capture.dispose()
    await opening
    expect(run).toHaveBeenCalledTimes(1)
    expect(onResult).not.toHaveBeenCalled()
    expect(await readdir(dir)).toEqual([])
  })
})
