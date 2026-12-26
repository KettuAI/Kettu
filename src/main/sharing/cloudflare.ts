// Cloudflare as a target: each page is a Worker of its own with Workers Static Assets, its files
// uploaded through Cloudflare's REST API with the user's API token and served on the account's
// workers.dev subdomain.

import { createHash, randomBytes } from 'node:crypto'
import { artifactFileType } from '@shared/artifact-files'
import { CLOUDFLARE_ACCOUNT_ID, type CloudflareAccountChoice } from '@shared/sharing'
import { createLogger } from '../log'
import { headersFile } from './page'
import {
  PublishRollbackError,
  SharingError,
  type PageFile,
  type Published,
  type SharingProvider,
} from './provider'
import { CLOUDFLARE_WORKER } from './store'

const log = createLogger('sharing')

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'

const MIB = 1024 * 1024
const UPLOAD_EXTRA_MS_PER_MIB = 15_000

/** Default timeout for Cloudflare REST API metadata and control calls. */
export const CLOUDFLARE_TIMEOUT_MS = 30_000
/** Base timeout for Cloudflare Worker script writes and asset bucket uploads. */
export const CLOUDFLARE_UPLOAD_TIMEOUT_MS = 120_000
/** Upper cap for size-scaled Cloudflare asset bucket uploads. */
export const CLOUDFLARE_UPLOAD_MAX_TIMEOUT_MS = 10 * 60_000

/** Scales an upload timeout by payload size so large buckets are not cut off prematurely. */
export function cloudflareUploadTimeoutMs(
  bytes: number,
  baseMs = CLOUDFLARE_UPLOAD_TIMEOUT_MS,
): number {
  if (bytes <= 0) return baseMs
  const extra = Math.floor(bytes / MIB) * UPLOAD_EXTRA_MS_PER_MIB
  return Math.min(Math.max(baseMs, CLOUDFLARE_UPLOAD_MAX_TIMEOUT_MS), baseMs + extra)
}

/** The runtime behavior the Worker targets; its one-line module needs nothing newer. */
export const COMPATIBILITY_DATE = '2026-10-01'

/** Hands every request to the assets, so the upload never relies on an assets-only Worker. */
export const WORKER_MODULE =
  'export default { fetch: (request, env) => env.ASSETS.fetch(request) }\n'

/** A DNS label, as a workers.dev subdomain must be. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** Files Workers Static Assets reads as its settings, which a page's own files must not be. */
const SETTINGS_FILES: ReadonlySet<string> = new Set(['_headers', '_redirects'])

/** Errors that mean the token is invalid, expired, or has no access to the account. */
const AUTH_CODES = new Set([1000, 9106, 9109, 10000])
const NOT_FOUND = 10007
const TOO_MANY_WORKERS = 10037

export type Fetch = (url: string, init: RequestInit) => Promise<Response>

export interface CloudflareRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface CloudflareDeps {
  accountId: string
  /** The account's workers.dev subdomain. */
  subdomain: string
  token: string
  fetch: Fetch
  random?: (size: number) => Buffer
  /** Timeout for regular Cloudflare API requests; defaults to `CLOUDFLARE_TIMEOUT_MS`. */
  timeoutMs?: number
  /** Base timeout for asset uploads and script writes; defaults to `CLOUDFLARE_UPLOAD_TIMEOUT_MS`. */
  uploadTimeoutMs?: number
  /** Optional external cancellation signal forwarded to all requests. */
  signal?: AbortSignal
}

interface Envelope<T> {
  success?: unknown
  errors?: unknown
  result?: T
  result_info?: { total_pages?: unknown; total_count?: unknown } | null
}

interface Asset {
  path: string
  base64: string
  size: number
  type: string
  hash: string
}

/** `ob-` and 16 random base32 characters, never derived from the artifact. */
export function workerName(random: (size: number) => Buffer = randomBytes): string {
  let name = 'ob-'
  let value = 0
  let bits = 0
  for (const byte of random(10)) {
    value = ((value << 8) | byte) & 0xfff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      name += BASE32[(value >> bits) & 31]
    }
  }
  return name
}

