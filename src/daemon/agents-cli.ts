// Local `kettu agents` CLI subcommand family: progressive-disclosure help, strict option parsing,
// loopback `mcp-bridge.txt` discovery/auth, and human + `--json` formatting.

import { constants as fsConstants } from 'node:fs'
import { lstat, open, readFile, stat } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  CLI_AGENTS_DEFAULT_TIMEOUT_SEC,
  CLI_AGENTS_MAX_TIMEOUT_SEC,
  CLI_AGENTS_PATH,
  type CliAgentsRpcRequest,
  type CliAgentsRpcResponse,
  type CliAgentsRpcResult,
  type CliHistoryResult,
  type CliListResult,
  type CliRunResult,
  type CliSendResult,
  type CliSessionsResult,
  type CliShowResult,
  type CliStatusResult,
  type CliWaitResult,
} from '@shared/cli-agents'
import { DATA_ENV, dataPath, HomeDirectoryError, safeHome } from './paths'
import { escapeControlChars, quoteCliValue as quote } from './terminal-text'

const CONNECT_FILE = 'mcp-bridge.txt'
const CONNECT_HEADER = 'kettu-mcp-bridge 1'
const CONNECT_LIMIT_BYTES = 4 * 1024
export const PROMPT_FILE_MAX_BYTES = 1024 * 1024
const RESPONSE_MAX_BYTES = 16 * 1024 * 1024
const NOT_RUNNING_CODE = 3
const TIMEOUT_EXIT_CODE = 124
const CONNECT_TIMEOUT_MS = 5_000
const DEFAULT_RPC_TIMEOUT_MS = 30_000

/** Optional environment variable overriding the Kettu data folder for `kettu agents`. */
export const CLI_DATA_ENV = 'KETTU_DATA'

export type AgentsSubcommand =
  'list' | 'run' | 'send' | 'wait' | 'show' | 'history' | 'sessions' | 'status' | 'on' | 'off'

export type AgentsCliCommand =
  | { kind: 'help'; subcommand?: AgentsSubcommand }
  | { kind: 'usage'; message: string; subcommand?: AgentsSubcommand }
  | { kind: 'status'; data?: string; json: boolean }
  | { kind: 'toggle'; enabled: boolean; json: boolean }
  | { kind: 'list'; host?: string; agent?: string; data?: string; json: boolean }
  | {
      kind: 'run'
      project: string
      agent: string
      model?: string
      effort?: string
      mode?: string
      title?: string
      host?: string
      prompt?: string
      promptFile?: string
      data?: string
      json: boolean
    }
  | {
      kind: 'send'
      id: string
      prompt?: string
      promptFile?: string
      now: boolean
      host?: string
      data?: string
      json: boolean
    }
  | {
      kind: 'wait'
      id: string
      turn?: number
      timeoutSec?: number
      host?: string
      data?: string
      json: boolean
    }
  | { kind: 'show'; id: string; host?: string; data?: string; json: boolean }
  | {
      kind: 'history'
      id: string
      before?: number
      limit?: number
      host?: string
      data?: string
      json: boolean
    }
  | {
      kind: 'sessions'
      project?: string
      query?: string
      archived: boolean
      limit?: number
      host?: string
      data?: string
      json: boolean
    }

export const AGENTS_HELP = `Usage: kettu agents <subcommand> [options]

Control local or paired Kettu agents over the existing local bridge key (no new port).
Requires explicit opt-in (\`cli.agents.enabled\`, off by default, independent of external MCP).
CLI sessions are strictly isolated: \`show\`, \`history\`, \`send\`, \`wait\`, and \`sessions\` only
access sessions created by \`kettu agents run\`.

Subcommands:
  list        List available agents, models, efforts, and startable modes
  run         Create a new CLI-owned session and send its first prompt
  send        Send a follow-up prompt to a CLI-owned session
  wait        Event-driven wait for a turn to finish, need approval, hold, error, or time out
  show        Show a CLI-owned session's status and full latest reply
  history     Read turn-based history of a CLI-owned session
  sessions    List sessions created by the CLI
  status      Show whether local CLI agent control is enabled
  on | off    Enable or disable local CLI agent control on the running daemon

Common options:
  --host <H>          Target local or paired host ID/name
  --data <dir>        Override Kettu data directory containing mcp-bridge.txt
  --json              Emit machine-readable JSON output
  -h, --help          Show help (use \`kettu agents <subcommand> --help\` for details)
`

