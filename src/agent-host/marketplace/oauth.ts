// Signing in to a remote MCP server: asking it whether it needs a sign-in at all, the browser flow
// through the MCP SDK's client auth (discovery, dynamic registration, PKCE and the code exchange,
// back on a loopback port of its own), the device flow of an app Kettu registered with a service
// that registers no clients, and renewing a token. What it yields is kept by main, encrypted, as
// an opaque text only the agent host reads.

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import { addLogSecret } from '@shared/log/process-log'
import type { McpOAuth } from '@shared/marketplace'
import { hostFetch } from '../network'
import { renderOAuthLanding, type OAuthLandingKind } from './oauth-landing'
import { LocalizedError } from '../localized-error'
import {
  assertMcpUrl,
  createGuardedOAuthFetch,
  isPrivateDnsError,
  McpEndpointError,
  parseMcpUrl,
  REDIRECT_STATUSES,
} from './mcp-fetch'

/** A sign-in as main keeps it, by server id. */
export interface SignIn {
  v: 1
  /** The server address it belongs to; a server that moved needs a new one. */
  url: string
  /** When the agent host last changed it, so an older copy from main never replaces it. */
  savedAt: number
  /** `open`: the server needs no sign-in; agents reach it directly. */
  kind: 'open' | 'browser' | 'device'
  account: string | null
  /** Why it needs signing in again: its token was refused and could not be renewed. */
  reconnect?: string
  /** The authorization server that issued the tokens. */
  issuer?: string
  /** The RFC 8707 resource the tokens are for. */
  resource?: string
  client?: { client_id: string; client_secret?: string }
  tokens?: { access: string; refresh?: string; expiresAt?: number; type: string; scope?: string }
}

// The OAuth App Kettu registered with each service that registers no clients itself. Device flow
// clients are public: the id is no secret.
const DEVICE_CLIENTS: Readonly<Record<string, string>> = {
  'https://github.com/login/oauth': 'Ov23liLvsqnYGSdgcs3U',
}
// The servers that sign in with that app, by host. Only these: the app's token is good for the
// whole service, so a server that merely names the service as its authorization server never
// gets one.
export const DEVICE_HOSTS: ReadonlySet<string> = new Set(['api.githubcopilot.com'])
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const PROTOCOL_VERSION = '2025-06-18'
export const LOGIN_MS = 5 * 60_000
const REQUEST_MS = 15_000
const MAX_TEXT = 256 * 1024

type Fetch = typeof fetch

function loadAuth() {
  return Promise.all([
    import('@modelcontextprotocol/sdk/client/auth.js'),
    import('@modelcontextprotocol/sdk/shared/auth-utils.js'),
  ]).then(([auth, utils]) => ({ ...auth, ...utils }))
}

/** A fetch whose requests give up after a while, for the sign-in's own requests. */
export function timedFetch(fetcher: Fetch = hostFetch, ms = REQUEST_MS): Fetch {
  return ((input: Parameters<Fetch>[0], init?: RequestInit) =>
    fetcher(input, {
      ...init,
      signal: init?.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(ms)])
        : AbortSignal.timeout(ms),
    })) as Fetch
}

/**
 * Wraps fetch for dynamic client registration so an empty `client_uri` (`""`) in a 2xx JSON
 * response is omitted before the MCP SDK validates optional URL fields. Valid URLs, non-empty
 * invalid values, non-JSON bodies, and error responses pass through unchanged.
 */
export function registrationFetch(fetcher: Fetch): Fetch {
  return (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const response = await fetcher(input, init)
    if (!response.ok) return response
    let parsed: unknown
    try {
      parsed = JSON.parse(await response.clone().text())
    } catch {
      return response
    }
    if (!isRecord(parsed) || parsed.client_uri !== '') return response
    const normalized = { ...parsed }
    delete normalized.client_uri
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    headers.delete('content-encoding')
    void response.body?.cancel()
    return new Response(JSON.stringify(normalized), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }) as Fetch
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT
    ? value
    : undefined
}

// Bounds on what main sends, which it checks too; a push past them is dropped whole.
const MAX_SIGN_INS = 1_000
const MAX_SIGN_IN_CHARS = 64 * 1024

