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

  it('bounds a single read to a batch limit when a log has many buffered lines and delivers all lines across calls', async () => {
    const { fileAt, tail } = await setup('')
    const count = 6000
    const payload = `${'x'.repeat(200)}`
    const expected = Array.from({ length: count }, (_, i) => `line-${i}-${payload}`)
    await appendFile(fileAt(0), `${expected.join('\n')}\n`)

    const first = await tail.read(ROTATIONS)
    expect(first.length).toBeGreaterThan(0)
    expect(first.length).toBeLessThan(count)

    const all = [...first]
    while (all.length < count) {
      const next = await tail.read(ROTATIONS)
      expect(next.length).toBeGreaterThan(0)
      all.push(...next)
    }
    expect(all).toEqual(expected)
    expect(await tail.read(ROTATIONS)).toEqual([])
  })

  it('bounds drain to the snapshot size when the file grows concurrently during read', async () => {
    const { fileAt, tail } = await setup('')
    const initialCount = 1500
    const padding = 'a'.repeat(240)
    const initialLines = Array.from({ length: initialCount }, (_, i) => `init-${i}-${padding}`)
    await appendFile(fileAt(0), `${initialLines.join('\n')}\npartial-`)

    let stopWriting = false
    let appendedBatches = 0
    const writer = (async () => {
      while (!stopWriting && appendedBatches < 60) {
        const batch = Array.from(
          { length: 200 },
          (_, i) => `late-${appendedBatches}-${i}-${padding}`,
        )
        const prefix = appendedBatches === 0 ? 'done\n' : ''
        await appendFile(fileAt(0), `${prefix}${batch.join('\n')}\n`)
        appendedBatches++
      }
    })()

    const first = await tail.read(ROTATIONS)
    stopWriting = true
    await writer

    // First read must not chase all concurrent appends; remaining data is read on later calls.
    const totalExpected = initialCount + 1 + appendedBatches * 200
    expect(first.length).toBeGreaterThan(0)
    expect(first.length).toBeLessThan(totalExpected)

    const all = [...first]
    for (let guard = 0; guard < 100; guard++) {
      const next = await tail.read(ROTATIONS)
      if (next.length === 0) break
      all.push(...next)
    }
    expect(all).toHaveLength(totalExpected)
    expect(all[0]).toBe(initialLines[0])
    expect(all[initialCount]).toBe('partial-done')
  })

  it('drains rotated files to true EOF across bounded batches without missing or duplicating lines', async () => {
    const { fileAt, tail, rotate } = await setup('')
    const oldLines = Array.from({ length: 40 }, (_, i) => `old-${i}-${'x'.repeat(20)}`)
    await appendFile(fileAt(0), `${oldLines.join('\n')}\nold-trailing`)
    const newLines = Array.from({ length: 30 }, (_, i) => `new-${i}-${'y'.repeat(20)}`)
    await rotate(`${newLines.join('\n')}\nnew-part`)

    const collected: string[] = []
    let calls = 0
    for (;;) {
      calls++
      const batch: string[] = []
      const hasMore = await tail.readBatch(ROTATIONS, (line) => batch.push(line), {
        maxBytes: 256,
        maxLines: 10,
      })
      collected.push(...batch)
      if (!hasMore) break
      expect(calls).toBeLessThan(100)
    }
    expect(calls).toBeGreaterThan(2)
    expect(collected).toEqual([...oldLines, 'old-trailing', ...newLines])

    // Partial line at the end of the active file stays in rest until completed.
    await appendFile(fileAt(0), '-done\n')
    expect(await tail.read(ROTATIONS)).toEqual(['new-part-done'])
  })

  it('stops readBatch between chunks when AbortSignal aborts', async () => {
    const { fileAt, tail } = await setup('')
    const payload = 'z'.repeat(200)
    const total = 1500
    await appendFile(
      fileAt(0),
      `${Array.from({ length: total }, (_, i) => `chunk-${i}-${payload}`).join('\n')}\n`,
    )
    const controller = new AbortController()
    const seen: string[] = []
    const hasMore = await tail.readBatch(
      ROTATIONS,
      (line) => {
        seen.push(line)
        if (seen.length === 1) controller.abort()
      },
      { signal: controller.signal, maxBytes: Infinity, maxLines: Infinity },
    )
    expect(hasMore).toBe(false)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.length).toBeLessThan(total)
  })
})
