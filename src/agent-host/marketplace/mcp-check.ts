import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  ErrorCode,
  ListToolsResultSchema,
  McpError,
  ResultSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { runOf, type MarketServer } from '@shared/marketplace'
import type { McpCheck } from '@shared/mcp-discovery'
import { createRedactor, REDACTED } from '@shared/log/redact'
import type { Platform } from '@shared/platform'
import type { NodeRuntime } from '@shared/host-control'
import { isRecord } from '../mcp-router/jsonrpc'
import { collectPaginatedItems } from '../mcp-router/pagination'
import { failureDetail } from '../download-failure'
import { hostFetch } from '../network'
import { findCommand, isExecutableFile, type Env } from '../find-command'
import type { LogFn } from '../storage'
import {
  allowsLocalMcpFetch,
  assertMcpUrl,
  createPublicFetch,
  isPrivateDnsError,
  McpEndpointError,
  REDIRECT_STATUSES,
} from './mcp-fetch'

import { resolveMcpValue } from './servers'

interface CheckOptions {
  env: Env
  home: string
  project?: string
  platform: Platform
  node?: NodeRuntime
  bearer?: string
  fetch?: typeof fetch
  publicFetch?: typeof fetch
  /** The server is at the address on this computer that its plugin declares. */
  declaredLocal?: boolean
  log?: LogFn
  /** Every tool the server listed, once all pages were read. */
  listed?(tools: readonly unknown[]): void
}

function resultError(
  reason: Extract<McpCheck, { state: 'error' }>['reason'],
  detail?: string,
): McpCheck {
  return detail !== undefined ? { state: 'error', reason, detail } : { state: 'error', reason }
}

// Normalizes JSON Schema 2020-12 boolean property sub-schemas on a shallow copy for SDK parsing.
function forToolsParse(answer: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(answer.tools)) return answer
  const toObj = (v: unknown) => (v === true ? {} : v === false ? { not: {} } : v)
  const norm = (s: unknown) => {
    if (!isRecord(s) || !isRecord(s.properties)) return s
    const entries = Object.entries(s.properties)
    if (!entries.some(([, v]) => typeof v === 'boolean')) return s
    return { ...s, properties: Object.fromEntries(entries.map(([k, v]) => [k, toObj(v)])) }
  }
  const fix = (t: unknown) =>
    isRecord(t) ? { ...t, inputSchema: norm(t.inputSchema), outputSchema: norm(t.outputSchema) } : t
  return { ...answer, tools: answer.tools.map(fix) }
}

function zodSummary(err: unknown): string | null {
  const list =
    err instanceof Error && err.name === 'ZodError' ? (err as { issues?: unknown }).issues : null
  if (!Array.isArray(list) || !list.length) return null
  const { path: p, message } = list[0] as { path?: unknown[]; message?: unknown }
  const where = Array.isArray(p) && p.length ? `${p.map(String).join('.')}: ` : ''
  return `${where}${typeof message === 'string' ? message : 'invalid schema'}`
}

