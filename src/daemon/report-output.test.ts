import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ReportOutputError, checkReportOutput, saveReport } from './report-output'

let folder: string
let built: string

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-report-output-'))
  built = path.join(folder, 'built.zip')
  await writeFile(built, 'zip')
})
afterEach(() => rm(folder, { recursive: true, force: true }))

/** The one line the owner reads, from both the check before the build and the copy after it. */
async function refusal(output: string): Promise<string> {
  const lines: string[] = []
  for (const run of [() => checkReportOutput(output), () => saveReport(built, output)]) {
    const error = await run().then(
      () => null,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(ReportOutputError)
    lines.push((error as Error).message)
  }
  expect(lines[0]).toBe(lines[1])
  expect(lines[0]).not.toContain('\n')
  return lines[0]!
}

const failing = (code: string, begun: boolean) => async (_from: unknown, to: unknown) => {
  if (begun) await writeFile(String(to), 'z')
  throw Object.assign(new Error(`${code}: copyfile`), { code })
}

describe('where kettu report saves its zip', () => {
  it('saves to a new file', async () => {
    const output = path.join(folder, 'mine.zip')
    await checkReportOutput(output)
    expect(await readdir(folder)).toEqual(['built.zip'])
    await saveReport(built, output)
    expect(await readFile(output, 'utf8')).toBe('zip')
  })

  it('names a missing folder and does not make it', async () => {
    const parent = path.join(folder, 'missing')
    expect(await refusal(path.join(parent, 'mine.zip'))).toContain(`${parent} does not exist`)
    expect(await readdir(folder)).toEqual(['built.zip'])
  })

  it('refuses a folder, a file in a file, and a file that is there', async () => {
    await mkdir(path.join(folder, 'reports'))
    expect(await refusal(path.join(folder, 'reports'))).toContain('it is a folder')
    if (process.platform !== 'win32') {
      expect(await refusal(path.join(built, 'mine.zip'))).toContain('is not a folder')
    }
    expect(await refusal(built)).toContain('already exists')
    expect(await readFile(built, 'utf8')).toBe('zip')
  })

  // Root writes anywhere, and Windows has no such mode.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses a folder the owner may not write in',
    async () => {
      const locked = path.join(folder, 'locked')
      await mkdir(locked, { mode: 0o500 })
      try {
        expect(await refusal(path.join(locked, 'mine.zip'))).toContain('no permission')
      } finally {
        await chmod(locked, 0o700)
      }
    },
  )

  it('tells of a full disk and leaves no half of a file', async () => {
    const output = path.join(folder, 'mine.zip')
    await expect(saveReport(built, output, failing('ENOSPC', true))).rejects.toThrow(
      `Cannot save the report to ${output}: the disk is full`,
    )
    expect(await readdir(folder)).toEqual(['built.zip'])
  })

  it('keeps a file another program made in the meantime', async () => {
    const output = path.join(folder, 'mine.zip')
    await expect(saveReport(built, output, failing('EEXIST', true))).rejects.toThrow(
      'already exists',
    )
    expect(await readdir(folder)).toEqual(['built.zip', 'mine.zip'])
  })

  it('escapes control characters and newlines in refused output paths', async () => {
    const weird = path.join(folder, 'missing\x1b[2J\nnext', 'mine.zip')
    const msg = await refusal(weird)
    expect(msg).not.toContain('\x1b')
    expect(msg).not.toContain('\n')
    expect(msg).toContain('\\x1b[2J\\nnext')
  })

  it.skipIf(process.platform === 'win32')(
    'restricts the saved report file mode to 0600 on POSIX',
    async () => {
      await chmod(built, 0o644)
      const output = path.join(folder, 'private-report.zip')
      await saveReport(built, output)
      expect((await stat(output)).mode & 0o777).toBe(0o600)
    },
  )
})