/** `host:market-keys`' sign-ins by server id, or null when they are not texts by id. */
export function parseSignIns(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null
  const entries = Object.entries(value)
  if (entries.length > MAX_SIGN_INS) return null
  for (const [id, state] of entries) {
    if (id.length === 0 || id.length > 256) return null
    if (typeof state !== 'string' || state.length > MAX_SIGN_IN_CHARS) return null
  }
  return Object.fromEntries(entries) as Record<string, string>
}

/** A kept sign-in, or null when it is not one this host wrote. */
export function parseSignIn(json: string): SignIn | null {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return null
  }
  if (!isRecord(value) || value.v !== 1) return null
  const url = text(value.url)
  const kind = value.kind
  if (!url || (kind !== 'open' && kind !== 'browser' && kind !== 'device')) return null
  if (typeof value.savedAt !== 'number' || !Number.isFinite(value.savedAt)) return null
  const sign: SignIn = {
    v: 1,
    url,
    savedAt: value.savedAt,
    kind,
    account: text(value.account) ?? null,
  }
  const reconnect = text(value.reconnect)
  if (reconnect) sign.reconnect = reconnect
  const issuer = text(value.issuer)
  if (issuer) sign.issuer = issuer
  const resource = text(value.resource)
  if (resource) sign.resource = resource
  if (isRecord(value.client) && text(value.client.client_id)) {
    const secret = text(value.client.client_secret)
    sign.client = {
      client_id: value.client.client_id as string,
      ...(secret ? { client_secret: secret } : {}),
    }
  }
  const tokens = value.tokens
  if (isRecord(tokens) && text(tokens.access)) {
    const refresh = text(tokens.refresh)
    const scope = text(tokens.scope)
    sign.tokens = {
      access: tokens.access as string,
      type: text(tokens.type) ?? 'Bearer',
      ...(refresh ? { refresh } : {}),
      ...(typeof tokens.expiresAt === 'number' ? { expiresAt: tokens.expiresAt } : {}),
      ...(scope ? { scope } : {}),
    }
  }
  if (kind !== 'open' && !sign.tokens) return null
  for (const secret of [sign.tokens?.access, sign.tokens?.refresh, sign.client?.client_secret]) {
    if (secret) addLogSecret(secret)
  }
  return sign
}

/** Tokens as a sign-in keeps them, with the time they expire. */
export function keptTokens(tokens: OAuthTokens, now: number): NonNullable<SignIn['tokens']> {
  addLogSecret(tokens.access_token)
  if (tokens.refresh_token) addLogSecret(tokens.refresh_token)
  return {
    access: tokens.access_token,
    type: tokens.token_type || 'Bearer',
    ...(tokens.refresh_token ? { refresh: tokens.refresh_token } : {}),
    ...(tokens.expires_in !== undefined && Number.isFinite(tokens.expires_in)
      ? { expiresAt: now + tokens.expires_in * 1000 }
      : {}),
    ...(tokens.scope ? { scope: tokens.scope } : {}),
  }
}

export type Probe = { kind: 'open' } | { kind: 'oauth'; resourceMetadataUrl?: URL; scope?: string }

export interface OAuthRequestOptions {
  /** Whether local/LAN and plain HTTP endpoints are allowed (manual or curated local servers). */
  allowLocalFetch?: boolean
}

function validateAuthMetadata(
  metadata: AuthorizationServerMetadata & { device_authorization_endpoint?: string },
  allowLocalFetch: boolean,
): void {
  if (metadata.authorization_endpoint !== undefined) {
    parseMcpUrl(metadata.authorization_endpoint, allowLocalFetch, 'OAuth authorization endpoint')
  }
  if (metadata.token_endpoint !== undefined) {
    parseMcpUrl(metadata.token_endpoint, allowLocalFetch, 'OAuth token endpoint')
  }
  if (metadata.registration_endpoint !== undefined) {
    parseMcpUrl(metadata.registration_endpoint, allowLocalFetch, 'OAuth registration endpoint')
  }
  if (metadata.device_authorization_endpoint !== undefined) {
    parseMcpUrl(
      metadata.device_authorization_endpoint,
      allowLocalFetch,
      'OAuth device authorization endpoint',
    )
  }
}