export const AGENTS_SUBCOMMAND_HELP: Record<AgentsSubcommand, string> = {
  list: `Usage: kettu agents list [--agent <id>] [--host <H>] [--data <dir>] [--json]

List available agents on this computer or a paired host, including their models, efforts,
and startable permission modes (subject to non-escalating CLI permission ceilings).

Options:
  --agent <id>        Filter to a single agent ID (e.g. codex, claude-code)
  --host <H>          Target host ID or name (default: local)
  --data <dir>        Override Kettu data directory
  --json              Output JSON
  -h, --help          Show this help
`,
  run: `Usage: kettu agents run --project <dir> --agent <id> [options] (--prompt <text> | --prompt-file <file> | stdin)

Create a new CLI-owned session and start turn 1. Returns session ID and turn number.

Options:
  --project <dir>     Project path or registered project name (required)
  --agent <id>        Agent ID from \`kettu agents list\` (required)
  --model <id>        Optional model ID
  --effort <level>    Optional reasoning effort level
  --mode <mode>       Optional permission mode (never escalates to Full access)
  --title <text>      Optional session title
  --prompt <text>     Prompt text inline
  --prompt-file <f>   Read prompt from UTF-8 file (use '-' for stdin)
  --host <H>          Target host ID or name
  --data <dir>        Override Kettu data directory
  --json              Output JSON
  -h, --help          Show this help
`,
  send: `Usage: kettu agents send <id> [options] (--prompt <text> | --prompt-file <file> | stdin)

Send a follow-up prompt to a CLI-owned session. Returns delivery state (sent/queued/steered)
and the assigned turn number.

Options:
  --prompt <text>     Prompt text inline
  --prompt-file <f>   Read prompt from UTF-8 file (use '-' for stdin)
  --now               Steer or interrupt an active turn if supported
  --host <H>          Target host ID or name
  --data <dir>        Override Kettu data directory
  --json              Output JSON
  -h, --help          Show this help
`,
  wait: `Usage: kettu agents wait <id> [--turn <N>] [--timeout <S>] [--host <H>] [--data <dir>] [--json]

Event-driven wait until a CLI-owned session settles without client polling.
Returns status (\`completed\`, \`awaiting_permission\`, \`held\`, \`error\`, or \`timeout\`) and full reply.

Options:
  --turn <N>          Wait for a specific 1-based turn number
  --timeout <S>       Timeout in seconds (default: ${CLI_AGENTS_DEFAULT_TIMEOUT_SEC}, max: ${CLI_AGENTS_MAX_TIMEOUT_SEC})
  --host <H>          Target host ID or name
  --data <dir>        Override Kettu data directory
  --json              Output JSON
  -h, --help          Show this help

Exit codes:
  0                   completed, awaiting_permission, or held
  1                   error or refusal
  2                   usage error
  3                   Kettu is not running
  124                 timeout
`,
  show: `Usage: kettu agents show <id> [--host <H>] [--data <dir>] [--json]

Show current state, metadata, and the full latest reply of a CLI-owned session.

Options:
  --host <H>          Target host ID or name
  --data <dir>        Override Kettu data directory
  --json              Output JSON
  -h, --help          Show this help
`,
  history: `Usage: kettu agents history <id> [--before <N>] [--limit <L>] [--host <H>] [--data <dir>] [--json]

Read turn-based conversation history of a CLI-owned session.

Options:
  --before <N>        Read turns strictly before 1-based turn N
  --limit <L>         Maximum turns to return (1-20, default: 5)
  --host <H>          Target host ID or name
  --data <dir>        Override Kettu data directory
  --json              Output JSON
  -h, --help          Show this help
`,
  sessions: `Usage: kettu agents sessions [--project <dir>] [--query <text>] [--archived] [--limit <L>] [--host <H>] [--data <dir>] [--json]

List sessions created by the local CLI (newest first).

Options:
  --project <dir>     Filter by project path or name
  --query <text>      Filter by session title substring
  --archived          Include archived CLI sessions
  --limit <L>         Maximum sessions to return (1-200, default: 50)
  --host <H>          Target host ID or name
  --data <dir>        Override Kettu data directory
  --json              Output JSON
  -h, --help          Show this help
`,
  status: `Usage: kettu agents status [--data <dir>] [--json]

Show whether local CLI agent control (\`cli.agents.enabled\`) is enabled on the running Kettu host.
`,
  on: `Usage: kettu agents on [--json]

Enable local CLI agent control (\`cli.agents.enabled = true\`) on the running daemon.
`,
  off: `Usage: kettu agents off [--json]

Disable local CLI agent control (\`cli.agents.enabled = false\`) on the running daemon.
`,
}

const SUBCOMMANDS: ReadonlySet<string> = new Set<AgentsSubcommand>([
  'list',
  'run',
  'send',
  'wait',
  'show',
  'history',
  'sessions',
  'status',
  'on',
  'off',
])

const AGENT_OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  json: { type: 'boolean' },
  host: { type: 'string' },
  data: { type: 'string' },
  project: { type: 'string' },
  agent: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  mode: { type: 'string' },
  title: { type: 'string' },
  prompt: { type: 'string' },
  'prompt-file': { type: 'string' },
  now: { type: 'boolean' },
  turn: { type: 'string' },
  timeout: { type: 'string' },
  before: { type: 'string' },
  limit: { type: 'string' },
  query: { type: 'string' },
  archived: { type: 'boolean' },
} as const

type AgentOptionName = keyof typeof AGENT_OPTIONS

const ALLOWED_BY_SUBCOMMAND: Record<AgentsSubcommand, ReadonlySet<AgentOptionName>> = {
  status: new Set(['help', 'json', 'data']),
  on: new Set(['help', 'json']),
  off: new Set(['help', 'json']),
  list: new Set(['help', 'json', 'host', 'agent', 'data']),
  run: new Set([
    'help',
    'json',
    'host',
    'data',
    'project',
    'agent',
    'model',
    'effort',
    'mode',
    'title',
    'prompt',
    'prompt-file',
  ]),
  send: new Set(['help', 'json', 'host', 'data', 'prompt', 'prompt-file', 'now']),
  wait: new Set(['help', 'json', 'host', 'data', 'turn', 'timeout']),
  show: new Set(['help', 'json', 'host', 'data']),
  history: new Set(['help', 'json', 'host', 'data', 'before', 'limit']),
  sessions: new Set(['help', 'json', 'host', 'data', 'project', 'query', 'archived', 'limit']),
}

function parsePositiveIntOption(
  raw: string | undefined,
  flag: string,
  min: number,
  max: number,
): number | string | undefined {
  if (raw === undefined) return undefined
  if (!/^\d+$/.test(raw.trim())) {
    return `${quote(flag)} must be an integer from ${min} to ${max}`
  }
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return `${quote(flag)} must be an integer from ${min} to ${max}`
  }
  return value
}

function parseTimeoutOption(raw: string | undefined): number | string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    return `'--timeout' must be a positive number of seconds up to ${CLI_AGENTS_MAX_TIMEOUT_SEC}`
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0 || value > CLI_AGENTS_MAX_TIMEOUT_SEC) {
    return `'--timeout' must be a positive number of seconds up to ${CLI_AGENTS_MAX_TIMEOUT_SEC}`
  }
  return value
}

/**
 * Parses argv following `kettu agents` (i.e. `argv` is `process.argv.slice(3)`).
 */