export async function checkMcp(
  server: MarketServer,
  keys: ReadonlyMap<string, string>,
  options: CheckOptions,
): Promise<McpCheck> {
  const { spec } = server
  const values: Record<string, string> = Object.create(null)
  const sensitive = new Set<string>()
  const fixedValues: string[] = []
  for (const item of spec.type === 'stdio' ? spec.env : spec.headers) {
    if ('input' in item) {
      const value = keys.get(item.name)
      if (value === undefined) {
        if (item.required) return resultError('missing-variable', item.name)
        continue
      }
      sensitive.add(value)
      values[item.name] = (item.prefix ?? '') + value
    } else {
      const resolved = resolveMcpValue(server, item.value, keys, options)
      if (resolved.missingSecret) return resultError('missing-variable', resolved.missingSecret)
      if (resolved.missing) return resultError('missing-variable', resolved.missing)
      if (resolved.value !== item.value) sensitive.add(resolved.value)
      else fixedValues.push(resolved.value)
      values[item.name] = resolved.value
    }
  }

  for (const value of keys.values()) sensitive.add(value)
  if (options.bearer) sensitive.add(options.bearer)

  let stderr = ''
  let httpStatus: number | undefined
  let stdio: StdioClientTransport | undefined
  let allowLocalFetch = false
  let endpointBlocked = false
  const abort = new AbortController()
  const seconds = runOf(server).startSeconds
  const timeout = seconds * 1000
  let step: 'start' | 'initialize' | 'tools' = 'start'
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const client = new Client({ name: 'Kettu', version: '1.0.0' })
  try {
    let transport: Transport
    if (spec.type === 'stdio') {
      const invocation =
        spec.runtime === 'node' && options.node ? options.node.command : spec.command
      const cwd = options.project ?? options.home
      const paths = options.platform === 'win32' ? path.win32 : path.posix
      const relative = !paths.isAbsolute(invocation) && /[\\/]/.test(invocation)
      if (relative && !options.project) return { state: 'project-only' }
      const env = {
        ...options.env,
        ...(spec.runtime === 'node' ? options.node?.env : {}),
        ...values,
      }
      const command = await findCommand(relative ? paths.resolve(cwd, invocation) : invocation, {
        platform: options.platform,
        env,
        isExecutable: (file) => isExecutableFile(file, options.platform),
      })
      if (!command) return resultError('command-not-found', spec.command)
      stdio = new StdioClientTransport({
        command,
        args: spec.args,
        cwd,
        env: Object.fromEntries(
          Object.entries(env).filter((item): item is [string, string] => item[1] !== undefined),
        ),
        stderr: 'pipe',
      })
      stdio.stderr?.on('data', (chunk: Buffer | string) => {
        stderr = (stderr + chunk.toString()).slice(-8192)
      })
      transport = stdio
    } else {
      const address = new URL(spec.url)
      if (options.bearer) values.Authorization = 'Bearer ' + options.bearer
      const requestInit = { headers: values }
      allowLocalFetch = allowsLocalMcpFetch(server, options.declaredLocal)
      assertMcpUrl(address, allowLocalFetch, 'MCP endpoint')
      const localFetch = options.fetch ?? hostFetch
      const publicFetch =
        options.publicFetch ??
        createPublicFetch({ env: () => options.env, platform: options.platform })
      const bgGet = (init?: RequestInit) =>
        spec.transport !== 'sse' && (init?.method ?? 'GET').toUpperCase() === 'GET'
      const runFetch = async (target: string | URL, init: RequestInit = {}): Promise<Response> => {
        const url = new URL(target)
        if (url.origin !== address.origin)
          throw new McpEndpointError('MCP endpoint changed origin.')
        assertMcpUrl(url, allowLocalFetch, 'MCP endpoint')
        const request = {
          ...init,
          redirect: 'manual' as const,
          signal: init.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal,
        }
        const response = allowLocalFetch
          ? await localFetch(url, request)
          : await publicFetch(url, request)
        if (REDIRECT_STATUSES.has(response.status)) {
          void response.body?.cancel()
          throw new McpEndpointError('MCP endpoint redirects are not allowed.')
        }
        if (!bgGet(init)) httpStatus = response.ok ? undefined : response.status
        return response
      }
      const fetcher = (target: string | URL, init?: RequestInit): Promise<Response> =>
        runFetch(target, init).catch((err: unknown) => {
          if (err instanceof McpEndpointError || (!allowLocalFetch && isPrivateDnsError(err))) {
            if (!bgGet(init)) endpointBlocked = true
            throw err instanceof McpEndpointError ? err : new McpEndpointError(failureDetail(err))
          }
          throw err
        })
      transport =
        spec.transport === 'sse'
          ? new SSEClientTransport(address, {
              requestInit,
              eventSourceInit: {
                fetch: (input, init) =>
                  fetcher(String(input), {
                    ...init,
                    headers: { ...Object.fromEntries(new Headers(init?.headers)), ...values },
                  }),
              },
              fetch: fetcher,
            })
          : new StreamableHTTPClientTransport(address, { requestInit, fetch: fetcher })
    }

    const run = <T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const stepAbort = new AbortController()
      return Promise.race([
        call(stepAbort.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            stepAbort.abort()
            abort.abort()
            reject(new Error('MCP check timed out'))
          }, timeout)
        }),
      ]).finally(() => clearTimeout(timer))
    }
    const started = performance.now()
    let connectedAt = started
    const open = transport.start.bind(transport)
    transport.start = async () => {
      await run(() => open())
      step = 'initialize'
      connectedAt = performance.now()
    }
    await client.connect(transport, { timeout, signal: abort.signal })
    const startMs = Math.round(connectedAt - started)
    const initializeMs = Math.round(performance.now() - connectedAt)
    step = 'tools'
    const toolsStart = performance.now()
    let tools = 0
    if (client.getServerCapabilities()?.tools) {
      tools = await run(async (signal) => {
        const listed = await collectPaginatedItems<unknown>({
          serverName: server.name,
          log: options.log,
          keyOf: (item) =>
            item !== null &&
            typeof item === 'object' &&
            typeof (item as { name?: unknown }).name === 'string'
              ? (item as { name: string }).name
              : null,
          fetchPage: async (cursor) => {
            const answer = await client.request(
              { method: 'tools/list', ...(cursor !== undefined ? { params: { cursor } } : {}) },
              ResultSchema,
              { timeout: timeout + 1000, signal },
            )
            const page = ListToolsResultSchema.parse(forToolsParse(answer))
            // As the server wrote them, which is what the router compares and hands to agents: the
            // parsed ones lack a parameter named `__proto__`.
            return {
              items: answer.tools as unknown[],
              nextCursor: page.nextCursor,
            }
          },
        })
        options.listed?.(listed)
        return listed.length
      })
    }
    return {
      state: 'connected',
      tools,
      startMs,
      initializeMs,
      toolsMs: Math.round(performance.now() - toolsStart),
    }
  } catch (error) {
    const { home, platform } = options
    const clean = (s: string) => s.replace(/[\r\n\p{Cc}]+/gu, ' ').trim()
    const fixed = [...fixedValues].sort((a, b) => b.length - a.length)
    const redact = createRedactor({ home, platform, secrets: () => fixed })
    const scrub = (raw: string): string => {
      for (const s of [...sensitive].sort((a, b) => b.length - a.length))
        if (s) raw = raw.split(s).join(REDACTED)
      return clean(redact(raw)).slice(0, 240)
    }
    const zodText = zodSummary(error)
    const detail = scrub(zodText ?? failureDetail(error))
    const who = clean(server.name) || '(unnamed)'
    options.log?.('warn', `MCP check failed for ${who} at ${step}: ${detail || 'unknown error'}`)
    if (timedOut || (error instanceof McpError && error.code === ErrorCode.RequestTimeout))
      return { state: 'error', reason: 'timeout', step, seconds }
    if (endpointBlocked || error instanceof McpEndpointError) return resultError('cannot-connect')
    const code = !(error instanceof McpError) ? (error as { code?: unknown })?.code : undefined
    const httpCode = typeof code === 'number' && code >= 400 && code < 600 ? code : undefined
    const status = httpCode ?? (!zodText && !(error instanceof McpError) ? httpStatus : undefined)
    if (status === 401) return { state: 'needs-sign-in' }
    if (status !== undefined) return { state: 'error', reason: 'http', status }
    if (stdio) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
        return resultError('command-not-found')
      return resultError('exited', scrub(stderr.trimEnd().split(/\r?\n/).at(-1) ?? '') || undefined)
    }
    return resultError('cannot-connect', detail || undefined)
  } finally {
    abort.abort()
    await client.close().catch(() => {})
  }
}