async function discoverSafeOAuthServerInfo(
  sdk: Awaited<ReturnType<typeof loadAuth>>,
  url: string,
  resourceMetadataUrl: URL | undefined,
  baseFetch: Fetch,
  allowLocalFetch: boolean,
) {
  parseMcpUrl(url, allowLocalFetch, 'MCP endpoint')
  if (resourceMetadataUrl) {
    assertMcpUrl(resourceMetadataUrl, allowLocalFetch, 'OAuth resource metadata endpoint')
  }
  let blocked: McpEndpointError | null = null
  const guarded = createGuardedOAuthFetch(baseFetch, {
    allowLocalFetch,
    onBlocked: (error) => {
      blocked ??= error
    },
  })
  const info = await sdk.discoverOAuthServerInfo(url, {
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    fetchFn: guarded,
  })
  if (blocked) throw blocked
  parseMcpUrl(info.authorizationServerUrl, allowLocalFetch, 'OAuth authorization server')
  if (info.authorizationServerMetadata) {
    validateAuthMetadata(info.authorizationServerMetadata, allowLocalFetch)
  }
  return { info, guarded }
}

/**
 * Asks the server to start an MCP session without a token: an answer means it needs no sign-in,
 * a 401 that it does. A session it started is ended again.
 */
export async function probe(
  url: string,
  headers: Record<string, string>,
  fetcher: Fetch,
  options: OAuthRequestOptions = {},
): Promise<Probe> {
  const allowLocalFetch = options.allowLocalFetch ?? false
  const target = parseMcpUrl(url, allowLocalFetch, 'MCP endpoint')
  let response: Response
  try {
    response = await fetcher(target.href, {
      method: 'POST',
      headers: {
        ...headers,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'Kettu', version: '1' },
        },
      }),
      redirect: 'manual',
    })
  } catch (error) {
    if (isPrivateDnsError(error)) {
      const message =
        error instanceof Error ? error.message : 'MCP host resolved to a private address.'
      throw new McpEndpointError(message, { cause: error })
    }
    throw error
  }
  void response.body?.cancel()
  if (REDIRECT_STATUSES.has(response.status)) {
    throw new McpEndpointError('MCP endpoint redirects are not allowed.')
  }
  if (response.status === 401 || response.status === 403) {
    const { extractWWWAuthenticateParams } = await loadAuth()
    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response)
    if (resourceMetadataUrl) {
      assertMcpUrl(resourceMetadataUrl, allowLocalFetch, 'OAuth resource metadata endpoint')
    }
    return {
      kind: 'oauth',
      ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
      ...(scope ? { scope } : {}),
    }
  }
  if (!response.ok) {
    throw new LocalizedError({
      key: 'marketConnect.serverStatus',
      params: { status: response.status },
    })
  }
  const session = response.headers.get('mcp-session-id')
  if (session) {
    void fetcher(target.href, {
      method: 'DELETE',
      headers: { ...headers, 'Mcp-Session-Id': session },
      redirect: 'manual',
    }).then(
      (end) => void end.body?.cancel(),
      () => {},
    )
  }
  return { kind: 'open' }
}

/**
 * How a server the user adds by hand signs in: not at all when it answers without a sign-in, or
 * when it asks for one but offers no OAuth Kettu can do, so that it reaches agents as typed. The
 * device flow for a host Kettu has an app for; else the browser flow, which needs PKCE with S256
 * and dynamic client registration. Throws when the server or its metadata cannot be reached.
 */
export async function detectSignIn(
  url: string,
  headers: Record<string, string>,
  fetcher: Fetch,
  options: OAuthRequestOptions = {},
): Promise<McpOAuth | null> {
  const allowLocalFetch = options.allowLocalFetch ?? false
  const asked = await probe(url, headers, fetcher, { allowLocalFetch })
  if (asked.kind === 'open') return null
  if (DEVICE_HOSTS.has(new URL(url).hostname)) return { flow: 'device' }
  const sdk = await loadAuth()
  const { info } = await discoverSafeOAuthServerInfo(
    sdk,
    url,
    asked.resourceMetadataUrl,
    fetcher,
    allowLocalFetch,
  )
  const metadata = info.authorizationServerMetadata
  const browser =
    metadata?.code_challenge_methods_supported?.includes('S256') === true &&
    metadata.registration_endpoint !== undefined
  return browser ? { flow: 'browser' } : null
}

