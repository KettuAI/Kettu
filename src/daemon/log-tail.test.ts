import { appendFile, mkdtemp, rename, rm, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RotatingFile } from '@shared/log/rotating-file'
import { LogTail } from './log-tail'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo()
})

const ROTATIONS = 3
// Every rotated file has it, as those written at once do where a file's time is coarse.
const WRITTEN = new Date()

async function setup(text?: string): Promise<{
  fileAt: (index: number) => string
  tail: LogTail
  rotate: (next: string) => Promise<void>
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-log-tail-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const fileAt = (index: number): string => path.join(dir, `daemon${index ? `.${index}` : ''}.log`)
  if (text !== undefined) await writeFile(fileAt(0), text)
  const tail = new LogTail(fileAt)
  cleanup.push(() => tail.close())
  await tail.start()
  const rotate = async (next: string): Promise<void> => {
    await utimes(fileAt(0), WRITTEN, WRITTEN)
    await rm(fileAt(ROTATIONS), { force: true })
    for (let index = ROTATIONS - 1; index >= 0; index--) {
      await rename(fileAt(index), fileAt(index + 1)).catch(() => undefined)
    }
    await writeFile(fileAt(0), next)
    await utimes(fileAt(0), WRITTEN, WRITTEN)
  }
  return { fileAt, tail, rotate }
}

describe('LogTail', () => {
  it('reads the end of the old file, then the new one from its start', async () => {
    const { fileAt, tail, rotate } = await setup('old\n')
    expect(await tail.read(ROTATIONS)).toEqual([])
    await appendFile(fileAt(0), 'a\nb\n')
    // Longer than what was read of the old one, so its size does not tell them apart.
    await rotate('c is a long line\nd\n')
    expect(await tail.read(ROTATIONS)).toEqual(['a', 'b', 'c is a long line', 'd'])
    await appendFile(fileAt(0), 'e\n')
    expect(await tail.read(ROTATIONS)).toEqual(['e'])
    expect(await tail.read(ROTATIONS)).toEqual([])
  })

  it('reads every file of rotations between two reads, in order', async () => {
    const { fileAt, tail, rotate } = await setup('older\n')
    await rotate('old\n')
    expect(await tail.read(ROTATIONS)).toEqual(['old'])
    await appendFile(fileAt(0), 'a\n')
    await rotate('b\n')
    await rotate('c\n')
    expect(await tail.read(ROTATIONS)).toEqual(['a', 'b', 'c'])
  })

  it('reads on from a file that was removed since', async () => {
    const { fileAt, tail, rotate } = await setup('old\n')
    await appendFile(fileAt(0), 'a\n')
    for (const next of ['b\n', 'c\n', 'd\n', 'e\n']) await rotate(next)
    expect(await tail.read(ROTATIONS)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('keeps characters and lines whole that are written in parts', async () => {
    const { fileAt, tail, rotate } = await setup('')
    const bytes = Buffer.from('\u4f60\u597d\n')
    const read: string[] = []
    for (const byte of bytes) {
      await appendFile(fileAt(0), Buffer.from([byte]))
      read.push(...(await tail.read(ROTATIONS)))
    }
    expect(read).toEqual(['\u4f60\u597d'])
    await appendFile(fileAt(0), bytes.subarray(0, 4))
    expect(await tail.read(ROTATIONS)).toEqual([])
    await appendFile(fileAt(0), bytes.subarray(4))
    await rotate('next\n')
    expect(await tail.read(ROTATIONS)).toEqual(['\u4f60\u597d', 'next'])
  })

  it('starts over in a file that was emptied, and reads a log that comes later whole', async () => {
    const { fileAt, tail } = await setup('some text\n')
    await truncate(fileAt(0))
    await appendFile(fileAt(0), 'a\n')
    expect(await tail.read(ROTATIONS)).toEqual(['a'])

    const later = await setup()
    expect(await later.tail.read(0)).toEqual([])
    await writeFile(later.fileAt(0), 'first\n')
    expect(await later.tail.read(0)).toEqual(['first'])
  })

  it('misses and repeats nothing while the log is written and rotated', async () => {
    const { fileAt, tail } = await setup()
    const log = new RotatingFile({
      dir: path.dirname(fileAt(0)),
      name: 'daemon',
      maxBytes: 2000,
      files: 4,
    })
    const written = Array.from({ length: 3000 }, (_, i) => `${i} \u4f60`)
    const read: string[] = []
    // At most two rotations for each read, which goes on beside them.
    for (let at = 0; at < written.length; at += 100) {
      const reading = tail.read(ROTATIONS)
      for (let part = at; part < at + 100; part += 20) {
        log.write(`${written.slice(part, part + 20).join('\n')}\n`)
        await log.flush()
      }
      read.push(...(await reading))
    }
    await log.close()
    read.push(...(await tail.read(ROTATIONS)))
    expect(read).toEqual(written)
  })

  it('readAll reads existing rotations and continues seamlessly across appends, partial lines, and rotations', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-log-tail-all-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const fileAt = (index: number): string =>
      path.join(dir, `daemon${index ? `.${index}` : ''}.log`)
    await writeFile(fileAt(2), 'r1\nr2\n')
    await writeFile(fileAt(1), 'r3\n')
    await writeFile(fileAt(0), 'r4\npart-')

    const tail = new LogTail(fileAt)
    cleanup.push(() => tail.close())
    const initial: string[] = []
    await tail.readAll(2, (line) => initial.push(line))
    expect(initial).toEqual(['r1', 'r2', 'r3', 'r4'])

    await appendFile(fileAt(0), 'five\nr6\n')
    await utimes(fileAt(0), WRITTEN, WRITTEN)
    await rm(fileAt(ROTATIONS), { force: true })
    for (let index = ROTATIONS - 1; index >= 0; index--) {
      await rename(fileAt(index), fileAt(index + 1)).catch(() => undefined)
    }
    await writeFile(fileAt(0), 'r7\n')
    await utimes(fileAt(0), WRITTEN, WRITTEN)

    expect(await tail.read(ROTATIONS)).toEqual(['part-five', 'r6', 'r7'])
    expect(await tail.read(ROTATIONS)).toEqual([])
  })
})
