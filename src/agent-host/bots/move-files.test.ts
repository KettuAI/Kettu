import { constants } from 'node:fs'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  collectMoveFiles,
  MoveFileChangedError,
  MoveFileLimitError,
  readMoveFile,
} from './move-files'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open), readFile: vi.fn(fs.readFile) }
})

describe('readMoveFile', () => {
  let root: string
  let file: string
  const name = 'note.txt'
  const limit = 1024

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'kettu-move-read-'))
    file = path.join(root, name)
    await writeFile(file, '123456')
    vi.clearAllMocks()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('rejects a file over the remaining budget without opening or reading it', async () => {
    await expect(readMoveFile(file, name, 5, limit)).rejects.toBeInstanceOf(MoveFileLimitError)
    expect(open).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  })

  it('enforces the same preflight check when collecting a workspace', async () => {
    await expect(collectMoveFiles(root, { left: 5 }, limit)).rejects.toBeInstanceOf(
      MoveFileLimitError,
    )
    expect(open).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  })

  it.each([
    { change: 'grows', size: 100, firstRead: 7 },
    { change: 'shrinks', size: 3, firstRead: 3 },
  ])('rejects a file that $change between stat and open', async ({ size, firstRead }) => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const handle = await fs.open(file, 'r')
    const read = vi.spyOn(handle, 'read')
    vi.mocked(open).mockImplementationOnce(async () => {
      await writeFile(file, Buffer.alloc(size))
      return handle
    })
    try {
      await expect(readMoveFile(file, name, limit, limit)).rejects.toBeInstanceOf(
        MoveFileChangedError,
      )
      expect(read).toHaveBeenNthCalledWith(1, expect.any(Buffer), 0, 7, 0)
      expect(await read.mock.results[0]?.value).toMatchObject({ bytesRead: firstRead })
      expect(handle.fd).toBe(-1)
    } finally {
      await handle.close()
    }
  })

  it.each(['ENOENT', 'ELOOP', 'EISDIR'])(
    'reports a changed file on open error %s',
    async (code) => {
      vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error(code), { code }))
      await expect(readMoveFile(file, name, limit, limit)).rejects.toMatchObject({
        code: 'conflict',
        message: expect.stringMatching(/note\.txt.*changed.*try again/i),
      })
    },
  )

  it('rejects a replacement of the same size before reading from the handle', async () => {
    const replacement = path.join(root, 'other.txt')
    await writeFile(replacement, 'abcdef')
    const handle = await open(replacement, 'r')
    const read = vi.spyOn(handle, 'read')
    vi.mocked(open).mockResolvedValueOnce(handle)
    try {
      await expect(readMoveFile(file, name, limit, limit)).rejects.toBeInstanceOf(
        MoveFileChangedError,
      )
      expect(read).not.toHaveBeenCalled()
      expect(handle.fd).toBe(-1)
    } finally {
      await handle.close()
    }
  })

  it('requests no-follow and nonblocking flags when supported', async () => {
    const result = await readMoveFile(file, name, 6, limit)
    expect(result.bytes.toString()).toBe('123456')
    expect(open).toHaveBeenCalledWith(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
  })
})
