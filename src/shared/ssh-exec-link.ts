// Which tool call each managed SSH command came from. A harness records its own call of
// `ssh_exec` and Kettu records the command's outcome beside it, so a thread draws both as the
// call's one row. Both are read as stored, so earlier sessions link the same way.

import { displayMcpCallsOf, KETTU_SERVER, kettuGatewayCallOf, parseJsonToolInput } from './mcp-call'
import type { SshExecEntry, ThreadEntry, ToolEntry } from './thread'

const SSH_EXEC_TOOL = 'ssh_exec'
const GATEWAY_TOOL = 'call_kettu_tool'

interface SshExecCall {
  /** What the call runs, null when its input is a script, or too long to have been sent. */
  command: string | null
  servers: readonly string[] | null
}

/** The two-way links of one thread, and the commands that belong to no call. */
export interface SshExecLinks {
  execOf: ReadonlyMap<string, string>
  callOf: ReadonlyMap<string, string>
}

export const NO_SSH_LINKS: SshExecLinks = { execOf: new Map(), callOf: new Map() }

/** How a command stands: `stopped` ended without running everywhere and without a failure. */
export type SshExecState = 'running' | 'ok' | 'failed' | 'stopped'

export function sshExecStateOf(entry: SshExecEntry): SshExecState {
  if (entry.phase !== 'settled') return 'running'
  const outcome = entry.outcome
  if (!outcome || !('nodes' in outcome)) return 'stopped'
  const { nodes } = outcome
  if (nodes.some((node) => node.status === 'failed' || node.status === 'timeout')) return 'failed'
  return outcome.kind === 'done' &&
    nodes.length > 0 &&
    nodes.every((node) => node.status === 'ok' && !node.exitCode)
    ? 'ok'
    : 'stopped'
}

/**
 * Whether the call's row says all there is, so the outcome draws nothing of its own. A question
 * for the user always shows, and so does the progress of a command over several servers.
 */
export function sshExecFoldsIntoCall(entry: SshExecEntry): boolean {
  return entry.phase === 'settled' || (entry.phase === 'rolling' && entry.targets.length === 1)
}

const callCache = new WeakMap<ToolEntry, { call: SshExecCall | null }>()

/** The call of `ssh_exec` a tool entry records, as any harness titles it; null for other calls. */
export function sshExecCallOf(entry: ToolEntry): SshExecCall | null {
  // Nearly every call is another tool's, told by its title without reading its input.
  if (!/ssh_exec|call_kettu_tool|call_mcp_tool/.test(entry.title)) return null
  let cached = callCache.get(entry)
  if (!cached) {
    cached = { call: readCall(entry) }
    callCache.set(entry, cached)
  }
  return cached.call
}

function readCall({ title, rawInput }: ToolEntry): SshExecCall | null {
  const gateway = kettuGatewayCallOf(title, rawInput)
  if (gateway) return gateway.tool === SSH_EXEC_TOOL ? callFrom(gateway.arguments) : null
  if (title.trim() === SSH_EXEC_TOOL) return callFromInput(rawInput)
  const shown = displayMcpCallsOf(title, rawInput)
  if (shown?.calls.length !== 1) return null
  const [call] = shown.calls
  if (call!.server !== KETTU_SERVER) return null
  // The gateway's input is absent only when it was too long to send.
  if (call!.tool === GATEWAY_TOOL && rawInput === undefined) return UNREAD
  if (call!.tool !== SSH_EXEC_TOOL) return null
  if (!call!.direct) return UNREAD
  return shown.unwrappedArgs ? callFrom(shown.unwrappedArgs) : callFromInput(rawInput)
}

const UNREAD: SshExecCall = { command: null, servers: null }

function callFrom(args: Record<string, unknown>): SshExecCall {
  const { command, servers } = args
  return {
    command: typeof command === 'string' ? command : null,
    servers: Array.isArray(servers)
      ? servers.filter((server): server is string => typeof server === 'string')
      : null,
  }
}