/** A manifest's hash, as Cloudflare's direct upload makes it: of the base64 and the extension. */
export function assetHash(base64: string, extension: string): string {
  return createHash('sha256')
    .update(base64 + extension)
    .digest('hex')
    .slice(0, 32)
}

function asset(path: string, bytes: Uint8Array, type: string): Asset {
  const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  const extension = /\.([^./]+)$/.exec(path)?.[1] ?? ''
  return { path, base64, size: bytes.length, type, hash: assetHash(base64, extension) }
}

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

function errorOf(status: number, body: Envelope<unknown> | null): SharingError {
  const errors = Array.isArray(body?.errors) ? (body.errors as unknown[]) : []
  const codes: number[] = []
  const messages: string[] = []
  for (const error of errors) {
    if (typeof error !== 'object' || error === null) continue
    const { code, message } = error as Record<string, unknown>
    if (typeof code === 'number') codes.push(code)
    if (typeof message === 'string' && message) messages.push(message)
  }
  const detail = messages.length > 0 ? messages.join('; ') : null
  const message = `Cloudflare answered ${status}${detail ? `: ${detail}` : ''}`
  if (codes.includes(TOO_MANY_WORKERS)) return new SharingError('worker_limit', message, detail)
  if (status === 401 || status === 403 || codes.some((code) => AUTH_CODES.has(code))) {
    return new SharingError('invalid_token', message, detail)
  }
  if (status === 404 || codes.includes(NOT_FOUND)) {
    return new SharingError('not_found', message, detail)
  }
  return new SharingError('failed', message, detail)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message || error.name : String(error)
}

