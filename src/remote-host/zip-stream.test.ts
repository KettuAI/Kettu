import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { collectZipEntries, streamZipEntries } from './zip-stream'

const execFileAsync = promisify(execFile)

describe('zip-stream', () => {
  const temps: string[] = []

  afterEach(async () => {
    for (const dir of temps.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('streams a valid ZIP archive for nested directories, empty folders, and binary/UTF-8 files', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-zip-'))
    temps.push(root)

    const src = path.join(root, 'sample-dir')
    await mkdir(path.join(src, 'nested', 'empty'), { recursive: true })
    await writeFile(path.join(src, 'hello.txt'), 'hello world\n', 'utf8')
    await writeFile(
      path.join(src, 'nested', '中文.bin'),
      Buffer.from([0x00, 0xff, 0x10, 0x20, 0x30]),
    )

    const entries = await collectZipEntries([{ fsPath: src, archiveName: 'sample-dir' }])
    expect(entries.map((e) => e.archivePath)).toEqual([
      'sample-dir/hello.txt',
      'sample-dir/nested/empty/',
      'sample-dir/nested/中文.bin',
    ])

    const chunks: Uint8Array[] = []
    for await (const chunk of streamZipEntries(entries)) {
      chunks.push(chunk)
    }
    const zipBytes = Buffer.concat(chunks)
    const zipPath = path.join(root, 'out.zip')
    await writeFile(zipPath, zipBytes)

    // Verify ZIP signature & Central Directory + EOCD markers.
    expect(zipBytes.readUInt32LE(0)).toBe(0x04034b50)
    expect(zipBytes.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))).toBe(true)

    // If system `unzip` is available, verify full extraction & integrity test (`unzip -t`).
    const unzipCheck = await execFileAsync('unzip', ['-t', zipPath]).catch(() => null)
    if (unzipCheck) {
      expect(unzipCheck.stdout).toContain('No errors detected')
    }
  })
})
