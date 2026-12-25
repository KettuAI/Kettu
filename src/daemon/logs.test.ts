import { getEventListeners } from 'node:events'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { followLogs, readLogs, type LogFilter } from './logs'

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
})
