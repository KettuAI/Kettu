// `kettu logs`: the records of the daemon's log folder, filtered and in time order, and with
// `--follow` the ones written after. The detailed records stay out; a problem report carries them.

import { createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { VERBOSE_PREFIX, type LogLevel } from '@shared/log/process-log'
import { LogTail } from './log-tail'
import { escapeControlChars } from './terminal-text'

export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error']

/** The processes that log into the daemon's folder: itself and the hosts it runs. */
export const LOG_PROCESSES: readonly string[] = [
  'daemon',
  'agent-host',
  'remote-host',
  'terminal-host',
  'plugin-host',
  'device-host',
]

export interface LogFilter {
  process: string | null
  /** This level and above. */
  level: LogLevel | null
  op: string | null
  since: number | null
  until: number | null
}

interface LogRecord {
  time: string
  at: number
  level: LogLevel
  process: string
  source: string
  message: string
  op?: string
  data?: unknown
}

const ROTATED = /^(.+?)(?:\.(\d+))?\.log$/
const AGO = /^(\d+)(s|m|h|d)$/
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
const FOLLOW_MS = 1000
const READ_BYTES = 256 * 1024

const MONTH_INDEX: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

const YMD_DATE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?=$|[T\s])/i
const MDY_DATE = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?=$|[T\s])/i
const MONTH_DAY_YEAR =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i
const DAY_MONTH_YEAR =
  /\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?),?\s+(\d{4})\b/i
const CLOCK_TIME =
  /(?:^|[T\s])(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?=$|\s|Z|[+-]\d{2}|(?:\s*[AP]M))/i

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

function hasInvalidDateOrTime(text: string): boolean {
  const ymd = YMD_DATE.exec(text)
  if (ymd && !isValidCalendarDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]))) return true
  const mdy = MDY_DATE.exec(text)
  if (mdy && !isValidCalendarDate(Number(mdy[3]), Number(mdy[1]), Number(mdy[2]))) return true
  const monDayYear = MONTH_DAY_YEAR.exec(text)
  if (monDayYear) {
    const month = MONTH_INDEX[monDayYear[1]!.slice(0, 3).toLowerCase()]!
    if (!isValidCalendarDate(Number(monDayYear[3]), month, Number(monDayYear[2]))) return true
  }
  const dayMonYear = DAY_MONTH_YEAR.exec(text)
  if (dayMonYear) {
    const month = MONTH_INDEX[dayMonYear[2]!.slice(0, 3).toLowerCase()]!
    if (!isValidCalendarDate(Number(dayMonYear[3]), month, Number(dayMonYear[1]))) return true
  }
  const clock = CLOCK_TIME.exec(text)
  if (clock) {
    const hour = Number(clock[1])
    const minute = Number(clock[2])
    const second = clock[3] !== undefined ? Number(clock[3]) : 0
    if (hour > 23 || minute > 59 || second > 59) return true
  }
  return false
}

/** A time on the command line: a span ago, such as 30m, 2h or 1d, or a date and time. */
export function parseTime(value: string, now: number): number | null {
  const trimmed = value.trim()
  const ago = AGO.exec(trimmed)
  if (ago) return now - Number(ago[1]) * UNIT_MS[ago[2] as keyof typeof UNIT_MS]
  if (hasInvalidDateOrTime(trimmed)) return null
  const at = Date.parse(trimmed)
  return Number.isFinite(at) ? at : null
}

function parseRecord(line: string): LogRecord | null {
  if (!line.startsWith('{')) return null
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const at = typeof record.time === 'string' ? Date.parse(record.time) : NaN
  if (!Number.isFinite(at) || !LOG_LEVELS.includes(record.level as LogLevel)) return null
  if (typeof record.message !== 'string') return null
  return {
    time: record.time as string,
    at,
    level: record.level as LogLevel,
    process: typeof record.process === 'string' ? record.process : '',
    source: typeof record.source === 'string' ? record.source : '',
    message: record.message,
    ...(typeof record.op === 'string' ? { op: record.op } : {}),
    ...(record.data !== undefined ? { data: record.data } : {}),
  }
}

