import { getEventListeners } from 'node:events'
import { appendFile, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { followLogs, parseTime, readLogs, startLogFollow, type LogFilter } from './logs'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const ALL: LogFilter = { process: null, level: null, op: null, since: null, until: null }
const START = Date.UTC(2026, 10, 26, 12)

const line = (at: number, message: string, level = 'info', process = 'daemon'): string =>
  JSON.stringify({ time: new Date(START + at).toISOString(), level, process, source: 's', message })

async function folder(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'kettu-logs-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text)
  return dir
}

const messages = (lines: string[]): string[] => lines.map((text) => / s: (.*)\n$/s.exec(text)![1]!)

describe('readLogs', () => {
  it('reads logs of more lines than a call takes arguments', async () => {
    // A worker thread's stack takes about four times the arguments the command's own does.
    const count = 600_000
    const text = `${line(0, 'first')}\n${`${line(1, 'm')}\n`.repeat(count - 2)}${line(2, 'last')}\n`
    const read = await readLogs(await folder({ 'daemon.log': text }), ALL)
    expect(read).toHaveLength(count)
    expect(messages([read[0]!, read.at(-1)!])).toEqual(['first', 'last'])
  }, 60_000)

  it('puts the files in time order, and keeps the order written within a millisecond', async () => {
    const dir = await folder({
      'daemon.log': [line(30, 'd3'), line(40, 'd4a'), line(40, 'd4b')].join('\n'),
      'daemon.1.log': `${line(10, 'd1')}\n${line(35, 'd1 late')}\n`,
      'agent-host.log': `${line(20, 'a2', 'error', 'agent-host')}\n${line(40, 'a4', 'info', 'agent-host')}\n`,
      'verbose-daemon.log': `${line(1, 'detailed')}\n`,
    })
    expect(messages(await readLogs(dir, ALL))).toEqual([
      'd1',
      'a2',
      'd3',
      'd1 late',
      'a4',
      'd4a',
      'd4b',
    ])
    expect(messages(await readLogs(dir, { ...ALL, level: 'error' }))).toEqual(['a2'])
    expect(messages(await readLogs(dir, { ...ALL, since: START + 35, until: START + 39 }))).toEqual(
      ['d1 late'],
    )
  })

  it('reads whole lines wherever the file is cut into pieces', async () => {
    // Lines of characters of three bytes, of many lengths, with a separator only some call a line's
    // end; and lines that are no records.
    const texts = Array.from({ length: 3000 }, (_, i) => `${i} ${'\u4f60'.repeat(i % 400)}\u2028.`)
    const text = texts.map((message, i) => `${line(i, message)}\nnot a record\r\n\n`).join('')
    expect(messages(await readLogs(await folder({ 'daemon.log': text }), ALL))).toEqual(texts)
  })
})

describe('followLogs', () => {
  it('keeps abort listener count constant across poll cycles and cleans up on abort', async () => {
    const dir = await folder({ 'daemon.log': `${line(0, 'initial')}\n` })
    const controller = new AbortController()
    const seen: string[] = []
    const samples: number[] = []

    const running = followLogs(dir, ALL, (text) => seen.push(text), controller.signal, 15)

    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      samples.push(getEventListeners(controller.signal, 'abort').length)
    }

    await appendFile(path.join(dir, 'daemon.log'), `${line(10, 'live')}\n`)
    await new Promise((resolve) => setTimeout(resolve, 40))

    controller.abort()
    await running

    expect(Math.max(...samples)).toBeLessThanOrEqual(1)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(messages(seen)).toEqual(['live'])
  })

  it('leaves zero listeners when called with an already-aborted signal', async () => {
    const dir = await folder({ 'daemon.log': `${line(0, 'initial')}\n` })
    const controller = new AbortController()
    controller.abort()
    await followLogs(dir, ALL, () => undefined, controller.signal, 15)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('streams large backlogs incrementally and stops promptly when aborted', async () => {
    const dir = await folder({ 'daemon.log': `${line(0, 'initial')}\n` })
    const controller = new AbortController()
    const seen: string[] = []
    const running = followLogs(
      dir,
      ALL,
      (text) => {
        seen.push(text)
        if (seen.length === 100) controller.abort()
      },
      controller.signal,
      15,
    )

    await new Promise((resolve) => setTimeout(resolve, 25))
    const total = 6000
    const pad = 'm'.repeat(180)
    const chunk = `${Array.from({ length: total }, (_, i) => line(i + 1, `msg-${i}-${pad}`)).join('\n')}\n`
    await appendFile(path.join(dir, 'daemon.log'), chunk)

    await running
    expect(seen.length).toBe(100)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })
})

describe('startLogFollow', () => {
  it('delivers records written and rotated between reading old logs and following without gap or duplication', async () => {
    const dir = await folder({
      'daemon.1.log': `${line(1, 'd-older')}\n`,
      'daemon.log': `${line(2, 'd-initial')}\n`,
    })
    const session = await startLogFollow(dir, ALL)
    expect(messages(session.records)).toEqual(['d-older', 'd-initial'])

    // Simulate writes, a rotation, and a new process log arriving while initial output prints.
    const stamp = new Date()
    await appendFile(path.join(dir, 'daemon.log'), `${line(3, 'd-before-rotate')}\n`)
    await utimes(path.join(dir, 'daemon.log'), stamp, stamp)
    await rename(path.join(dir, 'daemon.1.log'), path.join(dir, 'daemon.2.log'))
    await rename(path.join(dir, 'daemon.log'), path.join(dir, 'daemon.1.log'))
    await writeFile(path.join(dir, 'daemon.log'), `${line(4, 'd-after-rotate')}\n`)
    await utimes(path.join(dir, 'daemon.log'), stamp, stamp)
    await writeFile(
      path.join(dir, 'agent-host.log'),
      `${line(5, 'a-new-file', 'info', 'agent-host')}\n`,
    )

    const followed: string[] = []
    const controller = new AbortController()
    const running = session.follow((text) => followed.push(text), controller.signal, 15)
    await vi.waitFor(() => expect(followed).toHaveLength(3), { timeout: 5_000 })

    await appendFile(path.join(dir, 'daemon.log'), `${line(6, 'd-live')}\n`)
    await vi.waitFor(() => expect(followed).toHaveLength(4), { timeout: 5_000 })

    controller.abort()
    await running
    await session.close()

    expect(messages(followed)).toEqual([
      'd-before-rotate',
      'd-after-rotate',
      'a-new-file',
      'd-live',
    ])
  })

  it('escapes control characters in followed records too', async () => {
    const dir = await folder({ 'daemon.log': `${line(1, 'init')}\n` })
    const session = await startLogFollow(dir, ALL)
    await appendFile(path.join(dir, 'daemon.log'), `${line(2, '\x1b]0;TITLE\x07hello\r\x08')}\n`)

    const followed: string[] = []
    const controller = new AbortController()
    const running = session.follow((text) => followed.push(text), controller.signal, 15)
    await vi.waitFor(() => expect(followed).toHaveLength(1), { timeout: 5_000 })
    controller.abort()
    await running

    expect(followed).toHaveLength(1)
    expect(followed[0]).toContain('\\x1b]0;TITLE\\x07hello\\r\\x08')
    expect(followed[0]).not.toContain('\x1b')
    expect(followed[0]).not.toContain('\x07')
  })

  it('closes handles cleanly when closed without calling follow', async () => {
    const dir = await folder({ 'daemon.log': `${line(1, 'only')}\n` })
    const session = await startLogFollow(dir, ALL)
    expect(messages(session.records)).toEqual(['only'])
    await session.close()
  })
})

describe('parseTime calendar validation', () => {
  const NOW = Date.UTC(2026, 5, 15, 12, 0, 0)

  it('rejects nonexistent calendar dates and invalid 24:00 times', () => {
    for (const invalid of [
      '2026-01-32',
      '2026-02-30',
      '2026-02-29',
      '1900-02-29',
      '2026-04-31',
      '2026-06-31',
      '2026-01-01 24:00',
      '2026-01-01 24:00:00',
      '2026-01-01T24:00:00Z',
      '2026-02-30T12:00:00Z',
      '2026/02/30',
      '02/30/2026',
      'Feb 30, 2026',
      '30 Feb 2026',
      'February 29, 2026',
    ]) {
      expect(parseTime(invalid, NOW), invalid).toBeNull()
    }
  })

  it('accepts valid spans, leap days, and timestamps', () => {
    expect(parseTime('30m', NOW)).toBe(NOW - 30 * 60_000)
    expect(parseTime('2h', NOW)).toBe(NOW - 2 * 3_600_000)
    expect(parseTime('1d', NOW)).toBe(NOW - 86_400_000)
    for (const valid of [
      '2024-02-29',
      '2000-02-29',
      '2026-02-28',
      '2026-02-28 23:59:59',
      '2026-02-28T23:59:59.123+08:00',
      '2026-02-28T00:00:00Z',
      '2026-02',
    ]) {
      expect(parseTime(valid, NOW), valid).not.toBeNull()
    }
  })
})

describe('log rendering escapes control characters', () => {
  const hasRawControlExceptTrailingNewline = (text: string): boolean => {
    const body = text.endsWith('\n') ? text.slice(0, -1) : text
    for (let i = 0; i < body.length; i++) {
      const code = body.charCodeAt(i)
      if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
    }
    return false
  }

  it('escapes ANSI, OSC, BEL, CR, BS, DEL, and C1 characters without modifying disk logs', async () => {
    const rawMsg =
      '\x1b[31mred\x1b[0m \x1b]8;;https://example.invalid\x07link\x1b]8;;\x07 \x1b]0;TITLE\x07 a\rb\bc\nd\x7fe\u009bf'
    const record = JSON.stringify({
      time: new Date(START).toISOString(),
      level: 'info',
      process: 'daemon',
      source: 's\x1b[1m',
      message: rawMsg,
      op: 'op\x07',
      data: { k: 'v\x7f\u009b' },
    })
    const dir = await folder({ 'daemon.log': `${record}\n` })
    const read = await readLogs(dir, ALL)
    expect(read).toHaveLength(1)
    expect(hasRawControlExceptTrailingNewline(read[0]!)).toBe(false)
    expect(read[0]).toContain('\\x1b[31m')
    expect(read[0]).toContain('\\x07')
    expect(read[0]).toContain('\\r')
    expect(read[0]).toContain('\\x08')
    expect(read[0]).toContain('\\n')
    expect(read[0]).toContain('\\x7f')
    expect(read[0]).toContain('\\x9b')
    // Disk log stays untouched.
    expect(await readFile(path.join(dir, 'daemon.log'), 'utf8')).toBe(`${record}\n`)
  })
})

describe('readLogs on unusable folder', () => {
  it('throws when the log folder path traverses a regular file instead of silently returning empty', async () => {
    const dir = await folder({ 'not-a-dir': 'x' })
    const badLogDir = path.join(dir, 'not-a-dir', 'logs')
    await expect(readLogs(badLogDir, ALL)).rejects.toThrow()
    await expect(startLogFollow(badLogDir, ALL)).rejects.toThrow()
  })

  it('still returns empty when the log folder does not exist yet', async () => {
    const dir = await folder({})
    expect(await readLogs(path.join(dir, 'missing-logs'), ALL)).toEqual([])
  })
})
