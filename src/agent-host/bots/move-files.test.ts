import { constants, type Dirent } from 'node:fs'
import {
  appendFile,
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises'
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
  return {
    ...fs,
    lstat: vi.fn(fs.lstat),
    open: vi.fn(fs.open),
    readFile: vi.fn(fs.readFile),
    readdir: vi.fn(fs.readdir),
    readlink: vi.fn(fs.readlink),
  }
})

let root: string
let file: string
const name = 'note.txt'
const limit = 1024
const readEntries: (dir: string, options: { withFileTypes: true }) => Promise<Dirent[]> = readdir

beforeEach(async () => {
  vi.resetAllMocks()
  root = await mkdtemp(path.join(tmpdir(), 'kettu-move-read-'))
  file = path.join(root, name)
  await writeFile(file, '123456')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('readMoveFile', () => {
  it('rejects a file over the remaining budget without opening or reading it', async () => {
    await expect(readMoveFile(file, name, 5, limit)).rejects.toBeInstanceOf(MoveFileLimitError)
    expect(open).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  })

  it('rejects a directory before opening it', async () => {
    await expect(readMoveFile(root, 'folder', limit, limit)).rejects.toBeInstanceOf(
      MoveFileChangedError,
    )
    expect(open).not.toHaveBeenCalled()
  })

  it.each([100, 3])('rejects a size change to %i before allocating or reading', async (size) => {
    const handle = await open(file, 'r')
    const read = vi.spyOn(handle, 'read')
    vi.mocked(open).mockImplementationOnce(async () => {
      await writeFile(file, Buffer.alloc(size))
      return handle
    })
    const allocate = vi.spyOn(Buffer, 'allocUnsafe')
    try {
      await expect(readMoveFile(file, name, limit, limit)).rejects.toBeInstanceOf(
        MoveFileChangedError,
      )
      expect(allocate).not.toHaveBeenCalledWith(7)
      expect(read).not.toHaveBeenCalled()
      expect(handle.fd).toBe(-1)
    } finally {
      allocate.mockRestore()
      await handle.close()
    }
  })

  it('detects growth after handle.stat with the extra-byte probe', async () => {
    const handle = await open(file, 'r')
    const read = vi.spyOn(handle, 'read')
    const snapshot = await handle.stat({ bigint: true })
    vi.spyOn(handle, 'stat').mockImplementationOnce(async () => {
      await appendFile(file, '7')
      return snapshot
    })
    vi.mocked(open).mockResolvedValueOnce(handle)
    try {
      await expect(readMoveFile(file, name, limit, limit)).rejects.toBeInstanceOf(
        MoveFileChangedError,
      )
      expect(read).toHaveBeenCalledWith(expect.any(Buffer), 0, 7, 0)
      expect(await read.mock.results[0]?.value).toMatchObject({ bytesRead: 7 })
      expect(handle.fd).toBe(-1)
    } finally {
      await handle.close()
    }
  })

  it.each(['ENOENT', 'ELOOP', 'EISDIR', 'EOPNOTSUPP'])(
    'reports a changed file on open error %s',
    async (code) => {
      vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error(code), { code }))
      await expect(readMoveFile(file, name, limit, limit)).rejects.toBeInstanceOf(
        MoveFileChangedError,
      )
    },
  )

  it('preserves an access error from open', async () => {
    const error = Object.assign(new Error('denied'), { code: 'EACCES' })
    vi.mocked(open).mockRejectedValueOnce(error)
    await expect(readMoveFile(file, name, limit, limit)).rejects.toBe(error)
  })

  it('rejects a non-file handle before reading', async () => {
    const handle = await open(file, 'r')
    const current = await handle.stat({ bigint: true })
    vi.spyOn(current, 'isFile').mockReturnValue(false)
    vi.spyOn(handle, 'stat').mockResolvedValueOnce(current)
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

  it('rejects distinct 64-bit inodes that round to the same number', async () => {
    const handle = await open(file, 'r')
    const info = await lstat(file, { bigint: true })
    const current = await handle.stat({ bigint: true })
    info.ino = 9_007_199_254_740_992n
    current.ino = info.ino + 1n
    expect(Number(info.ino)).toBe(Number(current.ino))
    vi.mocked(lstat).mockClear().mockResolvedValueOnce(info)
    const stat = vi.spyOn(handle, 'stat').mockResolvedValueOnce(current)
    const read = vi.spyOn(handle, 'read')
    vi.mocked(open).mockResolvedValueOnce(handle)
    try {
      await expect(readMoveFile(file, name, limit, limit)).rejects.toBeInstanceOf(
        MoveFileChangedError,
      )
      expect(lstat).toHaveBeenCalledWith(file, { bigint: true })
      expect(stat).toHaveBeenCalledWith({ bigint: true })
      expect(read).not.toHaveBeenCalled()
      expect(handle.fd).toBe(-1)
    } finally {
      await handle.close()
    }
  })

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

describe('collectMoveFiles', () => {
  it('enforces the same preflight check when collecting a workspace', async () => {
    await expect(collectMoveFiles(root, { left: 5 }, limit)).rejects.toBeInstanceOf(
      MoveFileLimitError,
    )
    expect(open).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
  })

  it.each(['ENOENT', 'ENOTDIR'])(
    'maps lstat error %s after readdir to a conflict',
    async (code) => {
      vi.mocked(lstat).mockRejectedValueOnce(Object.assign(new Error(file), { code }))

      const collection = collectMoveFiles(root, { left: limit }, limit)
      await expect(collection).rejects.toBeInstanceOf(MoveFileChangedError)
      await expect(collection).rejects.toThrow(name)
      await expect(collection).rejects.not.toThrow(file)
    },
  )

  it.each(['ENOENT', 'ENOTDIR'])(
    'maps readlink error %s after readdir to a conflict',
    async (code) => {
      const entries = await readEntries(root, { withFileTypes: true })
      vi.spyOn(entries[0]!, 'isSymbolicLink').mockReturnValue(true)
      vi.mocked(readEntries).mockResolvedValueOnce(entries)
      vi.mocked(readlink).mockRejectedValueOnce(Object.assign(new Error(file), { code }))

      const collection = collectMoveFiles(root, { left: limit }, limit)
      await expect(collection).rejects.toBeInstanceOf(MoveFileChangedError)
      await expect(collection).rejects.not.toThrow(file)
      expect(readlink).toHaveBeenCalledWith(file)
    },
  )

  it('preserves an access error from lstat', async () => {
    const error = Object.assign(new Error('denied'), { code: 'EACCES' })
    vi.mocked(lstat).mockRejectedValueOnce(error)

    await expect(collectMoveFiles(root, { left: limit }, limit)).rejects.toBe(error)
  })
})