export function parseAgentsCommand(argv: readonly string[]): AgentsCliCommand {
  if (argv.length === 0) return { kind: 'help' }
  if (argv[0] === 'help') {
    if (argv.length === 1) return { kind: 'help' }
    if (argv.length === 2 && SUBCOMMANDS.has(argv[1]!)) {
      return { kind: 'help', subcommand: argv[1] as AgentsSubcommand }
    }
    return { kind: 'usage', message: `Unknown agents subcommand ${quote(argv[1]!)}` }
  }

  const { tokens } = parseArgs({
    args: [...argv],
    options: AGENT_OPTIONS,
    allowPositionals: true,
    strict: false,
    tokens: true,
  })

  const given = new Map<AgentOptionName, { raw: string; value: string | undefined }>()
  const positionals: string[] = []
  for (const token of tokens) {
    if (token.kind === 'positional') {
      positionals.push(token.value)
    } else if (token.kind === 'option') {
      if (!Object.hasOwn(AGENT_OPTIONS, token.name)) {
        return { kind: 'usage', message: `Unknown option ${quote(token.rawName)}` }
      }
      const name = token.name as AgentOptionName
      if (AGENT_OPTIONS[name].type === 'boolean' && token.value !== undefined) {
        return { kind: 'usage', message: `${quote(token.rawName)} takes no value` }
      }
      if (AGENT_OPTIONS[name].type === 'string' && token.value === undefined) {
        return { kind: 'usage', message: `${quote(token.rawName)} takes a value` }
      }
      if (given.has(name)) {
        return { kind: 'usage', message: `${quote(token.rawName)} is given twice` }
      }
      given.set(name, { raw: token.rawName, value: token.value })
    }
  }

  const [rawSub, ...rest] = positionals
  if (given.has('help')) {
    if (rawSub && SUBCOMMANDS.has(rawSub)) {
      return { kind: 'help', subcommand: rawSub as AgentsSubcommand }
    }
    return { kind: 'help' }
  }
  if (!rawSub) return { kind: 'help' }
  if (!SUBCOMMANDS.has(rawSub)) {
    return { kind: 'usage', message: `Unknown agents subcommand ${quote(rawSub)}` }
  }
  const subcommand = rawSub as AgentsSubcommand
  const allowed = ALLOWED_BY_SUBCOMMAND[subcommand]
  for (const [name, { raw }] of given) {
    if (!allowed.has(name)) {
      return {
        kind: 'usage',
        message: `${quote(raw)} is not valid for kettu agents ${subcommand}`,
        subcommand,
      }
    }
  }

  const opt = (name: AgentOptionName): string | undefined => given.get(name)?.value
  const json = given.has('json')
  const data = opt('data')
  const host = opt('host')

  const extra = (at: number): AgentsCliCommand | null =>
    rest.length > at
      ? { kind: 'usage', message: `Unexpected argument ${quote(rest[at]!)}`, subcommand }
      : null

  switch (subcommand) {
    case 'status':
      return extra(0) ?? { kind: 'status', ...(data !== undefined ? { data } : {}), json }
    case 'on':
    case 'off':
      return extra(0) ?? { kind: 'toggle', enabled: subcommand === 'on', json }
    case 'list': {
      const bad = extra(0)
      if (bad) return bad
      const agent = opt('agent')
      return {
        kind: 'list',
        ...(host !== undefined ? { host } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(data !== undefined ? { data } : {}),
        json,
      }
    }
    case 'run': {
      const bad = extra(0)
      if (bad) return bad
      const project = opt('project')?.trim()
      if (!project) {
        return {
          kind: 'usage',
          message: "'--project' is required for kettu agents run",
          subcommand,
        }
      }
      const agent = opt('agent')?.trim()
      if (!agent) {
        return { kind: 'usage', message: "'--agent' is required for kettu agents run", subcommand }
      }
      const prompt = opt('prompt')
      const promptFile = opt('prompt-file')
      if (prompt !== undefined && promptFile !== undefined) {
        return {
          kind: 'usage',
          message: "'--prompt' and '--prompt-file' cannot be used together",
          subcommand,
        }
      }
      return {
        kind: 'run',
        project,
        agent,
        ...(opt('model') !== undefined ? { model: opt('model') } : {}),
        ...(opt('effort') !== undefined ? { effort: opt('effort') } : {}),
        ...(opt('mode') !== undefined ? { mode: opt('mode') } : {}),
        ...(opt('title') !== undefined ? { title: opt('title') } : {}),
        ...(host !== undefined ? { host } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(promptFile !== undefined ? { promptFile } : {}),
        ...(data !== undefined ? { data } : {}),
        json,
      }
    }
    case 'send': {
      const id = rest[0]?.trim()
      if (!id) return { kind: 'usage', message: 'Specify the session id to send to', subcommand }
      const bad = extra(1)
      if (bad) return bad
      const prompt = opt('prompt')
      const promptFile = opt('prompt-file')
      if (prompt !== undefined && promptFile !== undefined) {
        return {
          kind: 'usage',
          message: "'--prompt' and '--prompt-file' cannot be used together",
          subcommand,
        }
      }
      return {
        kind: 'send',
        id,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(promptFile !== undefined ? { promptFile } : {}),
        now: given.has('now'),
        ...(host !== undefined ? { host } : {}),
        ...(data !== undefined ? { data } : {}),
        json,
      }
    }
    case 'wait': {
      const id = rest[0]?.trim()
      if (!id) return { kind: 'usage', message: 'Specify the session id to wait on', subcommand }
      const bad = extra(1)
      if (bad) return bad
      const turn = parsePositiveIntOption(opt('turn'), '--turn', 1, Number.MAX_SAFE_INTEGER)
      if (typeof turn === 'string') return { kind: 'usage', message: turn, subcommand }
      const timeoutSec = parseTimeoutOption(opt('timeout'))
      if (typeof timeoutSec === 'string') return { kind: 'usage', message: timeoutSec, subcommand }
      return {
        kind: 'wait',
        id,
        ...(turn !== undefined ? { turn } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        ...(host !== undefined ? { host } : {}),
        ...(data !== undefined ? { data } : {}),
        json,
      }
    }
    case 'show': {
      const id = rest[0]?.trim()
      if (!id) return { kind: 'usage', message: 'Specify the session id to show', subcommand }
      const bad = extra(1)
      if (bad) return bad
      return {
        kind: 'show',
        id,
        ...(host !== undefined ? { host } : {}),
        ...(data !== undefined ? { data } : {}),
        json,
      }
    }
    case 'history': {
      const id = rest[0]?.trim()
      if (!id) {
        return { kind: 'usage', message: 'Specify the session id to read history for', subcommand }
      }
      const bad = extra(1)
      if (bad) return bad
      const before = parsePositiveIntOption(opt('before'), '--before', 1, Number.MAX_SAFE_INTEGER)
      if (typeof before === 'string') return { kind: 'usage', message: before, subcommand }
      const limit = parsePositiveIntOption(opt('limit'), '--limit', 1, 20)
      if (typeof limit === 'string') return { kind: 'usage', message: limit, subcommand }
      return {
        kind: 'history',
        id,
        ...(before !== undefined ? { before } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(host !== undefined ? { host } : {}),
        ...(data !== undefined ? { data } : {}),
        json,
      }
    }
    case 'sessions': {
      const bad = extra(0)
      if (bad) return bad
      const limit = parsePositiveIntOption(opt('limit'), '--limit', 1, 200)
      if (typeof limit === 'string') return { kind: 'usage', message: limit, subcommand }
      const project = opt('project')
      const query = opt('query')
      return {
        kind: 'sessions',
        ...(project !== undefined ? { project } : {}),
        ...(query !== undefined ? { query } : {}),
        archived: given.has('archived'),
        ...(limit !== undefined ? { limit } : {}),
        ...(host !== undefined ? { host } : {}),
        ...(data !== undefined ? { data } : {}),
        json,
      }
    }
  }
}

export interface BridgeConnectTarget {
  port: number
  key: string
  dataDir: string
}

/** Validates a loopback `http://127.0.0.1:<port>` URL strictly; the terminal key never leaves loopback. */
export function parseLoopbackBridgePort(rawUrl: string): number | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  if (parsed.username || parsed.password) return null
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return null
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null
  if (parsed.search || parsed.hash) return null
  if (!/^\d+$/.test(parsed.port)) return null
  const port = Number(parsed.port)
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535 ? port : null
}

/** Parses `mcp-bridge.txt` text into `{ port, key }`, returning null when malformed. */
export function parseBridgeConnectText(text: string): { port: number; key: string } | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines[0] !== CONNECT_HEADER) return null
  let url: string | null = null
  let key: string | null = null
  for (const line of lines.slice(1)) {
    if (line.startsWith('url=')) url = line.slice(4)
    else if (line.startsWith('key=')) key = line.slice(4)
  }
  if (!url || !key) return null
  if (/[\r\n\0]/.test(key)) return null
  const port = parseLoopbackBridgePort(url)
  if (port === null) return null
  return { port, key }
}

/**
 * Reads and validates `<dataDir>/mcp-bridge.txt` with the same security invariants as
 * `kettu-mcp-bridge`: must be a non-symlink regular file <= 4 KiB and owner-only (`0600`) on POSIX.
 */
export async function readBridgeConnectFile(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<
  { ok: true; target: BridgeConnectTarget } | { ok: false; missing: boolean; message: string }
> {
  const file = path.join(dataDir, CONNECT_FILE)
  let info
  try {
    info = await lstat(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return { ok: false, missing: true, message: 'Kettu is not running.' }
    }
    return {
      ok: false,
      missing: false,
      message: `Cannot read ${file}: ${(error as Error).message}`,
    }
  }
  if (!info.isFile() || info.size > CONNECT_LIMIT_BYTES) {
    return { ok: false, missing: false, message: `${file} is not a valid Kettu bridge file.` }
  }
  if (platform !== 'win32' && (info.mode & 0o077) !== 0) {
    return {
      ok: false,
      missing: false,
      message: `${file} can be read by other users, so it is not used.`,
    }
  }
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    return {
      ok: false,
      missing: false,
      message: `Cannot read ${file}: ${(error as Error).message}`,
    }
  }
  const parsed = parseBridgeConnectText(text)
  if (!parsed) {
    return { ok: false, missing: false, message: `${file} is not a valid Kettu bridge file.` }
  }
  return { ok: true, target: { ...parsed, dataDir } }
}

/** Desktop app default data directory, matching Electron `app.getPath('userData')` and `kettu-mcp-bridge`. */
export function desktopDataPath(input: {
  platform: NodeJS.Platform
  home?: string
  env: NodeJS.ProcessEnv
}): string | null {
  if (input.platform === 'darwin') {
    return input.home ? path.join(input.home, 'Library', 'Application Support', 'Kettu') : null
  }
  if (input.platform === 'win32') {
    const appData = input.env.APPDATA?.trim()
    return appData ? path.join(appData, 'Kettu') : null
  }
  const xdg = input.env.XDG_CONFIG_HOME?.trim()
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'Kettu')
  return input.home ? path.join(input.home, '.config', 'Kettu') : null
}