function matches(record: LogRecord, filter: LogFilter): boolean {
  if (filter.process !== null && record.process !== filter.process) return false
  if (filter.level !== null) {
    if (LOG_LEVELS.indexOf(record.level) < LOG_LEVELS.indexOf(filter.level)) return false
  }
  if (filter.op !== null && record.op !== filter.op) return false
  if (filter.since !== null && record.at < filter.since) return false
  if (filter.until !== null && record.at > filter.until) return false
  return true
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** One record on one line, in local time, with control characters visibly escaped. */
export function formatRecord(record: LogRecord): string {
  const date = new Date(record.at)
  const time =
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    pad(date.getMilliseconds(), 3)
  const op = record.op ? ` [${escapeControlChars(record.op)}]` : ''
  const data =
    record.data === undefined ? '' : ` ${escapeControlChars(JSON.stringify(record.data))}`
  // Joined, since a concatenated string keeps each of its parts in memory.
  return [
    `${time} ${record.level.toUpperCase().padEnd(5)} ${escapeControlChars(record.process)} ${escapeControlChars(record.source)}: `,
    escapeControlChars(record.message),
    `${op}${data}\n`,
  ].join('')
}

interface LogFile {
  name: string
  index: number
  file: string
}

/** The process logs, each name's rotations oldest first. */
async function logFiles(dir: string): Promise<LogFile[]> {
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const files: LogFile[] = []
  for (const name of names) {
    if (name.startsWith(VERBOSE_PREFIX)) continue
    const match = ROTATED.exec(name)
    if (!match) continue
    files.push({ name: match[1]!, index: Number(match[2] ?? 0), file: path.join(dir, name) })
  }
  return files.sort((a, b) => a.name.localeCompare(b.name) || b.index - a.index)
}

/** The file's lines, a piece of it at a time; one that cannot be read has none. */
async function* linesOf(file: string): AsyncGenerator<string[]> {
  let rest = ''
  try {
    const pieces = createReadStream(file, { encoding: 'utf8', highWaterMark: READ_BYTES })
    for await (const piece of pieces as AsyncIterable<string>) {
      // Not node:readline, which also ends a line at U+2028, as a message may hold.
      const lines = (rest + piece).split('\n')
      rest = lines.pop()!
      yield lines
    }
  } catch {
    // Rotated away meanwhile, or not readable.
  }
  if (rest !== '') yield [rest]
}

/** Every record of the folder the filter keeps, oldest first. */
export async function readLogs(dir: string, filter: LogFilter): Promise<string[]> {
  const kept: { at: number; line: string }[] = []
  for (const { file } of await logFiles(dir)) {
    for await (const lines of linesOf(file)) {
      for (const line of lines) {
        const record = parseRecord(line)
        if (!record || !matches(record, filter)) continue
        kept.push({ at: record.at, line: formatRecord(record) })
      }
    }
  }
  // Stable, so records of the same millisecond keep the order they were written in.
  return kept.sort((a, b) => a.at - b.at).map(({ line }) => line)
}

/** What to say when the filter names a process and keeps none of its records, or null. */
export function noRecordsText(filter: LogFilter): string | null {
  if (filter.process === null) return null
  const { level, op, since, until } = filter
  const narrowed = [level, op, since, until].some((value) => value !== null)
  return `No records from ${filter.process}${narrowed ? ' match the other options' : ''}.`
}

export interface LogFollow {
  /** Existing records matching the filter, oldest first. */
  records: string[]
  /** Continues showing records written after `records` were read, until `signal` aborts. */
  follow(write: (text: string) => void, signal: AbortSignal, pollMs?: number): Promise<void>
  /** Closes any open handles if `follow` is not called or exits early. */
  close(): Promise<void>
}

function logRotations(files: readonly LogFile[]): Map<string, number> {
  const rotations = new Map<string, number>()
  for (const { name, index } of files) {
    rotations.set(name, Math.max(index, rotations.get(name) ?? 0))
  }
  return rotations
}

async function closeTails(tails: Map<string, LogTail>): Promise<void> {
  const open = [...tails.values()]
  tails.clear()
  for (const tail of open) await tail.close()
}

async function runFollowLoop(
  dir: string,
  filter: LogFilter,
  write: (text: string) => void,
  signal: AbortSignal,
  pollMs: number,
  tails: Map<string, LogTail>,
  seeded: boolean,
): Promise<void> {
  const discover = async (skipExisting: boolean): Promise<Map<string, number>> => {
    const rotations = logRotations(await logFiles(dir))
    for (const name of rotations.keys()) {
      if (tails.has(name)) continue
      // Any log name absent during the initial scan appeared afterwards, so read all of its files.
      const tail = new LogTail(
        (index) => path.join(dir, `${name}${index ? `.${index}` : ''}.log`),
        seeded ? 0n : undefined,
      )
      if (skipExisting) await tail.start()
      tails.set(name, tail)
    }
    return rotations
  }
  const drainOnce = async (): Promise<boolean> => {
    let hasMore = false
    const batch: { at: number; line: string }[] = []
    for (const [name, rotations] of await discover(false)) {
      if (signal.aborted) return false
      const more = await tails.get(name)!.readBatch(
        rotations,
        (line) => {
          const record = parseRecord(line)
          if (record && matches(record, filter)) {
            batch.push({ at: record.at, line: formatRecord(record) })
          }
        },
        { signal },
      )
      if (more) hasMore = true
    }
    if (signal.aborted) return false
    batch.sort((a, b) => a.at - b.at)
    for (const { line } of batch) {
      if (signal.aborted) return false
      write(line)
    }
    return hasMore
  }
  let wake: (() => void) | null = null
  const onAbort = (): void => {
    wake?.()
  }
  const wait = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = null
        resolve()
      }, ms)
      wake = () => {
        clearTimeout(timer)
        wake = null
        resolve()
      }
    })
  const drainBacklog = async (): Promise<void> => {
    while (!signal.aborted && (await drainOnce())) {
      // Yield between bounded batches so abort signals and stdout output progress immediately.
      await wait(0)
    }
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    if (signal.aborted) return
    if (seeded) {
      // Drain immediately to emit anything written while the initial records were printed.
      await drainBacklog()
    } else {
      await discover(true)
    }
    while (!signal.aborted) {
      await wait(pollMs)
      if (signal.aborted) return
      await drainBacklog()
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    await closeTails(tails)
  }
}

