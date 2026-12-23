// @ts-check
// Downloads a file for the release run's tools, trying again when the server or the network fails
// for a moment. A client error, such as a 404, and a wrong SHA-256 are final and fail at once.

import { createHash } from 'node:crypto'
import { setTimeout as sleepFor } from 'node:timers/promises'

/** The number of tries in all. */
const TRIES = 4

/**
 * The wait a `Retry-After` header asks for, in milliseconds, or 0 without a usable one.
 * @param {string | null} header seconds, or an HTTP date
 */
function retryAfterMs(header) {
  if (!header) return 0
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  return ms > 0 ? ms : 0
}

/** What went wrong with a request; `fetch` itself only says that it failed. @param {any} error */
function reasonOf(error) {
  return error?.cause?.message || error?.cause?.code || error?.message || String(error)
}

/**
 * One try: the bytes, or why there are none and whether another try may help.
 * @param {string} url
 * @param {number} stallMs
 * @param {number} limitMs
 * @returns {Promise<Buffer | { reason: string, again: boolean, retryAfter: number }>}
 */
async function attempt(url, stallMs, limitMs) {
  const stop = new AbortController()
  const late = () => stop.abort(new Error(`nothing arrived for ${stallMs / 1000} s`))
  const stalled = setTimeout(late, stallMs)
  const over = () => stop.abort(new Error(`not done within ${limitMs / 1000} s`))
  const limit = setTimeout(over, limitMs)
  try {
    const response = await fetch(url, { signal: stop.signal })
    if (!response.ok) {
      await response.body?.cancel()
      return {
        reason: `HTTP ${response.status}`,
        again: response.status === 429 || response.status >= 500,
        retryAfter: retryAfterMs(response.headers.get('retry-after')),
      }
    }
    const chunks = []
    for await (const chunk of response.body ?? []) {
      stalled.refresh()
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  } catch (error) {
    return { reason: reasonOf(error), again: true, retryAfter: 0 }
  } finally {
    clearTimeout(stalled)
    clearTimeout(limit)
  }
}

/**
 * The bytes at `url`, refused unless they hash to `sha256` when it is given.
 *
 * @param {string} url
 * @param {{
 *   sha256?: string,
 *   waitMs?: number,
 *   retryAfterMostMs?: number,
 *   stallMs?: number,
 *   limitMs?: number,
 *   sleep?: (ms: number) => Promise<unknown>,
 * }} [options] `waitMs` is the wait after the first failure, and each later one is that much
 * longer; `retryAfterMostMs` the longest wait a server may ask for; `stallMs` how long a try goes
 * on without receiving anything, and `limitMs` how long it may take in all.
 */
export async function download(
  url,
  {
    sha256,
    waitMs = 3_000,
    retryAfterMostMs = 60_000,
    stallMs = 30_000,
    limitMs = 5 * 60_000,
    sleep = sleepFor,
  } = {},
) {
  for (let tried = 1; ; tried++) {
    const result = await attempt(url, stallMs, limitMs)
    if (Buffer.isBuffer(result)) {
      const actual = createHash('sha256').update(result).digest('hex')
      if (sha256 && actual !== sha256) {
        throw new Error(`${url}: SHA-256 ${actual}, expected ${sha256}`)
      }
      return result
    }
    if (!result.again || tried === TRIES) {
      throw new Error(`${url}: ${result.reason} after ${tried} ${tried === 1 ? 'try' : 'tries'}`)
    }
    const wait = Math.max(waitMs * tried, Math.min(result.retryAfter, retryAfterMostMs))
    console.warn(`${url}: ${result.reason}, trying again in ${wait / 1000} s`)
    await sleep(wait)
  }
}
