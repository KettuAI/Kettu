// Keeps the tests on this computer: a connection to any other address is refused before a name is
// looked up or a packet sent. `fetch`, `http`, `https`, WebSockets and TLS all connect through
// `net.Socket`, so refusing there covers them, and a test's own proxy or lookup that leads back to
// this computer keeps working. Child processes and native modules are out of its reach.
import { AsyncLocalStorage } from 'node:async_hooks'
import dns from 'node:dns'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import os from 'node:os'

/** What a test, or a file outside its tests, asked other computers for. */
export interface NetworkScope {
  /** The test's or the file's name, as the errors give it. */
  readonly name: string
  readonly refused: Error[]
  /** Why it may use the network, once it has said so. */
  allowed: string | null
  /** Whether its end was already checked, so that a later request has to be reported elsewhere. */
  ended: boolean
}

interface Guard {
  readonly scopes: AsyncLocalStorage<NetworkScope>
  /** The `fetch` a connection is made for, which knows the whole address. */
  readonly fetches: AsyncLocalStorage<string>
  /** Refused outside a test, or after the test that asked had ended. */
  readonly strays: Error[]
}

// One per process: files that share a worker each load this module again.
const GUARD = Symbol.for('kettu.test-network-guard')
const holder = globalThis as { [GUARD]?: Guard }
const guard = (holder[GUARD] ??= install())

function isLocal(host: string): boolean {
  const name = host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .replace(/^::ffff:(?=\d+\.)/, '')
  if (name === '' || name === 'localhost' || name.endsWith('.localhost')) return true
  if (net.isIPv4(name) && name.startsWith('127.')) return true
  if (name === '::1' || name === '0.0.0.0' || name === '::') return true
  return Object.values(os.networkInterfaces()).some((addresses) =>
    addresses?.some(({ address }) => address === name),
  )
}

/** Notes a request that leaves this computer; null when the test said it needs the network. */
function refuse(target: string): Error | null {
  const scope = guard.scopes.getStore()
  if (scope?.allowed) return null
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 50
  const error = Object.assign(
    new Error(
      `${scope?.name ?? 'Code outside a test'} asked for ${guard.fetches.getStore() ?? target}, ` +
        'which is not on this computer. Give it a fake, or call allowNetwork() in a test that ' +
        'really needs the network.',
    ),
    { code: 'ENETUNREACH' },
  )
  Error.stackTraceLimit = limit
  // Starts at the code that asked, not here.
  error.stack = error.stack
    ?.split('\n')
    .filter((line) => !line.includes('network-guard.mts'))
    .join('\n')
  if (scope && !scope.ended) scope.refused.push(error)
  else guard.strays.push(error)
  return error
}

type AnyFunction = (...args: unknown[]) => unknown
type LookupCallback = (error: Error | null, address?: unknown, family?: unknown) => void

/** A lookup of the caller's own may answer with this computer, so its answer decides. */
function checkedLookup(lookup: AnyFunction, port: unknown): AnyFunction {
  return (hostname, options, callback) =>
    lookup(hostname, options, ((error, address, family) => {
      const done = callback as LookupCallback
      if (error) return done(error)
      const found = (Array.isArray(address) ? address : [{ address }]) as { address: string }[]
      const outside = found.find((entry) => !isLocal(entry.address))
      const refusal = outside && refuse(`${String(hostname)}:${String(port)} (${outside.address})`)
      if (refusal) done(refusal)
      else done(null, address, family)
    }) satisfies LookupCallback)
}

function install(): Guard {
  const { nextTick } = process

  const socket = net.Socket.prototype as unknown as { connect: AnyFunction }
  const { connect } = socket
  socket.connect = function (this: net.Socket, ...args: unknown[]): unknown {
    // `net.connect` passes its arguments on as one array, already in order.
    const [first, second] = (Array.isArray(args[0]) ? args[0] : args) as unknown[]
    const options = (
      typeof first === 'object' && first !== null
        ? first
        : typeof first === 'string' && !/^\d+$/.test(first)
          ? { path: first }
          : { port: first, host: typeof second === 'string' ? second : undefined }
    ) as { path?: string | null; host?: string; port?: unknown; lookup?: AnyFunction }
    const host = options.host ?? ''
    if (options.path || isLocal(host)) return connect.apply(this, args)
    if (options.lookup && !net.isIP(host)) {
      options.lookup = checkedLookup(options.lookup, options.port)
      return connect.apply(this, args)
    }
    const refusal = refuse(`${host}:${String(options.port)}`)
    if (!refusal) return connect.apply(this, args)
    nextTick(() => this.destroy(refusal))
    return this
  }

  const { lookup } = dns
  const guardedLookup = (hostname: string, ...rest: unknown[]): unknown => {
    const refusal = net.isIP(hostname) || isLocal(hostname ?? '') ? null : refuse(hostname)
    if (!refusal) return (lookup as unknown as AnyFunction)(hostname, ...rest)
    nextTick(rest.at(-1) as LookupCallback, refusal)
    return {}
  }
  dns.lookup = Object.assign(guardedLookup, lookup) as typeof dns.lookup
  const { lookup: lookupPromise } = dns.promises
  dns.promises.lookup = (async (hostname: string, ...rest: unknown[]) => {
    const refusal = net.isIP(hostname) || isLocal(hostname ?? '') ? null : refuse(hostname)
    if (refusal) throw refusal
    return (lookupPromise as unknown as AnyFunction)(hostname, ...rest)
  }) as typeof dns.promises.lookup
  // Named imports of the two follow.
  syncBuiltinESMExports()

  const fetches = new AsyncLocalStorage<string>()
  const { fetch } = globalThis
  globalThis.fetch = (input, init) =>
    fetches.run(input instanceof Request ? input.url : String(input), () => fetch(input, init))

  return { scopes: new AsyncLocalStorage(), fetches, strays: [] }
}

/** Lets the running test reach other computers. Say why: it then fails whenever they do. */
export function allowNetwork(reason: string): void {
  const scope = guard.scopes.getStore()
  if (!scope) throw new Error('allowNetwork() works only inside a test')
  scope.allowed = reason
}

/** Fails with what was refused, whether or not the code that asked caught the error. */
function report(refused: Error[]): void {
  if (refused.length === 0) return
  if (refused.length === 1) throw refused[0]
  throw new AggregateError(refused, refused.map((error) => error.message).join('\n'))
}

/** Runs a test, then fails it when it asked for anything that is not on this computer. */
export async function guardNetwork(name: string, run: () => Promise<void>): Promise<void> {
  const scope: NetworkScope = { name, refused: [], allowed: null, ended: false }
  try {
    await guard.scopes.run(scope, run)
  } finally {
    scope.ended = true
  }
  report(scope.refused)
}

/** Fails for the requests that no running test could be failed for. */
export function reportStrays(): void {
  report(guard.strays.splice(0))
}