/** Candidate data directories checked to discover a running Desktop or Daemon Kettu instance. */
export function candidateBridgeDataDirs(input: {
  explicitData?: string
  platform: NodeJS.Platform
  home?: string
  env: NodeJS.ProcessEnv
  cwd: string
}): string[] {
  if (input.explicitData?.trim()) {
    return [path.resolve(input.cwd, input.explicitData.trim())]
  }
  const envData = input.env[CLI_DATA_ENV]?.trim()
  if (envData) {
    return [path.resolve(input.cwd, envData)]
  }
  const daemonOverride = input.env[DATA_ENV]?.trim()
  if (daemonOverride) {
    return [path.resolve(input.cwd, daemonOverride)]
  }
  const desktop = desktopDataPath(input)
  let daemon: string | null = null
  if (input.platform === 'darwin' || input.platform === 'linux') {
    try {
      daemon = dataPath(input)
    } catch (error) {
      if (!(error instanceof HomeDirectoryError)) throw error
    }
  }
  const preferDaemon =
    input.platform === 'linux' && !input.env.DISPLAY && !input.env.WAYLAND_DISPLAY
  const ordered = preferDaemon ? [daemon, desktop] : [desktop, daemon]
  const unique: string[] = []
  for (const dir of ordered) {
    if (dir && !unique.includes(dir)) unique.push(dir)
  }
  return unique
}