async function send<T>(
  fetch: Fetch,
  token: string,
  path: string,
  init: RequestInit,
  options?: CloudflareRequestOptions,
): Promise<Envelope<T>> {
  const timeoutMs = options?.timeoutMs ?? CLOUDFLARE_TIMEOUT_MS
  const callerSignals = [options?.signal, init.signal].filter(
    (signal): signal is AbortSignal => signal != null,
  )
  for (const signal of callerSignals) {
    if (signal.aborted) {
      throw new SharingError(
        'network',
        `Could not reach Cloudflare: ${errorText(signal.reason ?? new Error('request aborted'))}`,
      )
    }
  }
  const controller = new AbortController()
  let timedOut = false
  const listeners: Array<{ signal: AbortSignal; onAbort: () => void }> = []
  for (const signal of callerSignals) {
    const onAbort = (): void => {
      controller.abort(signal.reason ?? new Error('request aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    listeners.push({ signal, onAbort })
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`request timed out after ${timeoutMs} ms`))
  }, timeoutMs)
  timer.unref?.()

  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(controller.signal.reason ?? new Error('request aborted')),
      { once: true },
    )
  })
  aborted.catch(() => {})

  try {
    let response: Response
    try {
      response = await Promise.race([
        fetch(`${CLOUDFLARE_API}${path}`, {
          ...init,
          signal: controller.signal,
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            Authorization: `Bearer ${token}`,
          },
        }),
        aborted,
      ])
    } catch (error) {
      if (timedOut) {
        throw new SharingError('network', 'Could not reach Cloudflare: request timed out')
      }
      throw new SharingError('network', `Could not reach Cloudflare: ${errorText(error)}`)
    }
    let body: Envelope<T> | null
    try {
      body = (await Promise.race([response.json(), aborted])) as Envelope<T>
    } catch (error) {
      if (timedOut) {
        void response.body?.cancel().catch(() => {})
        throw new SharingError('network', 'Could not reach Cloudflare: request timed out')
      }
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => {})
        throw new SharingError('network', `Could not reach Cloudflare: ${errorText(error)}`)
      }
      body = null
    }
    if (!response.ok || body === null || body.success !== true) throw errorOf(response.status, body)
    return body
  } finally {
    clearTimeout(timer)
    for (const { signal, onAbort } of listeners) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

/** Cloudflare's answer to one call, or the error it stands for. */
async function call<T>(
  fetch: Fetch,
  token: string,
  path: string,
  init: RequestInit,
  options?: CloudflareRequestOptions,
): Promise<T> {
  const { result } = await send<T>(fetch, token, path, init, options)
  if (result === undefined || result === null) {
    throw new SharingError('failed', `Cloudflare answered ${path} without a result`)
  }
  return result
}

const ACCOUNTS_PER_PAGE = 50
const MAX_ACCOUNT_PAGES = 20

export interface ListedAccount {
  id: string
  name: string
}

/** A page's accounts, how many entries it held, and every account Cloudflare says the token reaches. */
async function accountPage(
  fetch: Fetch,
  token: string,
  page: number,
  options?: CloudflareRequestOptions,
): Promise<{ accounts: ListedAccount[]; count: number; total: number | null }> {
  const params = new URLSearchParams({ per_page: String(ACCOUNTS_PER_PAGE), page: String(page) })
  const { result, result_info } = await send<unknown>(
    fetch,
    token,
    `/accounts?${params}`,
    { method: 'GET' },
    options,
  )
  if (!Array.isArray(result)) {
    throw new SharingError('failed', 'Cloudflare answered with no list of accounts')
  }
  const accounts: ListedAccount[] = []
  let skipped = 0
  for (const entry of result) {
    if (typeof entry !== 'object' || entry === null) {
      skipped++
      continue
    }
    const { id, name } = entry as Record<string, unknown>
    // An account without a usable id or name cannot be published to, so it is left out.
    if (typeof id !== 'string' || !CLOUDFLARE_ACCOUNT_ID.test(id) || typeof name !== 'string') {
      skipped++
      continue
    }
    accounts.push({ id, name })
  }
  if (skipped > 0)
    log.warn(`Left out ${skipped} account(s) Cloudflare listed without an id or name`)
  const total = result_info?.total_count
  return { accounts, count: result.length, total: typeof total === 'number' ? total : null }
}

/** Every account the token can reach, at most 1,000, in Cloudflare's order. */
export async function listAccounts(
  fetch: Fetch,
  token: string,
  options?: CloudflareRequestOptions,
): Promise<ListedAccount[]> {
  const accounts: ListedAccount[] = []
  let seen = 0
  for (let page = 1; page <= MAX_ACCOUNT_PAGES; page++) {
    const found = await accountPage(fetch, token, page, options)
    accounts.push(...found.accounts)
    seen += found.count
    if (found.count < ACCOUNTS_PER_PAGE) return accounts
    if (found.total !== null && seen >= found.total) return accounts
  }
  throw new SharingError('failed', `Cloudflare listed more than 1,000 accounts for this token.`)
}

/**
 * The account's workers.dev subdomain, or null when it has none. A refusal is `invalid_token`, as
 * every call here is; a value that is no DNS label fails rather than name a page's URL.
 */
export async function accountSubdomain(
  fetch: Fetch,
  token: string,
  accountId: string,
  options?: CloudflareRequestOptions,
): Promise<string | null> {
  let found: { subdomain?: unknown }
  try {
    found = await call(
      fetch,
      token,
      `/accounts/${accountId}/workers/subdomain`,
      { method: 'GET' },
      options,
    )
  } catch (error) {
    if (error instanceof SharingError && error.failure === 'not_found') return null
    throw error
  }
  const { subdomain } = found
  if (typeof subdomain !== 'string' || subdomain === '') return null
  if (!LABEL.test(subdomain)) {
    throw new SharingError(
      'failed',
      `Cloudflare named a subdomain that is no DNS label: ${subdomain}`,
    )
  }
  return subdomain
}

/** How many accounts are asked about at once; Cloudflare's API allows more, this keeps it polite. */
const ACCOUNT_CONCURRENCY = 4

/**
 * The accounts a token can publish to, with their subdomains. An account that refuses the token is
 * left out, since some accounts allow a token and others do not; any other failure fails the whole
 * lookup, because the list would be missing accounts without saying so.
 */
export async function findAccounts(
  fetch: Fetch,
  token: string,
  options?: CloudflareRequestOptions,
): Promise<CloudflareAccountChoice[]> {
  const accounts = await listAccounts(fetch, token, options)
  const found: CloudflareAccountChoice[] = []
  let next = 0
  let failure: unknown = null
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(options?.signal?.reason)
  if (options?.signal) {
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  }
  const workerOptions: CloudflareRequestOptions = {
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    signal: controller.signal,
  }
  const worker = async (): Promise<void> => {
    while (failure === null && next < accounts.length) {
      const account = accounts[next++]!
      try {
        const subdomain = await accountSubdomain(fetch, token, account.id, workerOptions)
        found.push({ id: account.id, name: account.name, subdomain })
      } catch (error) {
        if (error instanceof SharingError && error.failure === 'invalid_token') continue
        if (failure === null) {
          failure = error
          controller.abort(error)
        }
      }
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(ACCOUNT_CONCURRENCY, accounts.length) }, worker),
    )
  } finally {
    options?.signal?.removeEventListener('abort', onAbort)
  }
  if (failure) throw failure
  return found.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
}