/**
 * Reads all existing matching records while opening each log's tail at the exact position read,
 * so following afterwards neither skips nor repeats records written during printing or rotation.
 */
export async function startLogFollow(dir: string, filter: LogFilter): Promise<LogFollow> {
  const tails = new Map<string, LogTail>()
  const kept: { at: number; line: string }[] = []
  try {
    const rotations = logRotations(await logFiles(dir))
    for (const [name, maxIndex] of rotations) {
      const tail = new LogTail((index) => path.join(dir, `${name}${index ? `.${index}` : ''}.log`))
      tails.set(name, tail)
      await tail.readAll(maxIndex, (line) => {
        const record = parseRecord(line)
        if (!record || !matches(record, filter)) return
        kept.push({ at: record.at, line: formatRecord(record) })
      })
    }
  } catch (error) {
    await closeTails(tails)
    throw error
  }
  const records = kept.sort((a, b) => a.at - b.at).map(({ line }) => line)
  return {
    records,
    follow: (write, signal, pollMs = FOLLOW_MS) =>
      runFollowLoop(dir, filter, write, signal, pollMs, tails, true),
    close: () => closeTails(tails),
  }
}

/** Shows the records written from now on, until `signal` aborts. */
export async function followLogs(
  dir: string,
  filter: LogFilter,
  write: (text: string) => void,
  signal: AbortSignal,
  pollMs = FOLLOW_MS,
): Promise<void> {
  if (signal.aborted) return
  await runFollowLoop(dir, filter, write, signal, pollMs, new Map(), false)
}