/** A sign-in on its way: what the user is shown, and how it ends. */
export interface Login {
  done: Promise<SignIn>
  cancel(): void
}

export interface BrowserLogin extends Login {
  url: string
  expiresAt: number
}

export interface DeviceLogin extends Login {
  userCode: string
  verificationUri: string
  expiresAt: number
}

class LoginCancelled extends Error {
  constructor() {
    super('The sign-in was cancelled')
  }
}

export function isCancelled(error: unknown): boolean {
  return error instanceof LoginCancelled
}

interface LandingContext {
  serverTitle?: string
  serverHost?: string
}

function sendLanding(
  res: http.ServerResponse,
  status: number,
  kind: OAuthLandingKind,
  context: LandingContext,
  detail?: string,
): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve()
  const { html, headers } = renderOAuthLanding({
    kind,
    ...(context.serverTitle ? { serverTitle: context.serverTitle } : {}),
    ...(context.serverHost ? { serverHost: context.serverHost } : {}),
    ...(detail ? { detail } : {}),
  })
  return new Promise((done) => {
    const finish = (): void => {
      clearTimeout(guard)
      done()
    }
    const guard = setTimeout(finish, 400)
    res.once('error', finish)
    res.writeHead(status, headers)
    res.end(html, finish)
  })
}

function sanitizeLandingError(error: unknown): string {
  const err = error as { message?: string; errorCode?: string; name?: string } | null
  const message = typeof err?.message === 'string' ? err.message.trim() : ''
  const code = typeof err?.errorCode === 'string' ? err.errorCode.trim() : ''
  const raw =
    message && code && !message.includes(code)
      ? `${code}: ${message}`
      : message || code || (error instanceof Error ? error.name : String(error ?? ''))
  return raw.replace(/\s+/g, ' ').trim().slice(0, 260)
}

/**
 * Waits for the service to send the browser back to a loopback port, for one sign-in.
 * When an authorization code arrives, holds the HTTP response open until token exchange finishes
 * so the browser only sees the success page once tokens are actually obtained.
 */
async function callback(context: LandingContext): Promise<{
  redirectUrl: string
  code: (state: string) => Promise<string>
  answer: (status: number, kind: OAuthLandingKind, detail?: string) => Promise<void>
  close(): void
}> {
  let resolve: (code: string) => void = () => {}
  let reject: (error: Error) => void = () => {}
  let expected = ''
  let settled = false
  let waiting: http.ServerResponse | null = null
  const arrived = new Promise<string>((done, fail) => {
    resolve = done
    reject = fail
  })
  // Prevent an unhandled rejection if close() tears down the server before code() is awaited
  // (for example, when client registration fails).
  arrived.catch(() => {})
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res
        .writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          Connection: 'close',
        })
        .end('Not found')
      return
    }
    if (settled) {
      void sendLanding(res, 410, 'expired', context)
      return
    }
    const state = url.searchParams.get('state')
    const code = url.searchParams.get('code')
    const error = url.searchParams.get('error')
    // Another page's request to this port proves nothing without the state it was given.
    if (!expected || state !== expected) {
      void sendLanding(res, 400, 'expired', context)
      return
    }
    settled = true
    if (error || !code) {
      const denied = error === 'access_denied'
      const reason = (url.searchParams.get('error_description') ?? error ?? 'no code').slice(0, 300)
      void sendLanding(
        res,
        200,
        denied ? 'cancelled' : 'failed',
        context,
        denied ? undefined : reason,
      )
      reject(
        denied
          ? new LocalizedError({ key: 'marketConnect.denied' })
          : new LocalizedError({
              key: 'marketConnect.refused',
              params: { reason },
            }),
      )
      return
    }
    // Hold the response until browserLogin finishes exchanging the authorization code.
    waiting = res
    res.once('close', () => {
      if (waiting === res) waiting = null
    })
    resolve(code)
  })
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => done())
  })
  server.unref()
  const port = (server.address() as AddressInfo).port
  return {
    redirectUrl: `http://127.0.0.1:${port}/callback`,
    code: (state) => {
      expected = state
      return arrived
    },
    answer: async (status, kind, detail) => {
      const res = waiting
      waiting = null
      if (res) await sendLanding(res, status, kind, context, detail)
    },
    close: () => {
      settled = true
      const res = waiting
      waiting = null
      const shutdown = (): void => {
        server.closeAllConnections()
        server.close()
      }
      if (res) void sendLanding(res, 410, 'expired', context).finally(shutdown)
      else shutdown()
      reject(new LoginCancelled())
    },
  }
}