export interface CloudflarePublishOptions {
  /** Reuse a previously allocated Worker name instead of drawing a fresh random one. */
  worker?: string
  /** True when `worker` may already exist remotely from an earlier incomplete publish. */
  reused?: boolean
  /** Called right before the mutating script PUT is sent so the caller can persist `worker`. */
  onBeforeScriptWrite?(worker: string): Promise<void> | void
  /** Called when publish fails and the Worker is confirmed not to exist remotely. */
  onConfirmedAbsent?(worker: string): void
}

export class Cloudflare implements SharingProvider {
  private readonly scripts: string

  constructor(private readonly deps: CloudflareDeps) {
    this.scripts = `/accounts/${deps.accountId}/workers/scripts`
  }

  publish(files: readonly PageFile[], headers: Record<string, string>): Promise<Published> {
    return this.publishWorker(files, headers)
  }

  async publishWorker(
    files: readonly PageFile[],
    headers: Record<string, string>,
    options?: CloudflarePublishOptions,
  ): Promise<Published> {
    const worker = options?.worker ?? workerName(this.deps.random)
    if (!CLOUDFLARE_WORKER.test(worker)) {
      throw new SharingError('failed', 'Not a Cloudflare Worker name.')
    }
    const reused = options?.reused === true
    let scriptWriteAttempted = false
    let scriptDeployed = false
    try {
      await this.deploy(worker, files, headers, async () => {
        await options?.onBeforeScriptWrite?.(worker)
        scriptWriteAttempted = true
      })
      scriptDeployed = true
      await this.call(
        `${this.scripts}/${worker}/subdomain`,
        json('POST', { enabled: true, previews_enabled: false }),
      )
    } catch (error) {
      const definitePreCreateFailure =
        !reused &&
        !scriptDeployed &&
        (!scriptWriteAttempted ||
          (error instanceof SharingError &&
            (error.failure === 'worker_limit' || error.failure === 'invalid_token')))
      if (definitePreCreateFailure) {
        options?.onConfirmedAbsent?.(worker)
        throw error
      }
      // A Worker script may now exist remotely; delete it and surface rollback failures so the
      // caller can keep tracking the Worker for retry or later cleanup.
      try {
        await this.unpublish(worker)
      } catch (rollbackError) {
        throw new PublishRollbackError(worker, error, rollbackError)
      }
      options?.onConfirmedAbsent?.(worker)
      throw error
    }
    // A Worker has no levels: whoever has its address opens it.
    return {
      url: `https://${worker}.${this.deps.subdomain}.workers.dev/`,
      ref: worker,
      access: 'public',
      code: null,
    }
  }

  update(ref: string, files: readonly PageFile[], headers: Record<string, string>): Promise<void> {
    return this.deploy(ref, files, headers)
  }

  async unpublish(ref: string): Promise<void> {
    try {
      await send(
        this.deps.fetch,
        this.deps.token,
        `${this.scripts}/${ref}`,
        { method: 'DELETE' },
        this.requestOptions(),
      )
    } catch (error) {
      if (error instanceof SharingError && error.failure === 'not_found') return
      throw error
    }
  }