/** Hosts keep a call's input as its JSON, or as the command alone. */
function callFromInput(rawInput: string | undefined): SshExecCall {
  if (!rawInput) return UNREAD
  const args = parseJsonToolInput(rawInput)
  return args && 'command' in args ? callFrom(args) : { command: rawInput, servers: null }
}

function namesTargets(call: SshExecCall, exec: SshExecEntry): boolean {
  return (
    call.servers !== null &&
    call.servers.length === exec.targets.length &&
    exec.targets.every(({ id, alias }) => call.servers!.some((s) => s === id || s === alias))
  )
}

interface Call extends SshExecCall {
  id: string
  at: number
}

/**
 * Links each command to its call within its turn: the nearest call before it that ran the same
 * command, on the same servers when several did; else the call it was recorded after, when that
 * one's input cannot be read and no other command claims it; else the first call after it.
 */
export function linkSshExecs(
  order: readonly string[],
  byId: Readonly<Record<string, ThreadEntry>>,
): SshExecLinks {
  const execOf = new Map<string, string>()
  const callOf = new Map<string, string>()
  let calls: Call[] = []
  let execs: { entry: SshExecEntry; at: number }[] = []

  const linkTurn = (): void => {
    const take = (exec: SshExecEntry, call: Call | undefined): void => {
      if (!call) return
      execOf.set(call.id, exec.id)
      callOf.set(exec.id, call.id)
    }
    const free = (call: Call): boolean => !execOf.has(call.id)
    for (const { entry, at } of execs) {
      const same = calls.filter((c) => c.at < at && free(c) && c.command === entry.command)
      take(entry, same.findLast((c) => namesTargets(c, entry)) ?? same.at(-1))
    }
    for (const { entry } of execs) {
      if (callOf.has(entry.id) || entry.after === null) continue
      const call = calls.find((c) => c.id === entry.after && c.command === null)
      if (call && execs.filter((other) => other.entry.after === call.id).length === 1) {
        take(entry, call)
      }
    }
    for (const { entry, at } of execs) {
      if (callOf.has(entry.id)) continue
      take(
        entry,
        calls.find((c) => c.at > at && free(c) && c.command === entry.command),
      )
    }
    calls = []
    execs = []
  }

  order.forEach((id, at) => {
    const entry = byId[id]
    if (entry?.kind === 'user' && !entry.steered && !entry.approval) linkTurn()
    else if (entry?.kind === 'ssh_exec') execs.push({ entry, at })
    else if (entry?.kind === 'tool') {
      const call = sshExecCallOf(entry)
      if (call) calls.push({ ...call, id, at })
    }
  })
  linkTurn()
  return { execOf, callOf }
}

/**
 * The signature character of an entry that belongs to an SSH command, null to keep its own: `k` a
 * call that succeeded on every server, `K` one that runs, failed or was stopped, and `x`, hidden,
 * an outcome its call's row shows.
 */
export function sshExecChar(
  entry: ThreadEntry | undefined,
  byId: Readonly<Record<string, ThreadEntry>>,
  links: SshExecLinks,
): 'k' | 'K' | 'x' | null {
  if (entry?.kind === 'ssh_exec') {
    return links.callOf.has(entry.id) && sshExecFoldsIntoCall(entry) ? 'x' : null
  }
  // A call that waits for permission keeps its card.
  if (entry?.kind !== 'tool' || entry.permission || !sshExecCallOf(entry)) return null
  const exec = byId[links.execOf.get(entry.id) ?? '']
  if (exec?.kind === 'ssh_exec') return sshExecStateOf(exec) === 'ok' ? 'k' : 'K'
  // One refused before it ran has no outcome of Kettu's; an ended one without folds as other work.
  return entry.status === 'completed' || entry.status === 'cancelled' ? null : 'K'
}