export interface BrowserOptions {
  url: string
  probe: Extract<Probe, { kind: 'oauth' }>
  fetch: Fetch
  now: () => number
  timeoutMs?: number
  allowLocalFetch?: boolean
  /** Display name of the MCP server shown on the browser callback landing page. */
  serverTitle?: string
  /** Optional hook invoked once a browser callback settles (used to bring the desktop app forward). */
  onCallbackSettled?: (outcome: 'success' | 'cancelled' | 'failed') => void
}

type ClientAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post'

/**
 * Picks the token endpoint authentication method for dynamic client registration from what the
 * authorization server advertises. Public native clients prefer `none`, falling back to a
 * supported client-secret method when the server does not allow `none`.
 */
export function clientAuthMethod(supported: readonly string[] | undefined): ClientAuthMethod {
  if (!supported || supported.length === 0 || supported.includes('none')) return 'none'
  if (supported.includes('client_secret_basic')) return 'client_secret_basic'
  if (supported.includes('client_secret_post')) return 'client_secret_post'
  return 'none'
}

/**
 * The browser flow: the server's protected resource metadata, its authorization server's metadata,
 * a client registered for this sign-in, then a PKCE authorization the browser completes on a
 * loopback port. A server whose authorization server offers no S256 is refused, as MCP requires.
 */
