// Downloads a plugin's program: the release file its manifest names and no other, counted and
// hashed as it comes. What is on the disk before the hash fits is a file nothing opens.

import { createHash } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import type { ReleasedProgram } from '@shared/plugin-native'
import { downloadFailure } from '../download-failure'
import { LocalizedError } from '../localized-error'

/** Where GitHub sends the download of a release's file. */
const ASSET_HOSTS: ReadonlySet<string> = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const MAX_HOPS = 4
/** A download that brings nothing for this long has failed; a slow one takes the time it needs. */
const STALL_MS = 45_000

export interface DownloadOptions {
  fetch: typeof fetch
  signal?: AbortSignal
  stallMs?: number
}

function isAssetAddress(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    ASSET_HOSTS.has(url.hostname) &&
    url.port === '' &&
    url.username === '' &&
    url.password === ''
  )
}

/** Writes the program's file to `file`, which is gone again when anything about it is wrong. */
export async function downloadProgram(
  program: Pick<ReleasedProgram, 'url' | 'sha256' | 'size'>,
  file: string,
  options: DownloadOptions,
): Promise<void> {
  const stall = new AbortController()
  const { signal, stallMs = STALL_MS } = options
  let timer: ReturnType<typeof setTimeout> | undefined
  const moved = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => stall.abort(), stallMs)
  }
  const signals = AbortSignal.any([stall.signal, ...(signal ? [signal] : [])])
  let answer: Response | undefined
  try {
    moved()
    const response = await ask(program.url, options.fetch, signals)
    answer = response
    await receive(response, program, file, moved, signals)
  } catch (error) {
    await rm(file, { force: true }).catch(() => {})
    if (stall.signal.aborted) throw new LocalizedError({ key: 'plugins.program.stalled' })
    if (error instanceof LocalizedError) throw error
    const { message, log } = downloadFailure(error, program.url, answer)
    throw new LocalizedError(
      { key: 'plugins.program.unreachable', params: { reason: message } },
      { cause: error, logParams: { reason: log } },
    )
  } finally {
    clearTimeout(timer)
  }
}

async function ask(address: string, fetcher: typeof fetch, signal: AbortSignal): Promise<Response> {
  let url = new URL(address)
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const response = await fetcher(url.href, {
      signal,
      redirect: 'manual',
      headers: { accept: 'application/octet-stream', 'user-agent': 'Kettu' },
    })
    if (!REDIRECTS.has(response.status)) {
      if (response.ok && response.body) return response
      void response.body?.cancel().catch(() => {})
      throw new LocalizedError(
        response.status === 404
          ? { key: 'plugins.program.missing', params: { url: address } }
          : { key: 'plugins.program.status', params: { status: response.status } },
      )
    }
    void response.body?.cancel().catch(() => {})
    const next = URL.parse(response.headers.get('location') ?? '', url.href)
    if (!next || !isAssetAddress(next)) {
      // GitHub sends a renamed repository's addresses on to the new one, which nobody agreed to.
      throw new LocalizedError(
        next?.hostname === 'github.com'
          ? { key: 'plugins.program.moved' }
          : { key: 'plugins.program.elsewhere', params: { host: next?.hostname ?? '?' } },
      )
    }
    url = next
  }
  throw new LocalizedError({ key: 'plugins.program.elsewhere', params: { host: url.hostname } })
}

async function receive(
  response: Response,
  { sha256, size }: Pick<ReleasedProgram, 'sha256' | 'size'>,
  file: string,
  moved: () => void,
  signal: AbortSignal,
): Promise<void> {
  const wrong = (): LocalizedError => new LocalizedError({ key: 'plugins.program.mismatch' })
  const reader = response.body!.getReader()
  // Ends a read that waits, whatever the stream makes of the signal itself.
  const stop = (): void => void reader.cancel().catch(() => {})
  signal.addEventListener('abort', stop, { once: true })
  const handle = await open(file, 'wx', 0o600)
  try {
    const announced = response.headers.get('content-length')
    // An encoded answer announces the length of what is sent, not of the file.
    if (
      announced !== null &&
      !response.headers.get('content-encoding') &&
      Number(announced) !== size
    ) {
      throw wrong()
    }
    const hash = createHash('sha256')
    let got = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      moved()
      got += value.byteLength
      if (got > size) throw wrong()
      hash.update(value)
      await handle.writeFile(value)
    }
    if (got !== size || hash.digest('hex') !== sha256) throw wrong()
  } catch (error) {
    stop()
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
    await handle.close()
  }
}