  async existing(refs: readonly string[]): Promise<Set<string>> {
    const listed = await send<{ id?: unknown }[]>(
      this.deps.fetch,
      this.deps.token,
      this.scripts,
      { method: 'GET' },
      this.requestOptions(),
    )
    const pages = listed.result_info?.total_pages
    // A page of the list would miss Workers that are there.
    if (!Array.isArray(listed.result) || (typeof pages === 'number' && pages > 1)) {
      throw new SharingError('failed', 'Cloudflare listed the Workers in a form not understood')
    }
    const names = new Set(listed.result.map((script) => script?.id))
    return new Set(refs.filter((ref) => names.has(ref)))
  }

  /**
   * The page as the Worker's assets: an upload session for the manifest, the files it asks for,
   * then the script with the assets' completion token and the headers.
   */
  private async deploy(
    worker: string,
    files: readonly PageFile[],
    headers: Record<string, string>,
    onBeforeScriptWrite?: () => Promise<void> | void,
  ) {
    const settings = files.find((file) => SETTINGS_FILES.has(file.path))
    if (settings) {
      throw new SharingError(
        'failed',
        `The artifact has a file named ${settings.path}, which Cloudflare reads as its settings. ` +
          'Rename it to publish the artifact.',
      )
    }
    const headersText = headersFile(headers)
    const assets = [
      ...files.map((file) => asset(`/${file.path}`, file.bytes, artifactFileType(file.path))),
      asset('/_headers', Buffer.from(headersText, 'utf8'), 'text/plain; charset=utf-8'),
    ]
    const manifest = Object.fromEntries(assets.map((a) => [a.path, { hash: a.hash, size: a.size }]))
    const upload = await this.call<{ jwt?: unknown; buckets?: unknown }>(
      `${this.scripts}/${worker}/assets-upload-session`,
      json('POST', { manifest }),
    )
    if (typeof upload.jwt !== 'string') {
      throw new SharingError('failed', 'Cloudflare opened no upload session')
    }
    const buckets = Array.isArray(upload.buckets) ? (upload.buckets as unknown[]) : []
    // With nothing left to upload, the session's token is the completion token already.
    let completion: string | null = buckets.length === 0 ? upload.jwt : null
    for (const bucket of buckets) {
      let bucketBytes = 0
      const form = new FormData()
      for (const hash of Array.isArray(bucket) ? bucket : []) {
        const file = assets.find((a) => a.hash === hash)
        if (!file)
          throw new SharingError('failed', `Cloudflare asked for a file not in the manifest`)
        bucketBytes += file.base64.length
        form.append(file.hash, new Blob([file.base64], { type: file.type }), file.hash)
      }
      // Only the answer to the last bucket carries the completion token.
      const { result } = await send<{ jwt?: unknown } | null>(
        this.deps.fetch,
        upload.jwt,
        `/accounts/${this.deps.accountId}/workers/assets/upload?base64=true`,
        { method: 'POST', body: form },
        this.requestOptions(cloudflareUploadTimeoutMs(bucketBytes, this.deps.uploadTimeoutMs)),
      )
      if (typeof result?.jwt === 'string') completion = result.jwt
    }
    if (!completion) throw new SharingError('failed', 'Cloudflare did not finish the upload')
    const metadata = {
      main_module: 'index.js',
      compatibility_date: COMPATIBILITY_DATE,
      bindings: [{ name: 'ASSETS', type: 'assets' }],
      assets: { jwt: completion, config: { _headers: headersText } },
    }
    const form = new FormData()
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }))
    form.append(
      'index.js',
      new Blob([WORKER_MODULE], { type: 'application/javascript+module' }),
      'index.js',
    )
    await onBeforeScriptWrite?.()
    await this.call(
      `${this.scripts}/${worker}`,
      { method: 'PUT', body: form },
      this.deps.uploadTimeoutMs ?? CLOUDFLARE_UPLOAD_TIMEOUT_MS,
    )
  }

  private requestOptions(timeoutMs?: number): CloudflareRequestOptions {
    return {
      timeoutMs: timeoutMs ?? this.deps.timeoutMs ?? CLOUDFLARE_TIMEOUT_MS,
      ...(this.deps.signal ? { signal: this.deps.signal } : {}),
    }
  }

  private call<T>(path: string, init: RequestInit, timeoutMs?: number): Promise<T> {
    return call<T>(this.deps.fetch, this.deps.token, path, init, this.requestOptions(timeoutMs))
  }
}