export async function browserLogin(options: BrowserOptions): Promise<BrowserLogin> {
  const sdk = await loadAuth()
  const allowLocalFetch = options.allowLocalFetch ?? false
  const { info, guarded: fetchFn } = await discoverSafeOAuthServerInfo(
    sdk,
    options.url,
    options.probe.resourceMetadataUrl,
    options.fetch,
    allowLocalFetch,
  )
  const metadata = info.authorizationServerMetadata
  if (!metadata) throw new LocalizedError({ key: 'marketConnect.noAuthServer' })
  if (!metadata.code_challenge_methods_supported?.includes('S256')) {
    throw new LocalizedError({ key: 'marketConnect.noPkce' })
  }
  const resource = resourceFor(sdk, options.url, info.resourceMetadata?.resource)
  const scope = options.probe.scope ?? info.resourceMetadata?.scopes_supported?.join(' ')
  const serverHost = URL.parse(options.url)?.host ?? undefined
  const back = await callback({
    ...(options.serverTitle ? { serverTitle: options.serverTitle } : {}),
    ...(serverHost ? { serverHost } : {}),
  })
  try {
    const clientMetadata: OAuthClientMetadata & { application_type: string } = {
      client_name: 'Kettu',
      redirect_uris: [back.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: clientAuthMethod(metadata.token_endpoint_auth_methods_supported),
      application_type: 'native',
    }
    let registrationStatus: number | undefined
    let registrationHost: string | undefined
    let registrationHasOAuthDescription = false
    const registerFetch = registrationFetch((async (
      input: Parameters<Fetch>[0],
      init?: RequestInit,
    ) => {
      const target = input instanceof Request ? input.url : String(input)
      registrationHost = URL.parse(target)?.host ?? undefined
      const response = await fetchFn(input, init)
      registrationStatus = response.status
      if (response.status === 403) {
        try {
          const parsed = JSON.parse(await response.clone().text()) as unknown
          registrationHasOAuthDescription =
            isRecord(parsed) &&
            typeof parsed.error === 'string' &&
            typeof parsed.error_description === 'string' &&
            parsed.error_description.trim().length > 0
        } catch {
          registrationHasOAuthDescription = false
        }
      }
      return response
    }) as Fetch)
    let registered: Awaited<ReturnType<typeof sdk.registerClient>>
    try {
      registered = await sdk.registerClient(info.authorizationServerUrl, {
        metadata,
        clientMetadata,
        ...(scope ? { scope } : {}),
        fetchFn: registerFetch,
      })
    } catch (error) {
      if (registrationStatus === 403 && !registrationHasOAuthDescription) {
        throw new LocalizedError({
          key: 'marketConnect.registrationForbidden',
          params: {
            host:
              registrationHost ??
              URL.parse(metadata.registration_endpoint ?? info.authorizationServerUrl)?.host ??
              info.authorizationServerUrl,
          },
        })
      }
      throw error
    }
    const client: OAuthClientInformationMixed = {
      client_id: registered.client_id,
      ...(registered.client_secret ? { client_secret: registered.client_secret } : {}),
    }
    const state = randomBytes(24).toString('base64url')
    const started = await sdk.startAuthorization(info.authorizationServerUrl, {
      metadata,
      clientInformation: client,
      redirectUrl: back.redirectUrl,
      ...(scope ? { scope } : {}),
      state,
      resource,
    })
    const timeoutMs = options.timeoutMs ?? LOGIN_MS
    const expiresAt = options.now() + timeoutMs
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = (async (): Promise<SignIn> => {
      const timeout = new Promise<never>((_, fail) => {
        timer = setTimeout(
          () => fail(new LocalizedError({ key: 'marketConnect.timedOut' })),
          timeoutMs,
        )
      })
      try {
        let code: string
        try {
          code = await Promise.race([back.code(state), timeout])
        } catch (error) {
          if (error instanceof LocalizedError) {
            if (error.key === 'marketConnect.denied') {
              options.onCallbackSettled?.('cancelled')
            } else if (error.key === 'marketConnect.refused') {
              options.onCallbackSettled?.('failed')
            }
          }
          throw error
        }
        let tokens: OAuthTokens
        try {
          tokens = await sdk.exchangeAuthorization(info.authorizationServerUrl, {
            metadata,
            clientInformation: client,
            authorizationCode: code,
            codeVerifier: started.codeVerifier,
            redirectUri: back.redirectUrl,
            resource,
            fetchFn,
          })
        } catch (error) {
          await back.answer(502, 'failed', sanitizeLandingError(error))
          options.onCallbackSettled?.('failed')
          throw error
        }
        const sign: SignIn = {
          v: 1,
          url: options.url,
          savedAt: options.now(),
          kind: 'browser',
          account: null,
          issuer: info.authorizationServerUrl,
          resource: resource.href,
          client: {
            client_id: client.client_id,
            ...(client.client_secret ? { client_secret: client.client_secret } : {}),
          },
          tokens: keptTokens(tokens, options.now()),
        }
        await back.answer(200, 'success')
        options.onCallbackSettled?.('success')
        return sign
      } finally {
        if (timer) clearTimeout(timer)
        back.close()
      }
    })()
    return { url: started.authorizationUrl.href, expiresAt, done, cancel: () => back.close() }
  } catch (error) {
    back.close()
    throw error
  }
}

/** The RFC 8707 resource: the metadata's, when it covers the server's address, else the address. */
function resourceFor(
  sdk: Awaited<ReturnType<typeof loadAuth>>,
  url: string,
  declared: string | undefined,
): URL {
  if (
    declared &&
    sdk.checkResourceAllowed({ requestedResource: url, configuredResource: declared })
  ) {
    return new URL(declared)
  }
  return sdk.resourceUrlFromServerUrl(url)
}

export interface DeviceOptions {
  url: string
  fetch: Fetch
  now: () => number
  /** Waits between polls; tests pass one that does not. */
  sleep?: (ms: number) => Promise<void>
  allowLocalFetch?: boolean
}

async function formPost(
  fetcher: Fetch,
  url: string,
  form: Record<string, string>,
): Promise<Record<string, unknown>> {
  const response = await fetcher(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  })
  const body = (await response.json().catch(() => null)) as unknown
  if (!isRecord(body)) {
    throw new LocalizedError({
      key: 'marketConnect.hostStatus',
      params: { host: new URL(url).host, status: response.status },
    })
  }
  return body
}

/**
 * The device flow (RFC 8628) of the app Kettu registered with the server's authorization server:
 * the user enters a code at the service while the host polls, with the scopes the server lists.
 */