export class CliRpcNotRunningError extends Error {
  constructor(message = 'Kettu is not running. Open Kettu or start the daemon, then try again.') {
    super(message)
    this.name = 'CliRpcNotRunningError'
  }
}

export class CliRpcError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly httpStatus?: number,
  ) {
    super(message)
    this.name = 'CliRpcError'
  }
}

/** Sends one JSON RPC request to `127.0.0.1:<port>/cli/agents` authenticated by the bridge key. */
export function callCliAgentsRpc<T = CliAgentsRpcResult>(
  target: Pick<BridgeConnectTarget, 'port' | 'key'>,
  payload: CliAgentsRpcRequest,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<CliAgentsRpcResponse<T>> {
  const body = JSON.stringify(payload)
  const timeoutMs =
    options?.timeoutMs ??
    (payload.action === 'wait'
      ? Math.round((payload.timeoutSec ?? CLI_AGENTS_DEFAULT_TIMEOUT_SEC) * 1000) + 15_000
      : DEFAULT_RPC_TIMEOUT_MS)

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      clearTimeout(rpcTimer)
      options?.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    // eslint-disable-next-line kettu/one-way-out -- the host's MCP endpoint on this computer.
    const req = http.request(
      {
        host: '127.0.0.1',
        port: target.port,
        path: CLI_AGENTS_PATH,
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${target.port}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${target.key}`,
        },
      },
      (res) => {
        clearTimeout(connectTimer)
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total > RESPONSE_MAX_BYTES) {
            req.destroy()
            finish(() => reject(new CliRpcError('Kettu returned an oversized response.')))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim()
          let parsed: unknown
          try {
            parsed = text ? JSON.parse(text) : null
          } catch {
            const msg = text || `HTTP ${res.statusCode ?? 500}`
            finish(() => reject(new CliRpcError(msg, undefined, res.statusCode)))
            return
          }
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            typeof (parsed as { ok?: unknown }).ok === 'boolean'
          ) {
            finish(() => resolve(parsed as CliAgentsRpcResponse<T>))
            return
          }
          const msg =
            typeof parsed === 'object' &&
            parsed !== null &&
            typeof (parsed as { error?: { message?: unknown } }).error?.message === 'string'
              ? String((parsed as { error: { message: string } }).error.message)
              : text || `HTTP ${res.statusCode ?? 500}`
          finish(() => reject(new CliRpcError(msg, undefined, res.statusCode)))
        })
        res.on('error', (error) => {
          finish(() => reject(new CliRpcError(`Connection to Kettu ended: ${error.message}`)))
        })
      },
    )

    const onAbort = (): void => {
      req.destroy()
      finish(() => reject(new CliRpcError('Cancelled.', 'aborted')))
    }
    if (options?.signal?.aborted) {
      onAbort()
      return
    }
    options?.signal?.addEventListener('abort', onAbort, { once: true })

    const connectTimer = setTimeout(() => {
      req.destroy()
      finish(() => reject(new CliRpcNotRunningError()))
    }, CONNECT_TIMEOUT_MS)

    const rpcTimer = setTimeout(() => {
      req.destroy()
      finish(() => reject(new CliRpcError('Timed out waiting for Kettu response.')))
    }, timeoutMs)

    req.on('socket', (socket) => {
      socket.once('connect', () => clearTimeout(connectTimer))
    })

    req.on('error', (error: NodeJS.ErrnoException) => {
      if (
        error.code === 'ECONNREFUSED' ||
        error.code === 'ENOENT' ||
        error.code === 'EHOSTUNREACH'
      ) {
        finish(() => reject(new CliRpcNotRunningError()))
        return
      }
      finish(() => reject(new CliRpcError(`Cannot reach Kettu: ${error.message}`)))
    })

    req.end(body)
  })
}

class PromptTooLargeError extends Error {
  constructor(maxBytes: number, message = `Prompt exceeds maximum size (${maxBytes} bytes).`) {
    super(message)
    this.name = 'PromptTooLargeError'
  }
}

export async function readStreamUtf8(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
  tooLargeMessage?: string,
): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    total += buf.length
    if (total > maxBytes) {
      throw new PromptTooLargeError(maxBytes, tooLargeMessage)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

async function resolvePromptInput(
  input: { prompt?: string; promptFile?: string },
  io: { stdin: NodeJS.ReadableStream; stdinIsTTY: boolean; cwd: string },
): Promise<{ ok: true; text: string } | { ok: false; message: string; code: number }> {
  let raw: string
  if (input.prompt !== undefined) {
    raw = input.prompt
  } else if (input.promptFile !== undefined) {
    if (input.promptFile === '-') {
      try {
        raw = await readStreamUtf8(io.stdin, PROMPT_FILE_MAX_BYTES)
      } catch (error) {
        return { ok: false, message: (error as Error).message, code: 1 }
      }
    } else {
      const filePath = path.resolve(io.cwd, input.promptFile)
      const tooLargeMessage = `Prompt file exceeds maximum size (${PROMPT_FILE_MAX_BYTES} bytes).`
      let handle: Awaited<ReturnType<typeof open>> | null = null
      let streamOwnedByHandle = false
      try {
        // Reject non-regular files (devices, FIFOs, directories) and oversized files before opening.
        const pathInfo = await stat(filePath)
        if (!pathInfo.isFile()) {
          return {
            ok: false,
            message: `Prompt file must be a regular file: ${filePath}`,
            code: 2,
          }
        }
        if (pathInfo.size > PROMPT_FILE_MAX_BYTES) {
          return { ok: false, message: tooLargeMessage, code: 2 }
        }
        const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)
        handle = await open(filePath, openFlags)
        const fdInfo = await handle.stat()
        if (!fdInfo.isFile()) {
          return {
            ok: false,
            message: `Prompt file must be a regular file: ${filePath}`,
            code: 2,
          }
        }
        if (fdInfo.size > PROMPT_FILE_MAX_BYTES) {
          return { ok: false, message: tooLargeMessage, code: 2 }
        }
        const stream = handle.createReadStream({ highWaterMark: 64 * 1024 })
        streamOwnedByHandle = true
        try {
          raw = await readStreamUtf8(stream, PROMPT_FILE_MAX_BYTES, tooLargeMessage)
        } finally {
          stream.once('error', () => {})
          if (!stream.destroyed) stream.destroy()
          if (!stream.closed) {
            await new Promise<void>((resolve) => {
              stream.once('close', () => resolve())
            })
          }
        }
      } catch (error) {
        if (error instanceof PromptTooLargeError) {
          return { ok: false, message: error.message, code: 2 }
        }
        return {
          ok: false,
          message: `Cannot read prompt file ${filePath}: ${(error as Error).message}`,
          code: 1,
        }
      } finally {
        if (handle && !streamOwnedByHandle) {
          await handle.close().catch(() => {})
        }
      }
    }
  } else {
    if (io.stdinIsTTY) {
      return {
        ok: false,
        message: 'No prompt provided. Pass --prompt <text>, --prompt-file <file>, or pipe stdin.',
        code: 2,
      }
    }
    try {
      raw = await readStreamUtf8(io.stdin, PROMPT_FILE_MAX_BYTES)
    } catch (error) {
      return { ok: false, message: (error as Error).message, code: 1 }
    }
  }
  if (raw.trim() === '') {
    return { ok: false, message: 'Prompt must not be empty.', code: 2 }
  }
  return { ok: true, text: raw }
}

/** Resolves relative local project paths while preserving registered project names and remote paths. */
export function resolveCliProjectArg(
  rawProject: string,
  options: { host?: string; cwd: string; home?: string },
): string {
  const trimmed = rawProject.trim()
  if (options.host && options.host.trim() !== '') {
    const norm = options.host.trim().toLowerCase()
    if (norm !== 'local' && norm !== 'self' && norm !== 'this') return trimmed
  }
  if (trimmed === '~' && options.home) return options.home
  if ((trimmed.startsWith('~/') || trimmed.startsWith('~\\')) && options.home) {
    return path.join(options.home, trimmed.slice(2))
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('..\\') ||
    path.isAbsolute(trimmed)
  ) {
    return path.resolve(options.cwd, trimmed)
  }
  return trimmed
}

function formatAgentsList(data: CliListResult): string {
  const lines: string[] = []
  if (data.hostName) lines.push(`Host: ${data.hostName} (${data.hostId ?? 'local'})`)
  if (data.agents.length === 0) {
    lines.push('No agents available.')
  } else {
    for (const agent of data.agents) {
      const parts = [`${agent.id} (${agent.name}, ${agent.harness}) — ${agent.status}`]
      if (agent.modes.length > 0) {
        parts.push(`  modes: ${agent.modes.map((m) => m.id).join(', ')}`)
      }
      if (agent.models && agent.models.length > 0) {
        parts.push(
          `  models: ${agent.models
            .map((m) =>
              m.efforts && m.efforts.length > 0 ? `${m.id} [${m.efforts.join('/')}]` : m.id,
            )
            .join(', ')}`,
        )
      } else if (agent.efforts && agent.efforts.length > 0) {
        parts.push(`  efforts: ${agent.efforts.join(', ')}`)
      }
      lines.push(parts.join('\n'))
    }
  }
  return `${lines.join('\n')}\n`
}

function formatRunResult(data: CliRunResult): string {
  const lines = [
    `Session: ${data.id}`,
    `Turn: ${data.turn}`,
    `Agent: ${data.agent}`,
    `Status: ${data.held ? 'held' : data.status}`,
    `Project: ${data.projectPath}`,
  ]
  if (data.hostName) lines.push(`Host: ${data.hostName} (${data.hostId ?? 'local'})`)
  if (data.mode) lines.push(`Mode: ${data.mode.id}${data.modeLowered ? ' (lowered)' : ''}`)
  if (data.model) lines.push(`Model: ${data.model.id}`)
  if (data.effort) lines.push(`Effort: ${data.effort.id}`)
  if (data.held) {
    lines.push('Note: First message is held in Kettu waiting for user confirmation.')
  }
  return `${lines.join('\n')}\n`
}

function formatSendResult(data: CliSendResult): string {
  const lines = [`Session: ${data.id}`, `Delivered: ${data.delivered}`, `Turn: ${data.turn}`]
  if (data.reason) lines.push(`Reason: ${data.reason}`)
  if (data.hostName) lines.push(`Host: ${data.hostName} (${data.hostId ?? 'local'})`)
  return `${lines.join('\n')}\n`
}

function formatWaitResult(data: CliWaitResult): string {
  const lines = [`Session: ${data.id}`, `Status: ${data.status}`]
  if (data.turn !== null) lines.push(`Turn: ${data.turn}`)
  if (data.status === 'awaiting_permission') {
    lines.push(
      `Pending approvals: ${Math.max(1, data.permissionCount)} (review and approve in Kettu UI)`,
    )
  }
  if (data.status === 'held') {
    lines.push('Note: First message is held in Kettu waiting for user confirmation.')
  }
  if (data.error) lines.push(`Error: ${data.error}`)
  if (data.reply !== null && data.reply !== '') {
    lines.push('', data.reply)
  }
  return `${lines.join('\n')}\n`
}

function formatShowResult(data: CliShowResult): string {
  const lines = [
    `Session: ${data.id}`,
    `Title: ${data.title}`,
    `Agent: ${data.agent}`,
    `Status: ${data.held ? 'held' : data.status}${data.archived ? ' (archived)' : ''}`,
    `Project: ${data.projectPath}`,
    `Turns: ${data.totalTurns}`,
    `Updated: ${data.updatedAt}`,
  ]
  if (data.hostName) lines.push(`Host: ${data.hostName} (${data.hostId ?? 'local'})`)
  if (data.mode) lines.push(`Mode: ${data.mode.id}`)
  if (data.model) lines.push(`Model: ${data.model.id}`)
  if (data.effort) lines.push(`Effort: ${data.effort.id}`)
  if (data.permissionCount > 0) lines.push(`Pending approvals: ${data.permissionCount}`)
  if (data.error) lines.push(`Error: ${data.error}`)
  if (data.reply !== null && data.reply !== '') {
    lines.push('', data.reply)
  }
  return `${lines.join('\n')}\n`
}

function formatHistoryResult(data: CliHistoryResult): string {
  if (data.turns.length === 0) {
    return data.totalTurns === 0
      ? `Session ${data.id} has no turns yet.\n`
      : `No matching earlier turns (total: ${data.totalTurns}).\n`
  }
  const first = data.turns[0]!.number
  const last = data.turns[data.turns.length - 1]!.number
  const header =
    `Turns ${first}-${last} of ${data.totalTurns}` +
    (data.moreBefore !== null ? ` (earlier: --before ${data.moreBefore})` : '')
  const body = data.turns
    .map((turn) => `[Turn ${turn.number}, ${turn.agent}]\n${turn.text}`)
    .join('\n\n')
  return `${header}\n\n${body}\n`
}

function formatSessionsResult(data: CliSessionsResult): string {
  if (data.sessions.length === 0) {
    return 'No CLI-created sessions found.\n'
  }
  const lines = data.sessions.map(
    (s) =>
      `${s.id}  [${s.held ? 'held' : s.status}]  ${s.agent}  ${s.title}  (${s.projectPath})  ${s.updatedAt}`,
  )
  return `${lines.join('\n')}\n`
}

export interface RunAgentsCliDeps {
  stdin?: NodeJS.ReadableStream
  stdinIsTTY?: boolean
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  cwd?: string
  home?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** Daemon control toggle callback for `kettu agents on|off`. */
  toggleDaemonCliAgents?: (enabled: boolean) => Promise<{ enabled: boolean }>
  /** Injectable RPC transport for tests. */
  callRpc?: <T = CliAgentsRpcResult>(
    target: BridgeConnectTarget,
    payload: CliAgentsRpcRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<CliAgentsRpcResponse<T>>
}

/**
 * Executes a parsed `kettu agents` CLI command, returning its Unix exit code.
 */
export async function runAgentsCli(
  argv: readonly string[],
  deps: RunAgentsCliDeps = {},
): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => void process.stdout.write(text))
  const rawErr = deps.stderr ?? ((text: string) => void process.stderr.write(text))
  const writeErr = (text: string): void => rawErr(escapeControlChars(text, { keepNewlines: true }))
  const cwd = deps.cwd ?? process.cwd()
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const home = deps.home ?? safeHome(env)
  const stdin = deps.stdin ?? process.stdin
  const stdinIsTTY = deps.stdinIsTTY ?? process.stdin.isTTY === true
  const rpcCall = deps.callRpc ?? callCliAgentsRpc

  const command = parseAgentsCommand(argv)
  if (command.kind === 'help') {
    writeOut(command.subcommand ? AGENTS_SUBCOMMAND_HELP[command.subcommand] : AGENTS_HELP)
    return 0
  }
  if (command.kind === 'usage') {
    const hint = command.subcommand
      ? `kettu agents ${command.subcommand} --help`
      : 'kettu agents --help'
    writeErr(`kettu agents: ${escapeControlChars(command.message)}. Run ${hint} for usage.\n`)
    return 2
  }

  if (command.kind === 'toggle') {
    if (!deps.toggleDaemonCliAgents) {
      writeErr(
        'kettu agents: this can only be turned on or off in the Kettu app: "Command line" under Marketplace > Installed > Built into Kettu.\n',
      )
      return 1
    }
    try {
      const updated = await deps.toggleDaemonCliAgents(command.enabled)
      if (command.json) {
        writeOut(`${JSON.stringify(updated, null, 2)}\n`)
      } else {
        writeOut(`Local CLI agent control: ${updated.enabled ? 'on' : 'off'}\n`)
      }
      return 0
    } catch (error) {
      const err = error as Error & { code?: number }
      writeErr(`kettu agents: ${err.message}\n`)
      return typeof err.code === 'number' ? err.code : 1
    }
  }

  let payload: CliAgentsRpcRequest
  if (command.kind === 'status') {
    payload = { action: 'status' }
  } else if (command.kind === 'list') {
    payload = {
      action: 'list',
      ...(command.host ? { host: command.host } : {}),
      ...(command.agent ? { agent: command.agent } : {}),
    }
  } else if (command.kind === 'run') {
    const prompt = await resolvePromptInput(
      {
        ...(command.prompt !== undefined ? { prompt: command.prompt } : {}),
        ...(command.promptFile !== undefined ? { promptFile: command.promptFile } : {}),
      },
      { stdin, stdinIsTTY, cwd },
    )
    if (!prompt.ok) {
      writeErr(`kettu agents run: ${prompt.message}\n`)
      return prompt.code
    }
    payload = {
      action: 'run',
      project: resolveCliProjectArg(command.project, { host: command.host, cwd, home }),
      agent: command.agent,
      prompt: prompt.text,
      ...(command.model ? { model: command.model } : {}),
      ...(command.effort ? { effort: command.effort } : {}),
      ...(command.mode ? { mode: command.mode } : {}),
      ...(command.title ? { title: command.title } : {}),
      ...(command.host ? { host: command.host } : {}),
    }
  } else if (command.kind === 'send') {
    const prompt = await resolvePromptInput(
      {
        ...(command.prompt !== undefined ? { prompt: command.prompt } : {}),
        ...(command.promptFile !== undefined ? { promptFile: command.promptFile } : {}),
      },
      { stdin, stdinIsTTY, cwd },
    )
    if (!prompt.ok) {
      writeErr(`kettu agents send: ${prompt.message}\n`)
      return prompt.code
    }
    payload = {
      action: 'send',
      id: command.id,
      prompt: prompt.text,
      ...(command.now ? { now: true } : {}),
      ...(command.host ? { host: command.host } : {}),
    }
  } else if (command.kind === 'wait') {
    payload = {
      action: 'wait',
      id: command.id,
      ...(command.turn !== undefined ? { turn: command.turn } : {}),
      ...(command.timeoutSec !== undefined ? { timeoutSec: command.timeoutSec } : {}),
      ...(command.host ? { host: command.host } : {}),
    }
  } else if (command.kind === 'show') {
    payload = {
      action: 'show',
      id: command.id,
      ...(command.host ? { host: command.host } : {}),
    }
  } else if (command.kind === 'history') {
    payload = {
      action: 'history',
      id: command.id,
      ...(command.before !== undefined ? { before: command.before } : {}),
      ...(command.limit !== undefined ? { limit: command.limit } : {}),
      ...(command.host ? { host: command.host } : {}),
    }
  } else {
    payload = {
      action: 'sessions',
      ...(command.project
        ? { project: resolveCliProjectArg(command.project, { host: command.host, cwd, home }) }
        : {}),
      ...(command.query ? { query: command.query } : {}),
      ...(command.archived ? { archived: true } : {}),
      ...(command.limit !== undefined ? { limit: command.limit } : {}),
      ...(command.host ? { host: command.host } : {}),
    }
  }

  const dirs = candidateBridgeDataDirs({
    ...(command.data !== undefined ? { explicitData: command.data } : {}),
    platform,
    home,
    env,
    cwd,
  })
  if (dirs.length === 0) {
    writeErr(`kettu agents: ${new HomeDirectoryError().message}\n`)
    return 1
  }
  const targets: BridgeConnectTarget[] = []
  let fileError: string | null = null
  for (const dir of dirs) {
    const read = await readBridgeConnectFile(dir, platform)
    if (read.ok) {
      targets.push(read.target)
    } else if (!read.missing && fileError === null) {
      fileError = read.message
    }
  }
  if (targets.length === 0) {
    if (fileError) {
      writeErr(`kettu agents: ${fileError}\n`)
      return 1
    }
    writeErr(
      'kettu agents: Kettu is not running. Open Kettu or start the daemon, then try again.\n',
    )
    return NOT_RUNNING_CODE
  }

  let response: CliAgentsRpcResponse | null = null
  let lastNotRunning: CliRpcNotRunningError | null = null
  for (const target of targets) {
    try {
      response = await rpcCall(target, payload, { ...(deps.signal ? { signal: deps.signal } : {}) })
      break
    } catch (error) {
      if (error instanceof CliRpcNotRunningError) {
        lastNotRunning = error
        continue
      }
      if (error instanceof CliRpcError && error.code === 'aborted') {
        return 130
      }
      writeErr(`kettu agents: ${(error as Error).message}\n`)
      return 1
    }
  }

  if (response === null) {
    writeErr(
      `kettu agents: ${lastNotRunning?.message ?? 'Kettu is not running. Open Kettu or start the daemon, then try again.'}\n`,
    )
    return NOT_RUNNING_CODE
  }

  if (!response.ok) {
    // The shared session tools describe recovery in terms of MCP calls.
    const message = response.message
      .replace(/Call list_targets to inspect hosts\.$/, 'Run `kettu hosts` to list paired hosts.')
      .replace(
        /, as list_agents (?:names|gives) it\.$/,
        '. Run `kettu agents list` for available IDs.',
      )
      .replace(
        /\. Call list_agents\(host: "[^"]+"\) to (?:inspect|see) available agents\.$/,
        '. Run `kettu agents list --host <H>` for that host.',
      )
      .replace(
        /\. (?:Call )?list_agents (?:without agent |shows |gives |to inspect )[^.]+\.$/,
        '. Run `kettu agents list` to see available agents and options.',
      )
    writeErr(`kettu agents: ${message}\n`)
    return 1
  }

  if (command.json) {
    writeOut(`${JSON.stringify(response.data, null, 2)}\n`)
  } else {
    switch (command.kind) {
      case 'status': {
        const status = response.data as CliStatusResult
        writeOut(`Local CLI agent control: ${status.enabled ? 'on' : 'off'}\n`)
        break
      }
      case 'list':
        writeOut(formatAgentsList(response.data as CliListResult))
        break
      case 'run':
        writeOut(formatRunResult(response.data as CliRunResult))
        break
      case 'send':
        writeOut(formatSendResult(response.data as CliSendResult))
        break
      case 'wait':
        writeOut(formatWaitResult(response.data as CliWaitResult))
        break
      case 'show':
        writeOut(formatShowResult(response.data as CliShowResult))
        break
      case 'history':
        writeOut(formatHistoryResult(response.data as CliHistoryResult))
        break
      case 'sessions':
        writeOut(formatSessionsResult(response.data as CliSessionsResult))
        break
    }
  }

  if (command.kind === 'wait') {
    const waitResult = response.data as CliWaitResult
    if (waitResult.status === 'timeout') return TIMEOUT_EXIT_CODE
    if (waitResult.status === 'error') return 1
  }
  return 0
}
