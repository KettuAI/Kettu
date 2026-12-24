// cue's public API (https://open.manus.ai/docs/v2): the key the user made there goes only to that
// host, in a header, and is never logged.

import { ExternalError, record, text, type Json } from '../types'

export const CUE_API = 'https://api.manus.ai'

const TIMEOUT_MS = 30_000

export interface CueApiOptions {
  key(): Promise<string | null>
  fetch: typeof globalThis.fetch
  /** Another address of the API, only for development and tests. */
  base?: string | null
}

export function cueError(status: number, body: Json): ExternalError {
  const error = record(body.error)
  const code = text(error.code)
  const message = text(error.message) ?? `cue answered with status ${status}`
  if (code === 'unauthenticated' || code === 'permission_denied' || status === 401) {
    return new ExternalError('signed_out', message)
  }
  if (code === 'rate_limited' || status === 429) return new ExternalError('rate_limited', message)
  if (code === 'not_found' || status === 404) return new ExternalError('not_found', message)
  if (code === 'internal' || code === 'unavailable' || status >= 500) {
    return new ExternalError('unreachable', message)
  }
  return new ExternalError('refused', message)
}

export class CueApi {
  constructor(private readonly options: CueApiOptions) {}

  get(method: string, query: Readonly<Record<string, string>> = {}): Promise<Json> {
    const search = new URLSearchParams(query).toString()
    return this.request(`${method}${search ? `?${search}` : ''}`, { method: 'GET' })
  }

  post(method: string, body: Json): Promise<Json> {
    return this.request(method, { method: 'POST', body: JSON.stringify(body) })
  }

  private async request(path: string, init: { method: string; body?: string }): Promise<Json> {
    const key = await this.options.key()
    if (!key) throw new ExternalError('signed_out', 'No API key is saved')
    let response: Response
    try {
      response = await this.options.fetch(`${this.options.base ?? CUE_API}/v2/${path}`, {
        ...init,
        // The key must not follow a redirect to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          'x-manus-api-key': key,
          accept: 'application/json',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
      })
    } catch (error) {
      throw new ExternalError('unreachable', (error as Error).message)
    }
    const body = record(await response.json().catch(() => null))
    if (!response.ok || body.ok === false) throw cueError(response.status, body)
    return body
  }
}