export async function deviceLogin(options: DeviceOptions): Promise<DeviceLogin> {
  const sdk = await loadAuth()
  const allowLocalFetch = options.allowLocalFetch ?? false
  parseMcpUrl(options.url, allowLocalFetch, 'MCP endpoint')
  const fetchFn = createGuardedOAuthFetch(options.fetch, { allowLocalFetch })
  const resourceMetadata = await sdk.discoverOAuthProtectedResourceMetadata(
    options.url,
    {},
    fetchFn,
  )
  const issuer = resourceMetadata.authorization_servers?.[0]
  if (issuer) parseMcpUrl(issuer, allowLocalFetch, 'OAuth authorization server')
  const clientId = issuer ? DEVICE_CLIENTS[issuer] : undefined
  if (!issuer || !clientId) throw new LocalizedError({ key: 'marketConnect.noApp' })
  const metadata = (await sdk.discoverAuthorizationServerMetadata(issuer, { fetchFn })) as
    (AuthorizationServerMetadata & { device_authorization_endpoint?: string }) | undefined
  const deviceEndpoint = metadata?.device_authorization_endpoint
  if (!metadata || !deviceEndpoint) throw new LocalizedError({ key: 'marketConnect.noDevice' })
  validateAuthMetadata(metadata, allowLocalFetch)
  const scope = resourceMetadata.scopes_supported?.join(' ')
  const started = await formPost(fetchFn, deviceEndpoint, {
    client_id: clientId,
    ...(scope ? { scope } : {}),
  })
  const deviceCode = text(started.device_code)
  const userCode = text(started.user_code)
  const verificationUri = text(started.verification_uri)
  if (!deviceCode || !userCode || !verificationUri) {
    const reason = text(started.error_description) ?? text(started.error)
    throw new LocalizedError(
      reason
        ? { key: 'marketConnect.deviceNotStarted', params: { reason } }
        : { key: 'marketConnect.deviceNoCode' },
    )
  }
  parseMcpUrl(verificationUri, allowLocalFetch, 'OAuth verification URI')
  const expiresAt = options.now() + (Number(started.expires_in) || 900) * 1000
  let interval = (Number(started.interval) || 5) * 1000
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  let cancelled = false
  const done = (async (): Promise<SignIn> => {
    for (;;) {
      await sleep(interval)
      if (cancelled) throw new LoginCancelled()
      if (options.now() >= expiresAt) {
        throw new LocalizedError({ key: 'marketConnect.codeExpired' })
      }
      const answer = await formPost(fetchFn, metadata.token_endpoint, {
        client_id: clientId,
        device_code: deviceCode,
        grant_type: DEVICE_GRANT,
      })
      if (cancelled) throw new LoginCancelled()
      const error = text(answer.error)
      if (error === 'authorization_pending') continue
      if (error === 'slow_down') {
        interval += 5_000
        continue
      }
      if (error === 'expired_token') throw new LocalizedError({ key: 'marketConnect.codeExpired' })
      if (error === 'access_denied') throw new LocalizedError({ key: 'marketConnect.denied' })
      if (error) {
        throw new LocalizedError({
          key: 'marketConnect.refused',
          params: { reason: text(answer.error_description) ?? error },
        })
      }
      const access = text(answer.access_token)
      if (!access) throw new LocalizedError({ key: 'marketConnect.noToken' })
      const tokens = keptTokens(
        {
          access_token: access,
          token_type: text(answer.token_type) ?? 'Bearer',
          ...(text(answer.refresh_token) ? { refresh_token: answer.refresh_token as string } : {}),
          ...(Number.isFinite(Number(answer.expires_in)) && answer.expires_in !== undefined
            ? { expires_in: Number(answer.expires_in) }
            : {}),
          ...(text(answer.scope) ? { scope: answer.scope as string } : {}),
        },
        options.now(),
      )
      return {
        v: 1,
        url: options.url,
        savedAt: options.now(),
        kind: 'device',
        account: await accountOf(issuer, access, fetchFn),
        issuer,
        resource: resourceMetadata.resource,
        client: { client_id: clientId },
        tokens,
      }
    }
  })()
  return {
    userCode,
    verificationUri,
    expiresAt,
    done,
    cancel: () => {
      cancelled = true
    },
  }
}

