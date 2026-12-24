// Which way a request took, kept beside its error or its answer, so that a failure can be told in
// words without the caller having to work out the proxy again.

import { redactProxyUrl } from './proxy-resolve'

export interface RequestRoute {
  /** The host asked, which after a redirect is not the one the caller named. */
  host: string
  /** The proxy's host and port, never its sign-in; null for a request without one. */
  proxy: string | null
}

const routes = new WeakMap<object, RequestRoute>()

/** Notes the way of a request on what came of it. */
export function noteRoute<T>(outcome: T, url: URL, proxyUrl: string | null): T {
  if (typeof outcome === 'object' && outcome !== null) {
    const proxy = proxyUrl === null ? null : redactProxyUrl(proxyUrl).replace(/^[^/]*\/\//, '')
    routes.set(outcome, { host: url.host, proxy })
  }
  return outcome
}

/** Notes the way of a request on its answer, or on the error it fails with. */
export async function onRoute(
  request: Promise<Response>,
  url: URL,
  proxyUrl: string | null,
): Promise<Response> {
  try {
    return noteRoute(await request, url, proxyUrl)
  } catch (error) {
    throw noteRoute(error, url, proxyUrl)
  }
}

export function routeOf(outcome: unknown): RequestRoute | undefined {
  return typeof outcome === 'object' && outcome !== null ? routes.get(outcome) : undefined
}