/** The account a token signs in as, where the service tells it cheaply; null elsewhere. */
async function accountOf(issuer: string, token: string, fetcher: Fetch): Promise<string | null> {
  if (issuer !== 'https://github.com/login/oauth') return null
  try {
    const response = await fetcher('https://api.github.com/user', {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'Kettu',
      },
    })
    const body = (await response.json().catch(() => null)) as unknown
    return response.ok && isRecord(body) ? (text(body.login) ?? null) : null
  } catch {
    return null
  }
}

/** A renewal the service refused, or a sign-in with nothing to renew with: it must be done again. */
export class RenewalRefused extends LocalizedError {}

// The token endpoint's errors that say nothing about the refresh token, so it is tried again later.
const PASSING_ERRORS: ReadonlySet<string> = new Set([
  'server_error',
  'temporarily_unavailable',
  'too_many_requests',
])

interface OAuthErrorPayload {
  code: string
  description?: string
}

async function readOAuthErrorPayload(response: Response): Promise<OAuthErrorPayload | null> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await response.clone().text())
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const code = text(parsed.error)?.trim()
  if (!code) return null
  const description = text(parsed.error_description)?.trim()
  return { code, ...(description ? { description } : {}) }
}

function formatOAuthError(code: string, description?: string): string {
  return description ? `${code} (${description})` : code
}

/**
 * New tokens from the sign-in's refresh token. Throws `RenewalRefused` when there is none or the
 * service refuses it; any other failure, such as the service or its metadata not answering, is
 * worth trying again.
 */
export async function renew(
  sign: SignIn,
  fetcher: Fetch,
  now: () => number,
  options: OAuthRequestOptions = {},
): Promise<SignIn> {
  const refresh = sign.tokens?.refresh
  if (!refresh || !sign.issuer || !sign.client)
    throw new RenewalRefused({ key: 'marketConnect.renewExpired' })
  const allowLocalFetch = options.allowLocalFetch ?? false
  parseMcpUrl(sign.url, allowLocalFetch, 'MCP endpoint')
  parseMcpUrl(sign.issuer, allowLocalFetch, 'OAuth authorization server')
  const guarded = createGuardedOAuthFetch(fetcher, { allowLocalFetch })
  const sdk = await loadAuth()
  const metadata = await sdk.discoverAuthorizationServerMetadata(sign.issuer, { fetchFn: guarded })
  // Without it the SDK would guess the token endpoint; every sign-in had metadata when it was made.
  if (!metadata) throw new LocalizedError({ key: 'marketConnect.noMetadata' })
  validateAuthMetadata(metadata, allowLocalFetch)
  const captured: { error: OAuthErrorPayload | null } = { error: null }
  const tokenFetch: Fetch = (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const response = await guarded(input, init)
    const oauthError = await readOAuthErrorPayload(response)
    if (oauthError) {
      captured.error = oauthError
      // Some OAuth token endpoints (such as GitHub) return HTTP 200 with a JSON `{ error }` body.
      // Reject before the SDK tries to parse it as a token payload and loses the OAuth error code.
      if (response.ok) {
        void response.body?.cancel()
        const error = new Error(
          formatOAuthError(oauthError.code, oauthError.description),
        ) as Error & { errorCode: string }
        error.errorCode = oauthError.code
        throw error
      }
    }
    return response
  }) as Fetch
  let tokens: OAuthTokens
  try {
    tokens = await sdk.refreshAuthorization(sign.issuer, {
      metadata,
      clientInformation: sign.client,
      refreshToken: refresh,
      ...(sign.resource ? { resource: new URL(sign.resource) } : {}),
      fetchFn: tokenFetch,
    })
  } catch (error) {
    const tokenError = captured.error
    const { message, errorCode } = error as { message?: string; errorCode?: unknown }
    const code = tokenError?.code ?? (typeof errorCode === 'string' ? errorCode : undefined)
    const description = tokenError ? tokenError.description : message?.trim() || undefined
    if (code && !PASSING_ERRORS.has(code)) {
      throw new RenewalRefused({
        key: 'marketConnect.renewRefused',
        params: { reason: formatOAuthError(code, description) },
      })
    }
    if (tokenError) {
      const transient = new Error(
        formatOAuthError(tokenError.code, tokenError.description),
      ) as Error & { errorCode: string }
      transient.errorCode = tokenError.code
      throw transient
    }
    throw error
  }
  return { ...sign, savedAt: now(), tokens: keptTokens(tokens, now()) }
}
