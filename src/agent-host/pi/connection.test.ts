// The Pi connection against a scripted `pi --mode rpc`: how each session's process is started,
// what a turn resolves with, and what is sent to pi, with events recorded from pi 1.5.2 and 0.81.0.

import type { ChildProcess } from 'node:child_process'
import type { ModelProvider } from '@shared/agent-host'
import type { ModelProvider as CustomModelProvider } from '@shared/providers'
import { EventEmitter } from 'node:events'
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import { PI } from '../agents/pi'
import {
  AgentRequestError,
  RewindPointMissingError,
  type McpServer,
  type PermissionAnswer,
  type PermissionRequest,
  type RequeuedMessage,
  type SessionTarget,
  type ToolStop,
} from '../connection'
import type { HostedSpawnOptions } from '../driver'
import { buildSessionProviderLaunch } from '../providers/adapters'
import { newTurnScope, type MapperEffect } from '../session-updates'
import {
  dialogTimeout,
  PiConnection,
  promptMessage,
  turnError,
  type PiLaunchDeps,
} from './connection'
import {
  EXIT_PLAN_TITLE,
  EXIT_PLAN_TOOL,
  NAVIGATE_COMMAND,
  NAVIGATE_READY_STATUS,
  NAVIGATE_STATUS,
  NAVIGATE_VARIABLE,
  PERMISSION_AUTO_ALLOW_VARIABLE,
  PERMISSION_ENFORCED_VARIABLE,
  PERMISSION_GATE_VARIABLE,
  PERMISSION_MODES_VARIABLE,
  PERMISSION_NONCE_VARIABLE,
  TOOL_CHECK_TITLE,
  TOOL_CHECK_VARIABLE,
  PERMISSION_TITLE,
  PLAN_CHECK_TITLE,
  PROJECT_TRUST_VARIABLE,
  PROVIDERS_VARIABLE,
  SCOPE_VARIABLE,
  SERVERS_VARIABLE,
  SKILL_ROOTS_FILE_VARIABLE,
} from './extension'
import { estimateWindowsCommandLineLength } from './windows-launch'
import { PiRpc } from './rpc'
import { PI_SESSION_ALLOW_OPTION_ID } from './policy'
import { resolvedScopeAnswer, scopeAnswer } from '../routines/scope'
import stored from './fixtures/entries.json'
import old from './fixtures/old-081.json'
import failed from './fixtures/provider-error.json'
import reply from './fixtures/reply.json'
import { readJsonLines } from './jsonl'
import type { PiEntry } from './protocol'
import { folderName } from './session-files'
import {
  piSubagentSessionId,
  SUBAGENT_ASYNC_PREFIX,
  SUBAGENT_ASYNC_WIDGET_KEY,
  SUBAGENT_INSPECT_PREFIX,
  SUBAGENT_INSPECT_WIDGET_KEY,
} from './subagents'

type Command = Record<string, unknown> & { type: string; id?: string }
type Handler = (command: Command, pi: FakePi) => unknown

const MODELS = [
  { provider: 'example', id: 'small-model', name: 'Small', contextWindow: 1_000_000 },
  { provider: 'example', id: 'big/model', name: 'Big', contextWindow: 512_000 },
]

/** A process that answers pi's commands as scripted and sends the events it is told to. */
class FakePi extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  signalCode: string | null = null
  readonly commands: Command[] = []
  /** Events a `prompt` sends once pi accepted it, one list per prompt. */
  readonly runs: unknown[][] = []
  state: Record<string, unknown> = {
    model: MODELS[0],
    thinkingLevel: 'high',
    isStreaming: false,
    sessionId: 'pi-session-1',
    autoCompactionEnabled: true,
    messageCount: 0,
  }
  models: unknown[] = MODELS
  queue: string[] = []
  readonly handlers: Record<string, Handler> = {
    get_state: () => this.state,
    get_available_models: () => ({ models: this.models }),
    get_available_thinking_levels: () => ({ levels: ['low', 'high', 'max'] }),
    get_commands: () => ({
      commands: [{ name: 'skill:lint', description: 'Lint the code', source: 'skill' }],
    }),
    get_session_stats: () => ({
      cost: 0.002,
      contextUsage: { tokens: 3216, contextWindow: 1_000_000, percent: 0.3 },
    }),
    get_entries: () => ({ entries: [], leafId: null }),
    prompt: () => {
      const run = this.runs.shift()
      if (run) setImmediate(() => this.send(...run))
      return { disposition: 'started' }
    },
    steer: (command) => {
      this.queue.push(String(command.message))
      this.send({ type: 'queue_update', steering: [...this.queue], followUp: [] })
      return { disposition: 'queued' }
    },
    clear_queue: () => ({ steering: this.queue.splice(0), followUp: [] }),
    abort: () => {
      this.send({ type: 'agent_settled', aborted: true })
      return undefined
    },
    set_model: (command) => {
      const model = (this.models as { provider?: string; id?: string }[]).find(
        (m) => m.provider === command.provider && m.id === command.modelId,
      )
      if (!model)
        throw new Error(`Model not found: ${String(command.provider)}/${String(command.modelId)}`)
      this.state = { ...this.state, model }
      return model
    },
    set_thinking_level: (command) => {
      this.state = { ...this.state, thinkingLevel: command.level }
      return undefined
    },
  }

  constructor(
    readonly options: HostedSpawnOptions,
    script?: (pi: FakePi) => void,
  ) {
    super()
    script?.(this)
    void readJsonLines(this.stdin, {
      record: (value) => this.take(value as Command),
      garbage: () => {},
    }).then(() => this.exit(0))
    options.signal?.addEventListener('abort', () => this.exit(0))
  }

  send(...events: unknown[]): void {
    for (const event of events) this.stdout.write(`${JSON.stringify(event)}\n`)
  }

  exit(code: number | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return
    if (code === null) this.signalCode = 'SIGTERM'
    else this.exitCode = code
    this.stdout.end()
    this.emit('exit', code, this.signalCode)
  }

  kill(): boolean {
    this.exit(null)
    return true
  }

  sent(type: string): Command[] {
    return this.commands.filter((command) => command.type === type)
  }

  private take(command: Command): void {
    this.commands.push(command)
    if (command.type === 'extension_ui_response') return
    const handler = this.handlers[command.type]
    const answer = { id: command.id, type: 'response', command: command.type }
    if (!handler) {
      this.send({ ...answer, success: false, error: `Unknown command: ${command.type}` })
      return
    }
    try {
      const data = handler(command, this)
      this.send({ ...answer, success: true, ...(data === undefined ? {} : { data }) })
    } catch (error) {
      this.send({ ...answer, success: false, error: (error as Error).message })
    }
  }
}

function freshThread(): ThreadState {
  return threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'pi',
      projectPath: '/work/app',
      acpSessionId: 'pi-session-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
}

interface Watched {
  target: SessionTarget
  thread(): ThreadState
  entries(): ThreadEntry[]
  effects: MapperEffect[]
  asked: PermissionRequest[]
  /** Each list of messages handed back to the session's queue, in order. */
  requeued: RequeuedMessage[][]
}

/** A session's target that keeps the thread, and answers what is asked with `answer`. */
function watch(
  answer: (
    request: PermissionRequest,
    signal: AbortSignal,
  ) => Promise<PermissionAnswer> = async () => 'cancelled',
): Watched {
  let thread = freshThread()
  const scope = newTurnScope()
  const effects: MapperEffect[] = []
  const asked: PermissionRequest[] = []
  const requeued: RequeuedMessage[][] = []
  let n = 0
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 5_000 + n,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (out) => {
      thread = applyPatches(thread, out.patches)
      effects.push(...out.effects)
    },
    requestPermission: (request, signal) => {
      thread = applyPatches(thread, request.output.patches)
      asked.push(request)
      return answer(request, signal)
    },
    send: () => {},
    requeue: (texts) => requeued.push([...texts]),
    startMode: () => null,
  }
  return {
    target,
    thread: () => thread,
    entries: () => threadEntries(thread),
    effects,
    asked,
    requeued,
  }
}

const dirs: string[] = []
const connections: PiConnection[] = []

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.close()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-pi-rpc-')))
  dirs.push(dir)
  return dir
}

interface Setup {
  connection: PiConnection
  spawned: FakePi[]
  /** Pi's agent folder, whose `sessions` hold the session files. */
  agentDir: string
  cwd: string
  logs: string[]
  /** Each list of providers the connection reported, in order. */
  providers: ModelProvider[][]
}

async function connect(
  options: {
    version?: string | null
    script?: (pi: FakePi, index: number) => void
    env?: Record<string, string>
    piPermissionModes?: boolean | (() => boolean)
    toolPlugins?: () => boolean
    platform?: Platform
    command?: string
    launchDeps?: PiLaunchDeps
  } = {},
): Promise<Setup> {
  const root = await tempDir()
  const agentDir = options.env?.PI_CODING_AGENT_DIR ?? path.join(root, 'agent')
  const cwd = path.join(root, 'project')
  await mkdir(cwd, { recursive: true })
  const spawned: FakePi[] = []
  const logs: string[] = []
  const providers: ModelProvider[][] = []
  const command = options.command ?? '/usr/local/bin/pi'
  const connection = new PiConnection(
    {
      def: PI,
      hooks: {
        traffic: () => {},
        account: () => {},
        modelProviders: (listed) => providers.push(listed),
        ignored: () => {},
        log: (_level, message) => logs.push(message),
      },
      spec: {
        command,
        args: ['--mode', 'rpc'],
        env: {},
        shell: false,
        display: { command: 'pi', args: ['--mode', 'rpc'], env: {} },
      },
      env: { HOME: root, PI_CODING_AGENT_DIR: agentDir, ...options.env },
      ...(options.platform ? { platform: options.platform } : {}),
      spawn: (spawnOptions) => {
        const index = spawned.length
        const pi = new FakePi(spawnOptions, (fake) => {
          // As pi does: the session a file or an id names, else one of its own.
          const { args } = spawnOptions
          const file = args.includes('--session') ? args[args.indexOf('--session') + 1]! : null
          const named = args.includes('--session-id')
            ? args[args.indexOf('--session-id') + 1]!
            : null
          const sessionId =
            named ??
            (file ? path.basename(file, '.jsonl').split('_').pop()! : `pi-session-${index + 1}`)
          fake.state = {
            ...fake.state,
            sessionId,
            sessionFile: file ?? path.join(agentDir, 'sessions', 'x', `t_${sessionId}.jsonl`),
          }
          options.script?.(fake, index)
        })
        spawned.push(pi)
        return pi as unknown as ChildProcess
      },
      cliVersion: options.version === undefined ? '1.5.2' : options.version,
      kettuDir: path.join(root, 'extensions'),
      ...(options.piPermissionModes !== undefined
        ? {
            piPermissionModes:
              typeof options.piPermissionModes === 'function'
                ? options.piPermissionModes
                : () => options.piPermissionModes === true,
          }
        : {}),
      ...(options.toolPlugins ? { toolPlugins: options.toolPlugins } : {}),
    },
    options.launchDeps,
  )
  connections.push(connection)
  await connection.initialize()
  return { connection, spawned, agentDir, cwd, logs, providers }
}

/** Writes a session file as pi names and starts one, in the folder of the working directory. */
async function sessionFile(setup: Setup, id: string, prompt?: string): Promise<string> {
  const dir = path.join(setup.agentDir, 'sessions', folderName(setup.cwd))
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, `2026-11-19T10-00-00-000Z_${id}.jsonl`)
  const lines: unknown[] = [
    { type: 'session', version: 3, id, timestamp: '2026-11-19T10:00:00.000Z', cwd: setup.cwd },
  ]
  if (prompt) {
    lines.push({
      type: 'message',
      id: 'a1',
      parentId: null,
      timestamp: '2026-11-19T10:00:05.000Z',
      message: { role: 'user', content: [{ type: 'text', text: prompt }] },
    })
  }
  await writeFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''))
  return file
}

const text = (value: string) => [{ type: 'text' as const, text: value }]
const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

/** Waits until `met` holds, for what takes a file read or a process start to come about. */
async function until(met: () => boolean): Promise<void> {
  for (let tries = 0; tries < 500 && !met(); tries++) await tick()
  if (!met()) throw new Error('The condition never held')
}

const KETTU: McpServer = {
  type: 'http',
  name: 'kettu',
  url: 'http://127.0.0.1:4100/mcp',
  headers: [{ name: 'Authorization', value: 'Bearer session-token' }],
  secret: true,
}

describe('starting a session', () => {
  it('hands pi each enabled skill folder via extension manifest without --skill argv bloat (#7456)', async () => {
    const { connection, spawned, cwd } = await connect()
    const enabledSkills = Array.from(
      { length: 160 },
      (_, i) =>
        `C:\\Users\\alice\\AppData\\Roaming\\Kettu\\marketplace\\skills\\local-00000000-0000-0000-0000-${String(i).padStart(12, '0')}-abcdef12`,
    )
    const opened = await connection.newSession(cwd, {
      skillRoots: [...enabledSkills, enabledSkills[0]!],
    })
    const { command, args, env } = spawned[0]!.options
    // Zero --skill flags on argv: total command line stays tiny regardless of skill count.
    expect(args).not.toContain('--skill')
    expect(estimateWindowsCommandLineLength(command, args, true)).toBeLessThan(1_000)

    const manifestFile = env[SKILL_ROOTS_FILE_VARIABLE]
    expect(manifestFile).toBeTruthy()
    const written = JSON.parse(await readFile(manifestFile!, 'utf8')) as string[]
    // Delivers every enabled skill folder in order (deduplicated) without widening to a shared parent.
    expect(written).toEqual(enabledSkills)
    expect(written).not.toContain('C:\\Users\\alice\\AppData\\Roaming\\Kettu\\marketplace\\skills')

    // Closing the session cleans up the manifest file even if the Pi process never unlinked it.
    await connection.closeSession(opened.sessionId)
    let removed = false
    for (let i = 0; i < 500 && !removed; i++) {
      removed = await access(manifestFile!).then(
        () => false,
        () => true,
      )
      if (!removed) await tick()
    }
    expect(removed).toBe(true)

    // Hidden side sessions with skills load Kettu's extension solely for the manifest, while
    // side sessions without skills or custom provider keep omitting `-e`.
    const sidePlain = await connection.newSession(cwd, { hidden: 'side' })
    expect(spawned[1]!.options.args).not.toContain('-e')
    await connection.removeHidden(sidePlain.sessionId, () => {})

    const sideWithSkills = await connection.newSession(cwd, {
      hidden: 'side',
      skillRoots: enabledSkills.slice(0, 3),
    })
    expect(spawned[2]!.options.args).toContain('-e')
    expect(spawned[2]!.options.args).not.toContain('--skill')
    const sideManifest = spawned[2]!.options.env[SKILL_ROOTS_FILE_VARIABLE]
    expect(JSON.parse(await readFile(sideManifest!, 'utf8'))).toEqual(enabledSkills.slice(0, 3))
    await connection.removeHidden(sideWithSkills.sessionId, () => {})
  })

  it('unwraps transparent Windows pi.cmd shims and guards legacy --skill argv length (#7456)', async () => {
    const piCmd = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\pi.cmd'
    const piJs =
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js'
    const nodeExe = 'C:\\Program Files\\nodejs\\node.exe'
    const npmShim =
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\r\n'
    const files = new Map([
      [piCmd.toLowerCase(), npmShim],
      [piJs.toLowerCase(), '// cli.js'],
      [nodeExe.toLowerCase(), 'MZ'],
    ])
    const shimDeps = {
      readText: async (file: string) => {
        const hit = files.get(file.toLowerCase())
        if (hit === undefined) throw new Error('ENOENT')
        return hit
      },
      isFile: async (file: string) => files.has(file.toLowerCase()),
      isExecutable: async (file: string) => files.has(file.toLowerCase()),
    }

    const modern = await connect({
      version: '1.10.0',
      platform: 'win32',
      command: piCmd,
      env: { PATH: 'C:\\Program Files\\nodejs', USERPROFILE: 'C:\\Users\\alice' },
      launchDeps: { shimDeps },
    })
    await modern.connection.newSession(modern.cwd, {
      skillRoots: ['C:\\Users\\alice\\skills\\s1', 'C:\\Users\\alice\\skills\\s2'],
    })
    expect(modern.spawned[0]!.options.command).toBe(nodeExe)
    expect(modern.spawned[0]!.options.args[0]).toBe(piJs)
    expect(modern.spawned[0]!.options.args).not.toContain('--skill')

    // Legacy Pi < 1.0.0 without extension falls back to --skill for small lists,
    // and fails fast with an actionable error instead of overflowing cmd.exe for huge lists.
    const legacy = await connect({
      version: '0.99.2',
      platform: 'win32',
      command: piCmd,
      env: { PATH: 'C:\\Empty', USERPROFILE: 'C:\\Users\\alice' },
      launchDeps: { shimDeps },
    })
    await legacy.connection.newSession(legacy.cwd, {
      skillRoots: ['/data/skills/a', '/data/skills/b'],
    })
    expect(
      legacy.spawned[0]!.options.args.filter(
        (_, i) => legacy.spawned[0]!.options.args[i - 1] === '--skill',
      ),
    ).toEqual(['/data/skills/a', '/data/skills/b'])

    const tooManySkills = Array.from(
      { length: 124 },
      (_, i) =>
        `C:\\Users\\alice\\AppData\\Roaming\\Kettu\\marketplace\\skills\\local-00000000-0000-0000-0000-${String(i).padStart(12, '0')}-abcdef12`,
    )
    await expect(
      legacy.connection.newSession(legacy.cwd, { skillRoots: tooManySkills }),
    ).rejects.toThrow(/too long|长度上限/)
    // Guard fires before spawning a doomed cmd.exe process.
    expect(legacy.spawned).toHaveLength(1)
  })

  it('decodes Windows GBK stderr bytes cleanly while leaving valid UTF-8 stderr untouched (#7456)', async () => {
    const gbkBytes = Buffer.from('c3fcc1eed0d0ccabb3a4a1a30d0a', 'hex')
    const gbkNoNewline = Buffer.from('c3fcc1eed0d0ccabb3a4a1a3', 'hex')
    const utf8Bytes = Buffer.from('请配置 API key，或用 OAuth 登录一个模型厂商。\n', 'utf8')
    let attempt = 0
    const { connection, cwd } = await connect({
      platform: 'win32',
      launchDeps: { windowsStderrEncoding: 'gb18030' },
      script: (pi) => {
        attempt++
        const current = attempt
        pi.handlers.get_state = () => {
          if (current === 1) pi.stderr.write(gbkBytes)
          else if (current === 2) pi.stderr.write(gbkNoNewline)
          else pi.stderr.write(utf8Bytes)
          setImmediate(() => pi.exit(1))
          throw new Error('never sent')
        }
        pi.send = () => {}
      },
    })

    const err1 = await connection.newSession(cwd).catch((error: unknown) => error)
    expect((err1 as Error).message).toContain('命令行太长。')
    expect((err1 as Error).message).not.toContain('\uFFFD')

    const err2 = await connection.newSession(cwd).catch((error: unknown) => error)
    expect((err2 as Error).message).toContain('命令行太长。')
    expect((err2 as Error).message).not.toContain('\uFFFD')

    const err3 = await connection.newSession(cwd).catch((error: unknown) => error)
    expect((err3 as Error).message).toContain('请配置 API key，或用 OAuth 登录一个模型厂商。')
  })

  it("keeps a session's file where the user's pi keeps it, whatever the folder's .pi says", async () => {
    const { connection, spawned, cwd, agentDir } = await connect()
    await mkdir(path.join(cwd, '.pi'), { recursive: true })
    await writeFile(
      path.join(cwd, '.pi', 'settings.json'),
      JSON.stringify({ sessionDir: './transcripts' }),
    )
    await connection.newSession(cwd, {})
    const { args } = spawned[0]!.options
    expect(args[args.indexOf('--session-dir') + 1]).toBe(
      path.join(agentDir, 'sessions', folderName(path.resolve(cwd))),
    )
  })

  it("runs the user's pi in RPC mode with Kettu's extension, and takes pi's id for it", async () => {
    const { connection, spawned, cwd } = await connect()
    const opened = await connection.newSession(cwd, { mcpServers: [KETTU] })
    expect(opened.sessionId).toBe('pi-session-1')
    expect(opened.harnessVersion).toBe('1.5.2')
    const { options } = spawned[0]!
    expect(options.command).toBe('/usr/local/bin/pi')
    expect(options.cwd).toBe(cwd)
    expect(options.args.slice(0, 4)).toEqual(['--mode', 'rpc', '--no-themes', '-e'])
    expect(options.args[4]).toMatch(/kettu-[0-9a-f]{12}\.mjs$/)
    expect(options.args.slice(5, 6)).toEqual(['--session-dir'])
    expect(options.args).toHaveLength(7)
    // A token reaches pi in its environment alone, never on its command line.
    expect(options.args.join(' ')).not.toContain('session-token')
    expect(JSON.parse(options.env.KETTU_MCP_SERVERS!)).toMatchObject([
      { name: 'kettu', config: { headers: { Authorization: 'Bearer session-token' } } },
    ])
    expect(options.env.KETTU_MODEL_SCOPE).toBe('1')
  })

  it('stays native with no permission mode or tool gate by default until opted in', async () => {
    let enabled = false
    const { connection, spawned, cwd } = await connect({
      piPermissionModes: () => enabled,
    })

    // Default (off): pure native Pi - no mode option and no permission gate env vars.
    const native = await connection.newSession(cwd)
    expect(native.config).toMatchObject([
      {
        id: 'model',
        category: 'model',
        value: 'example/small-model',
        choices: [
          { value: 'example/small-model', name: 'example/Small' },
          { value: 'example/big/model', name: 'example/Big' },
        ],
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        value: 'high',
        choices: [{ value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    ])
    expect(spawned[0]!.options.env[PERMISSION_GATE_VARIABLE]).toBeUndefined()
    expect(spawned[0]!.options.env[PERMISSION_NONCE_VARIABLE]).toBeUndefined()
    await expect(connection.setMode(native.sessionId, 'auto')).rejects.toThrow(
      /turned off|Settings/i,
    )

    // Hidden options probe also omits mode while the toggle is off.
    const hiddenOff = await connection.newSession(cwd, { hidden: 'options' })
    expect(hiddenOff.config.some((o) => o.category === 'mode')).toBe(false)

    // Opt in: interactive sessions now inject Kettu's permission modes and tool gate.
    enabled = true
    const managed = await connection.newSession(cwd)
    expect(managed.config).toMatchObject([
      {
        id: 'mode',
        category: 'mode',
        value: 'auto',
        choices: [
          { value: 'default' },
          { value: 'accept-edits' },
          { value: 'auto' },
          { value: 'plan' },
          { value: 'full-access' },
        ],
      },
      {
        id: 'model',
        category: 'model',
        value: 'example/small-model',
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        value: 'high',
      },
    ])
    expect(spawned[2]!.options.env[PERMISSION_GATE_VARIABLE]).toBe('1')
    expect(spawned[2]!.options.env[PERMISSION_NONCE_VARIABLE]).toMatch(/^[0-9a-f]{64}$/)

    // Hidden options probe now reports all five Kettu permission modes.
    const hiddenOn = await connection.newSession(cwd, { hidden: 'options' })
    expect(hiddenOn.config.find((o) => o.id === 'mode')?.value).toBe('auto')

    // Turning the toggle back off makes a reopened session return to native Pi without mode.
    await connection.setMode(managed.sessionId, 'plan')
    await connection.closeSession(managed.sessionId)
    enabled = false
    const reopened = await connection.resumeSession(managed.sessionId, cwd)
    expect(reopened.config.some((o) => o.category === 'mode')).toBe(false)
    expect(spawned.at(-1)!.options.env[PERMISSION_GATE_VARIABLE]).toBeUndefined()
  })

  it('reports the providers its models come from, with how many each lists', async () => {
    const { connection, cwd, providers } = await connect({
      script: (pi) => {
        pi.models = [...MODELS, { provider: 'deepseek', id: 'deepseek-v4', name: 'V4' }]
      },
    })
    const { config } = await connection.newSession(cwd)
    expect(providers.at(-1)).toEqual([
      { id: 'example', models: 2 },
      { id: 'deepseek', models: 1 },
    ])
    expect(config.find((option) => option.id === 'model')?.choices).toEqual([
      {
        value: 'example/small-model',
        name: 'example/Small',
        modelId: 'small-model',
        group: 'example',
      },
      {
        value: 'example/big/model',
        name: 'example/Big',
        modelId: 'big/model',
        group: 'example',
      },
      {
        value: 'deepseek/deepseek-v4',
        name: 'deepseek/V4',
        modelId: 'deepseek-v4',
        group: 'deepseek',
      },
    ])
  })

  it('asks for a sign-in when pi has no model provider, and ends the process', async () => {
    const { connection, spawned, cwd, providers } = await connect({
      script: (pi) => {
        pi.models = []
        pi.state = { ...pi.state, model: { provider: 'unknown', id: 'unknown' } }
      },
    })
    const failure = await connection.newSession(cwd).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AgentRequestError)
    expect((failure as AgentRequestError).kind).toBe('auth_required')
    expect(providers.at(-1)).toEqual([])
    await tick()
    expect(spawned[0]!.exitCode).toBe(0)
  })

  it('reports model providers for hidden options sessions used after terminal sign-in', async () => {
    const { connection, cwd, providers } = await connect({
      script: (pi) => {
        pi.models = [...MODELS, { provider: 'openai', id: 'gpt-5', name: 'GPT-5' }]
      },
    })
    const opened = await connection.newSession(cwd, { hidden: 'options' })
    expect(providers.at(-1)).toEqual([
      { id: 'example', models: 2 },
      { id: 'openai', models: 1 },
    ])
    await connection.removeHidden(opened.sessionId, () => {})
  })

  it('says why pi went when it exits before it answers', async () => {
    const { connection, cwd } = await connect({
      script: (pi) => {
        pi.handlers.get_state = () => {
          pi.stderr.write('Error: settings.json is not valid JSON\n')
          setImmediate(() => pi.exit(1))
          throw new Error('never sent')
        }
        // The response of a process that died is never read.
        pi.send = () => {}
      },
    })
    await expect(connection.newSession(cwd)).rejects.toThrow(/settings\.json is not valid JSON/)
  })

  it('opens a session for Kettu itself without saving it, and narrows no folder', async () => {
    const { connection, spawned, cwd } = await connect()
    const opened = await connection.newSession(cwd, { hidden: 'options' })
    expect(spawned[0]!.options.args).toContain('--no-session')
    await connection.removeHidden(opened.sessionId, () => {})
    expect(spawned[0]!.exitCode).toBe(0)
  })

  it('starts an older pi without the extension, its tools or steering', async () => {
    const { connection, spawned, cwd } = await connect({ version: '0.99.2' })
    const init = await connection.initialize()
    expect(init.capabilities).toMatchObject({ mcpHttp: false, mcpStdio: false, steering: true })
    await connection.newSession(cwd, { mcpServers: [KETTU] })
    expect(spawned[0]!.options.args.slice(0, 4)).toEqual([
      '--mode',
      'rpc',
      '--no-themes',
      '--session-dir',
    ])
    expect(spawned[0]!.options.env.KETTU_MCP_SERVERS).toBeUndefined()
    const oldest = await connect({ version: '0.81.0' })
    expect((await oldest.connection.initialize()).capabilities.steering).toBe(false)
  })
})

describe('a turn', () => {
  it('shows the reply and resolves with its tokens once pi settled', async () => {
    const { connection, spawned, cwd } = await connect()
    const init = await connection.initialize()
    expect(init.capabilities.rewind).toBe(true)
    expect(init.capabilities.rewindFiles).toBeUndefined()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    spawned[0]!.runs.push(reply)
    const refs: string[] = []
    const result = await connection.prompt(sessionId, text('Reply with exactly: pong'), (ref) =>
      refs.push(ref),
    )
    expect(refs).toEqual(['ts:1795102903349'])
    expect(result).toEqual({
      stopReason: 'end_turn',
      tokens: { total: 3216, input: 2956, output: 4, thought: 0, cacheRead: 256, cacheWrite: 0 },
      models: [{ model: 'example/small-model', tokens: expect.objectContaining({ total: 3216 }) }],
    })
    expect(spawned[0]!.sent('prompt')[0]).toMatchObject({ message: 'Reply with exactly: pong' })
    expect(seen.entries()).toMatchObject([{ kind: 'agent', markdown: 'pong', streaming: false }])
    // Pi's own count once the turn settled, with what the session cost.
    expect(seen.thread().session.usage).toMatchObject({
      used: 3216,
      size: 1_000_000,
      cost: { amount: 0.002, currency: 'USD' },
    })
    expect(seen.thread().session.commands.map((command) => command.name)).toEqual(
      expect.arrayContaining(['skill:lint', 'compact', 'name']),
    )
  })

  it("fails with the provider's own words and status when a reply ends in an error", async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    connection.register(sessionId, watch().target)
    spawned[0]!.runs.push(failed)
    const failure = await connection.prompt(sessionId, text('Say hi.')).catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(AgentRequestError)
    expect(failure).toMatchObject({ kind: 'agent_error', data: { status: 402 } })
    expect((failure as Error).message).toContain('Insufficient Balance')
    expect(turnError('boom')).toMatchObject({ kind: 'agent_error', data: {} })
  })

  it('asks for a sign-in when pi refuses a prompt for want of a key', async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    spawned[0]!.handlers.prompt = () => {
      throw new Error('No API key found for the selected model.\n\nUse /login to log in.')
    }
    await expect(connection.prompt(sessionId, text('hi'))).rejects.toMatchObject({
      kind: 'auth_required',
    })
    // The turn is over, so the next prompt is taken.
    spawned[0]!.handlers.prompt = () => ({ disposition: 'handled' })
    await expect(connection.prompt(sessionId, text('/mcp'))).resolves.toMatchObject({
      stopReason: 'end_turn',
    })
  })

  it('ends at once when an extension took the prompt, which starts no run', async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    spawned[0]!.handlers.prompt = (_command, pi) => {
      pi.send({
        type: 'extension_ui_request',
        id: 'n',
        method: 'notify',
        message: 'docs: connected',
      })
      return { disposition: 'handled' }
    }
    const result = await connection.prompt(sessionId, text('/mcp'))
    expect(result).toEqual({ stopReason: 'end_turn', tokens: null, models: [] })
    expect(seen.entries()).toMatchObject([{ kind: 'notice', title: 'docs: connected' }])
  })

  it("tells a started run from a taken prompt by pi's state before 0.99", async () => {
    const { connection, spawned, cwd } = await connect({ version: '0.87.1' })
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    const pi = spawned[0]!
    pi.handlers.prompt = () => undefined
    await expect(connection.prompt(sessionId, text('/mcp'))).resolves.toMatchObject({
      stopReason: 'end_turn',
    })
    pi.handlers.prompt = () => {
      pi.send(...old)
      return undefined
    }
    const result = await connection.prompt(sessionId, text('Read notes.txt'))
    expect(result.stopReason).toBe('end_turn')
    expect(seen.entries().filter((entry) => entry.kind === 'tool')).toHaveLength(3)
  })

  it('sends a file as a link a replay reads back, and an image beside the text', () => {
    expect(
      promptMessage([
        { type: 'text', text: 'Look at ' },
        { type: 'resource_link', uri: 'file:///work/app/a%20b.ts', name: 'a b.ts' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        {
          type: 'resource',
          resource: { uri: 'file:///work/app/c.md', mimeType: 'text/markdown', text: '# C' },
        },
      ]),
    ).toEqual({
      message:
        'Look at \n[@a b.ts](file:///work/app/a%20b.ts)\n[@c.md](file:///work/app/c.md)\n<context ref="file:///work/app/c.md">\n# C\n</context>',
      images: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
    })
  })

  it('rejects when pi exits mid-turn, and starts pi again for the next prompt', async () => {
    const setup = await connect()
    const { connection, spawned, cwd } = setup
    const { sessionId } = await connection.newSession(cwd)
    await sessionFile(setup, sessionId)
    const pi = spawned[0]!
    pi.handlers.prompt = () => {
      setImmediate(() => pi.exit(1))
      return { disposition: 'started' }
    }
    await expect(connection.prompt(sessionId, text('hi'))).rejects.toMatchObject({ kind: 'closed' })
    const next = connection.prompt(sessionId, text('again'))
    await until(() => spawned.length === 2 && spawned[1]!.sent('prompt').length === 1)
    expect(spawned[1]!.options.args).toContain('--session')
    spawned[1]!.send({ type: 'agent_start' }, { type: 'agent_settled', aborted: false })
    await expect(next).resolves.toMatchObject({ stopReason: 'end_turn' })
  })
})

describe('stopping and steering', () => {
  it("empties the queue before the stop, and hands what it held back to the session's queue", async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    const pi = spawned[0]!
    pi.runs.push([{ type: 'agent_start' }])
    const turn = connection.prompt(sessionId, text('Run sleep 30'))
    await tick()
    await expect(connection.steer(sessionId, text('never mind'))).resolves.toBe('injected')
    await connection.cancel(sessionId)
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    const order = pi.commands.map((command) => command.type)
    expect(order.indexOf('clear_queue')).toBeLessThan(order.indexOf('abort'))
    expect(seen.requeued).toEqual([['never mind']])
    // The next prompt goes alone: nothing the user no longer sees rides along with it.
    pi.runs.push([{ type: 'agent_start' }, { type: 'agent_settled', aborted: false }])
    await connection.prompt(sessionId, text('What did I say?'))
    expect(pi.sent('prompt')[1]).toMatchObject({ message: 'What did I say?' })
  })

  it("gives a quiet note back to no queue, neither the session's nor as a turn of its own", async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    const pi = spawned[0]!
    const note = text('<kettu-plan>\nThe plan is old.\n</kettu-plan>')
    for (const stop of [true, false]) {
      pi.runs.push([{ type: 'agent_start' }])
      const turn = connection.prompt(sessionId, text('Work'))
      await tick()
      await connection.steer(sessionId, note, { interSession: true, quiet: true })
      if (stop) await connection.cancel(sessionId)
      else pi.send({ type: 'agent_settled', aborted: false })
      await turn
      await tick()
    }
    expect(pi.queue).toEqual([])
    expect(seen.requeued).toEqual([])
    expect(pi.sent('prompt')).toHaveLength(2)
  })

  it('takes no message into a session without a running turn', async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    await expect(connection.steer(sessionId, text('hello'))).resolves.toBe('promptRequired')
    expect(spawned[0]!.sent('steer')).toEqual([])
  })

  it("runs a message the settled run left in pi's queue as a turn of pi's own", async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    const pi = spawned[0]!
    pi.runs.push([{ type: 'agent_start' }])
    const turn = connection.prompt(sessionId, text('Tell me a color'))
    await tick()
    await connection.steer(sessionId, text('an animal instead'))
    // The run ends without taking the message.
    pi.send({ type: 'agent_settled', aborted: false })
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    pi.runs.push([{ type: 'agent_start' }, { type: 'agent_settled', aborted: false }])
    const turns = () => seen.effects.filter((effect) => effect.kind === 'agentTurn')
    await until(() => turns().length === 2)
    expect(pi.sent('prompt')[1]).toMatchObject({ message: 'an animal instead' })
    expect(turns().map((e) => e.phase)).toEqual(['started', 'ended'])
  })

  it('preserves image blocks and attachment references when cancel requeues steered messages (#5981)', async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    const pi = spawned[0]!

    // 1. Steer with text + image + attachment metadata, then cancel before Pi consumes it.
    pi.runs.push([{ type: 'agent_start' }])
    const turn1 = connection.prompt(sessionId, text('Run long task'))
    await tick()
    const shown: UserContent[] = [
      { type: 'text', text: 'Explain the screenshot' },
      {
        type: 'ref',
        ref: {
          kind: 'attachment',
          attachment: {
            id: 'att-1',
            type: 'image',
            name: 'shot.png',
            uri: null,
            mimeType: 'image/png',
            size: 16,
            sent: 'image',
            thumb: null,
            blob: 'sha256-shot',
          },
        },
      },
    ]
    await expect(
      connection.steer(
        sessionId,
        [
          { type: 'text', text: 'Explain the screenshot' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        ],
        { requeueContent: shown },
      ),
    ).resolves.toBe('injected')
    await connection.cancel(sessionId)
    await expect(turn1).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(seen.requeued).toEqual([
      [
        {
          text: 'Explain the screenshot',
          images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
          content: shown,
        },
      ],
    ])

    // 2. Two duplicate-text image steers: Pi consumes the first (FIFO), then cancel keeps the second.
    seen.requeued.length = 0
    pi.runs.push([{ type: 'agent_start' }])
    const turn2 = connection.prompt(sessionId, text('Second task'))
    await tick()
    await expect(
      connection.steer(sessionId, [
        { type: 'text', text: 'Inspect this' },
        { type: 'image', mimeType: 'image/png', data: 'FIRST_IMG' },
      ]),
    ).resolves.toBe('injected')
    await expect(
      connection.steer(sessionId, [
        { type: 'text', text: 'Inspect this' },
        { type: 'image', mimeType: 'image/png', data: 'SECOND_IMG' },
      ]),
    ).resolves.toBe('injected')
    // Pi consumes the oldest steering message and leaves only the second queued.
    pi.queue.shift()
    pi.send({ type: 'queue_update', steering: [...pi.queue], followUp: [] })
    await tick()
    // Also verify untracked followUp text falls back cleanly to plain string alongside tracked image.
    pi.handlers.clear_queue = () => ({ steering: pi.queue.splice(0), followUp: ['extra followUp'] })
    await connection.cancel(sessionId)
    await expect(turn2).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(seen.requeued).toEqual([
      [
        {
          text: 'Inspect this',
          images: [{ type: 'image', mimeType: 'image/png', data: 'SECOND_IMG' }],
        },
        'extra followUp',
      ],
    ])

    // 3. Unconsumed image steer flushed after a normal settle preserves images on the flushed prompt.
    pi.handlers.clear_queue = () => ({ steering: pi.queue.splice(0), followUp: [] })
    pi.runs.push([{ type: 'agent_start' }])
    const turn3 = connection.prompt(sessionId, text('Third task'))
    await tick()
    await expect(
      connection.steer(sessionId, [
        { type: 'text', text: 'Analyze chart' },
        { type: 'image', mimeType: 'image/png', data: 'CHART_IMG' },
      ]),
    ).resolves.toBe('injected')
    pi.runs.push([{ type: 'agent_start' }, { type: 'agent_settled', aborted: false }])
    pi.send({ type: 'agent_settled', aborted: false })
    await expect(turn3).resolves.toMatchObject({ stopReason: 'end_turn' })
    await until(() => pi.sent('prompt').length === 4)
    expect(pi.sent('prompt')[3]).toMatchObject({
      message: 'Analyze chart',
      images: [{ type: 'image', mimeType: 'image/png', data: 'CHART_IMG' }],
    })
  })

  it('rejects steered local slash commands with promptRequired and dispatches queued commands locally on flush (#5983)', async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    const pi = spawned[0]!
    pi.handlers.set_session_name = (command) => {
      pi.send({ type: 'session_info_changed', name: command.name })
      return undefined
    }
    pi.handlers.compact = () => {
      pi.send(
        { type: 'compaction_start', reason: 'manual' },
        { type: 'compaction_end', reason: 'manual', result: { summary: 'Compacted.' } },
      )
      return { summary: 'Compacted.' }
    }

    pi.runs.push([{ type: 'agent_start' }])
    const turn1 = connection.prompt(sessionId, text('Long turn'))
    await tick()

    // Local commands must not enter Pi's native steering queue.
    await expect(connection.steer(sessionId, text('/name New title'))).resolves.toBe(
      'promptRequired',
    )
    await expect(connection.steer(sessionId, text('/compact keep context'))).resolves.toBe(
      'promptRequired',
    )
    expect(pi.sent('steer')).toEqual([])

    // Inter-session messages are not treated as user slash commands.
    await expect(
      connection.steer(sessionId, text('/name Child note'), { interSession: true }),
    ).resolves.toBe('injected')
    expect(pi.sent('steer')).toHaveLength(1)

    // Even if local commands end up in Pi's native queue, settle+flush dispatches them locally
    // rather than forwarding them as raw model prompt text.
    pi.queue = ['/name Flushed title', '/compact keep plan']
    pi.send({ type: 'queue_update', steering: [...pi.queue], followUp: [] })
    await tick()
    pi.send({ type: 'agent_settled', aborted: false })
    await expect(turn1).resolves.toMatchObject({ stopReason: 'end_turn' })
    await until(() => pi.sent('compact').length === 1)
    expect(pi.sent('set_session_name')).toEqual([
      expect.objectContaining({ type: 'set_session_name', name: 'Flushed title' }),
    ])
    expect(pi.sent('compact')).toEqual([
      expect.objectContaining({ type: 'compact', customInstructions: 'keep plan' }),
    ])
    expect(pi.sent('prompt')).toHaveLength(1)

    // A local command queued behind a normal prompt is requeued instead of merged into raw prompt text.
    pi.runs.push([{ type: 'agent_start' }])
    const turn2 = connection.prompt(sessionId, text('Another turn'))
    await tick()
    pi.queue = ['follow up text', '/name After follow up']
    pi.send({ type: 'queue_update', steering: [...pi.queue], followUp: [] })
    await tick()
    pi.runs.push([{ type: 'agent_start' }, { type: 'agent_settled', aborted: false }])
    pi.send({ type: 'agent_settled', aborted: false })
    await expect(turn2).resolves.toMatchObject({ stopReason: 'end_turn' })
    await until(() => pi.sent('prompt').length === 3)
    expect(pi.sent('prompt')[2]).toMatchObject({ message: 'follow up text' })
    expect(seen.requeued).toEqual([['/name After follow up']])
  })
})

describe('options', () => {
  it('sets the model by its provider and id, and reads what pi settled on', async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    const config = await connection.setConfigOption(sessionId, 'model', 'example/big/model')
    expect(spawned[0]!.sent('set_model')[0]).toMatchObject({
      provider: 'example',
      modelId: 'big/model',
    })
    expect(config.find((option) => option.id === 'model')).toMatchObject({
      id: 'model',
      value: 'example/big/model',
    })
    const level = await connection.setConfigOption(sessionId, 'thought_level', 'low')
    expect(level.find((option) => option.id === 'thought_level')).toMatchObject({
      id: 'thought_level',
      value: 'low',
    })
    await expect(connection.setConfigOption(sessionId, 'model', 'example/gone')).rejects.toThrow(
      'Model not found: example/gone',
    )
    await expect(connection.setConfigOption(sessionId, 'mode', 'x')).rejects.toThrow()
  })

  it("prioritizes the scope Kettu's extension reports while keeping all Pi models selectable, and follows a later level (#7207)", async () => {
    const { connection, spawned, cwd } = await connect({
      script: (pi) => {
        // The extension reports the scope as the session starts, before pi answers a command.
        pi.send({
          type: 'extension_ui_request',
          id: 's',
          method: 'setStatus',
          statusKey: 'kettu.model-scope',
          statusText: JSON.stringify({ models: ['example/big/model'] }),
        })
      },
    })
    const { sessionId, config } = await connection.newSession(cwd)
    // Scoped models lead as featured while non-scoped models stay selectable and active value stays intact.
    const initialModel = config.find((option) => option.id === 'model')!
    expect(initialModel.value).toBe('example/small-model')
    expect(
      initialModel.choices!.map((choice) => ({ value: choice.value, featured: choice.featured })),
    ).toEqual([
      { value: 'example/big/model', featured: true },
      { value: 'example/small-model', featured: undefined },
    ])

    // Switching to a scoped model keeps non-scoped models in choices.
    const scoped = await connection.setConfigOption(sessionId, 'model', 'example/big/model')
    const scopedModel = scoped.find((option) => option.id === 'model')!
    expect(scopedModel.value).toBe('example/big/model')
    expect(
      scopedModel.choices!.map((choice) => ({ value: choice.value, featured: choice.featured })),
    ).toEqual([
      { value: 'example/big/model', featured: true },
      { value: 'example/small-model', featured: undefined },
    ])

    // Switching back to a non-scoped model succeeds end-to-end without rejection or snap-back.
    const nonScoped = await connection.setConfigOption(sessionId, 'model', 'example/small-model')
    const nonScopedModel = nonScoped.find((option) => option.id === 'model')!
    expect(nonScopedModel.value).toBe('example/small-model')
    expect(
      nonScopedModel.choices!.map((choice) => ({ value: choice.value, featured: choice.featured })),
    ).toEqual([
      { value: 'example/big/model', featured: true },
      { value: 'example/small-model', featured: undefined },
    ])
    expect(spawned[0]!.sent('set_model').slice(-2)).toEqual([
      expect.objectContaining({ type: 'set_model', provider: 'example', modelId: 'big/model' }),
      expect.objectContaining({ type: 'set_model', provider: 'example', modelId: 'small-model' }),
    ])

    const seen = watch()
    connection.register(sessionId, seen.target)
    // A later scope status update updates featured ordering without snapping back an active non-scoped model.
    spawned[0]!.send({
      type: 'extension_ui_request',
      id: 's-late',
      method: 'setStatus',
      statusKey: 'kettu.model-scope',
      statusText: JSON.stringify({ models: ['example/big/model'] }),
    })
    spawned[0]!.send({ type: 'thinking_level_changed', level: 'max' })
    await tick()
    expect(seen.thread().session.config.find((option) => option.id === 'model')!.value).toBe(
      'example/small-model',
    )
    expect(
      seen.thread().session.config.find((option) => option.id === 'thought_level'),
    ).toMatchObject({ id: 'thought_level', value: 'max' })
  })

  it('keeps non-scoped models and their modelLevels available across providers and clears featured on empty scope (#7207)', async () => {
    const catalog = [
      { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6', reasoning: true },
      { provider: 'openai', id: 'gpt-5.4', name: 'GPT-5.4', reasoning: true },
      { provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: false },
    ]
    const { connection, spawned, cwd } = await connect({
      script: (pi) => {
        pi.models = catalog
        pi.state = { ...pi.state, model: catalog[2], thinkingLevel: 'off' }
        pi.send({
          type: 'extension_ui_request',
          id: 'scope-init',
          method: 'setStatus',
          statusKey: 'kettu.model-scope',
          statusText: JSON.stringify({ models: ['deepseek/deepseek-chat'] }),
        })
      },
    })

    const opened = await connection.newSession(cwd)
    const modelOpt = opened.config.find((option) => option.id === 'model')!
    expect(modelOpt.value).toBe('deepseek/deepseek-chat')
    expect(
      modelOpt.choices!.map((c) => ({ value: c.value, group: c.group, featured: c.featured })),
    ).toEqual([
      { value: 'deepseek/deepseek-chat', group: 'deepseek', featured: true },
      { value: 'anthropic/claude-opus-4-6', group: 'anthropic', featured: undefined },
      { value: 'openai/gpt-5.4', group: 'openai', featured: undefined },
    ])
    // Non-scoped models still receive pre-computed thinking levels so switching works cleanly.
    expect(opened.modelLevels?.['deepseek/deepseek-chat']).toBeNull()
    expect(opened.modelLevels?.['anthropic/claude-opus-4-6']?.choices?.map((c) => c.value)).toEqual(
      ['off', 'minimal', 'low', 'medium', 'high'],
    )
    expect(opened.modelLevels?.['openai/gpt-5.4']?.choices?.map((c) => c.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])

    // Switching to a non-scoped reasoning model succeeds and preserves the chosen model.
    const switched = await connection.setConfigOption(
      opened.sessionId,
      'model',
      'anthropic/claude-opus-4-6',
    )
    expect(switched.find((option) => option.id === 'model')!.value).toBe(
      'anthropic/claude-opus-4-6',
    )

    // Clearing the scope emits an updated config with all models and no featured flags.
    const seen = watch()
    connection.register(opened.sessionId, seen.target)
    spawned[0]!.send({
      type: 'extension_ui_request',
      id: 'scope-clear',
      method: 'setStatus',
      statusKey: 'kettu.model-scope',
      statusText: JSON.stringify({ models: [] }),
    })
    await tick()
    const clearedModel = seen.thread().session.config.find((option) => option.id === 'model')!
    expect(clearedModel.value).toBe('anthropic/claude-opus-4-6')
    expect(clearedModel.choices!.map((c) => c.value)).toEqual([
      'anthropic/claude-opus-4-6',
      'openai/gpt-5.4',
      'deepseek/deepseek-chat',
    ])
    expect(clearedModel.choices!.some((c) => c.featured)).toBe(false)
  })
})

describe('sessions pi keeps', () => {
  it('resumes a session on its file, and one pi never wrote under its id', async () => {
    const setup = await connect()
    const { connection, spawned, cwd } = setup
    const file = await sessionFile(setup, 'pi-session-1')
    await connection.resumeSession('pi-session-1', cwd)
    expect(spawned[0]!.options.args.slice(-2)).toEqual(['--session', file])
    await connection.closeSession('pi-session-1')
    await connection.resumeSession('pi-session-2', cwd)
    expect(spawned[1]!.options.args.slice(-2)).toEqual(['--session-id', 'pi-session-2'])
  })

  it('finds a session made through the adapter by the file its map names', async () => {
    const setup = await connect()
    const { connection, spawned, cwd } = setup
    const elsewhere = path.join(setup.agentDir, '..', 'elsewhere')
    await mkdir(elsewhere, { recursive: true })
    const file = path.join(elsewhere, '2026-11-01T09-00-00-000Z_pi-session-1.jsonl')
    await writeFile(
      file,
      `${JSON.stringify({ type: 'session', version: 3, id: 'pi-session-1', cwd })}\n`,
    )
    const map = path.join(setup.agentDir, '..', '.pi', 'pi-acp', 'session-map.json')
    await mkdir(path.dirname(map), { recursive: true })
    await writeFile(
      map,
      JSON.stringify({ version: 1, sessions: { 'pi-session-1': { sessionFile: file } } }),
    )
    await connection.resumeSession('pi-session-1', cwd)
    expect(spawned[0]!.options.args.slice(-2)).toEqual(['--session', file])
  })

  it('refuses a resume when pi opened another session than the one asked for', async () => {
    const { connection, spawned, cwd } = await connect({
      script: (pi) => {
        pi.state = { ...pi.state, sessionId: 'someone-else' }
      },
    })
    await expect(connection.resumeSession('pi-session-9', cwd)).rejects.toMatchObject({
      code: -32002,
    })
    await tick()
    expect(spawned[0]!.exitCode).toBe(0)
  })

  it('replays the active branch of a session it loads', async () => {
    const setup = await connect({
      script: (pi) => {
        pi.handlers.get_entries = () => stored
      },
    })
    const { connection, cwd } = setup
    await sessionFile(setup, 'pi-session-1')
    const seen = watch()
    connection.register('pi-session-1', seen.target)
    await connection.loadSession('pi-session-1', cwd)
    const kinds = seen.entries().map((entry) => entry.kind)
    expect(kinds.filter((kind) => kind === 'user')).toHaveLength(3)
    expect(kinds.filter((kind) => kind === 'tool')).toHaveLength(4)
    expect(kinds.at(-1)).toBe('agent')
  })

  it('replays a long history in slices, live events after it, and stops when told', async () => {
    const entries = Array.from({ length: 3_000 }, (_, i) => ({
      type: 'message',
      id: `h${i}`,
      parentId: i === 0 ? null : `h${i - 1}`,
      timestamp: '2026-11-19T10:00:05.000Z',
      message: { role: 'user', content: [{ type: 'text', text: `Prompt ${i}` }] },
    }))
    const setup = await connect({
      script: (pi) => {
        pi.handlers.get_entries = () => ({ entries, leafId: 'h2999' })
      },
    })
    const { connection, cwd, spawned } = setup
    await sessionFile(setup, 'pi-session-1')
    const seen = watch()
    connection.register('pi-session-1', seen.target)
    const halfway = async (watched: Watched): Promise<void> => {
      const until = Date.now() + 10_000
      while (watched.entries().length === 0 && Date.now() < until) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      expect(watched.entries().length).toBeGreaterThan(0)
      expect(watched.entries().length).toBeLessThan(3_000)
    }
    const loading = connection.loadSession('pi-session-1', cwd)
    await halfway(seen)
    spawned[0]!.send({
      type: 'tool_execution_start',
      toolCallId: 'live',
      toolName: 'read',
      args: { path: 'a.txt' },
    })
    await loading
    await vi.waitFor(() => expect(seen.entries()).toHaveLength(3_001))
    expect(seen.entries().at(-1)).toMatchObject({ kind: 'tool', id: 't:live' })

    const stopped = watch()
    connection.register('pi-session-1', stopped.target)
    const abort = new AbortController()
    const again = connection.loadSession('pi-session-1', cwd, { signal: abort.signal })
    again.catch(() => {})
    await halfway(stopped)
    abort.abort(new Error('stop'))
    await expect(again).rejects.toThrow('stop')
    expect(stopped.entries().length).toBeLessThan(3_000)
  })

  it('lists the sessions of a folder, and deletes one with its file', async () => {
    const setup = await connect()
    const { connection, cwd } = setup
    const file = await sessionFile(setup, 'pi-session-7', 'Fix the login page')
    const listed = await connection.listSessions(cwd, null)
    expect(listed).toEqual({
      sessions: [
        {
          sessionId: 'pi-session-7',
          title: 'Fix the login page',
          updatedAt: '2026-11-19T10:00:05.000Z',
          cwd,
        },
      ],
      nextCursor: null,
    })
    const opened = await connection.resumeSession('pi-session-7', cwd)
    expect(opened.config).toHaveLength(2)
    await connection.deleteSession('pi-session-7')
    await expect(stat(file)).rejects.toThrow()
    expect((await connection.listSessions(cwd, null)).sessions).toEqual([])
  })

  it('forks from a copy pi makes, and cuts it at the prompt after the reply', async () => {
    const setup = await connect({
      script: (pi, index) => {
        if (index !== 1) return
        pi.handlers.get_entries = () => stored
        pi.handlers.fork = (command) => {
          pi.state = {
            ...pi.state,
            sessionId: 'pi-cut',
            sessionFile: path.join(setup.agentDir, 'sessions', 'x', 't_pi-cut.jsonl'),
          }
          return { text: String(command.entryId), cancelled: false }
        }
      },
    })
    const { connection, spawned, cwd } = setup
    const source = await sessionFile(setup, 'pi-session-1')
    await connection.resumeSession('pi-session-1', cwd)
    // Where the scripted pi says it wrote the copy it forks from.
    const copy = path.join(setup.agentDir, 'sessions', 'x', 't_pi-session-2.jsonl')
    await mkdir(path.dirname(copy), { recursive: true })
    await writeFile(copy, '{}\n')
    const forked = await connection.forkSession(
      'pi-session-1',
      cwd,
      {},
      {
        messageId: '1795102903400-0',
        text: 'pong',
        occurrence: 1,
      },
    )
    expect(spawned[1]!.options.args.slice(-2)).toEqual(['--fork', source])
    const user = stored.entries.find((entry) =>
      JSON.stringify(entry).includes('Read notes.txt with the read tool'),
    )!
    expect(spawned[1]!.sent('fork')[0]).toMatchObject({ entryId: user.id })
    expect(forked.sessionId).toBe('pi-cut')
    // The whole copy the fork started as is gone; the source is untouched.
    await expect(stat(copy)).rejects.toThrow()
    expect((await stat(source)).isFile()).toBe(true)
  })

  it('rewinds before a middle user message with native fork, keeping the source file intact', async () => {
    const setup = await connect({
      script: (pi, index) => {
        if (index !== 1) return
        pi.handlers.get_entries = () => stored
        pi.handlers.fork = (command) => {
          pi.state = {
            ...pi.state,
            sessionId: 'pi-rewound',
            sessionFile: path.join(setup.agentDir, 'sessions', 'x', 't_pi-rewound.jsonl'),
          }
          return { text: String(command.entryId), cancelled: false }
        }
        pi.handlers.set_session_name = () => undefined
      },
    })
    const { connection, spawned, cwd } = setup
    const source = await sessionFile(setup, 'pi-session-1')
    await connection.resumeSession('pi-session-1', cwd)
    await connection.closeSession('pi-session-1')

    const rewoundFile = path.join(setup.agentDir, 'sessions', 'x', 't_pi-rewound.jsonl')
    await mkdir(path.dirname(rewoundFile), { recursive: true })
    await writeFile(
      rewoundFile,
      `${JSON.stringify({ type: 'session', version: 3, id: 'pi-rewound', cwd })}\n`,
    )

    const target = stored.entries.find((entry) =>
      JSON.stringify(entry).includes('Read notes.txt with the read tool'),
    )!
    const cut = await connection.rewindSession(
      'pi-session-1',
      cwd,
      { ref: `ts:${target.message!.timestamp}`, text: 'Read notes.txt', occurrence: 1 },
      'Fix notes',
    )
    expect(cut).toEqual({ sessionId: 'pi-rewound' })
    expect(spawned[1]!.options.args.slice(-2)).toEqual(['--session', source])
    expect(spawned[1]!.sent('fork')[0]).toMatchObject({ entryId: target.id })
    expect(spawned[1]!.sent('set_session_name')[0]).toMatchObject({ name: 'Fix notes' })
    expect(spawned[1]!.exitCode).toBe(0)
    // Source file stays untouched, and resuming the rewound session opens its new file.
    expect((await stat(source)).isFile()).toBe(true)
    await connection.resumeSession('pi-rewound', cwd)
    expect(spawned[2]!.options.args.slice(-2)).toEqual(['--session', rewoundFile])
  })

  it('returns an empty session id without forking when rewinding the first user message', async () => {
    const setup = await connect({
      script: (pi) => {
        pi.handlers.get_entries = () => stored
      },
    })
    const { connection, spawned, cwd } = setup
    await sessionFile(setup, 'pi-session-1')
    const first = stored.entries.find((entry) =>
      JSON.stringify(entry).includes('Reply with exactly: pong'),
    )!
    const cut = await connection.rewindSession(
      'pi-session-1',
      cwd,
      { ref: first.id, text: 'Reply with exactly: pong', occurrence: 1 },
      null,
    )
    expect(cut).toEqual({ sessionId: '' })
    expect(spawned[0]!.sent('fork')).toEqual([])
    expect(spawned[0]!.exitCode).toBe(0)
  })

  it('fails cleanly when the rewind target is missing or an extension cancels the fork', async () => {
    const setup = await connect({
      script: (pi, index) => {
        pi.handlers.get_entries = () => stored
        if (index === 1) {
          pi.handlers.fork = () => ({ cancelled: true })
        }
      },
    })
    const { connection, spawned, cwd } = setup
    await expect(
      connection.rewindSession(
        'missing-session',
        cwd,
        { ref: null, text: 'anything', occurrence: 1 },
        null,
      ),
    ).rejects.toBeInstanceOf(RewindPointMissingError)

    await sessionFile(setup, 'pi-session-1')
    await expect(
      connection.rewindSession(
        'pi-session-1',
        cwd,
        { ref: 'not-in-branch', text: 'does not exist', occurrence: 1 },
        null,
      ),
    ).rejects.toBeInstanceOf(RewindPointMissingError)
    expect(spawned[0]!.exitCode).toBe(0)

    const second = stored.entries.find((entry) =>
      JSON.stringify(entry).includes('Read notes.txt with the read tool'),
    )!
    const cancelErr = await connection
      .rewindSession(
        'pi-session-1',
        cwd,
        { ref: second.id, text: 'Read notes.txt', occurrence: 1 },
        null,
      )
      .catch((error: unknown) => error)
    expect(cancelErr).toBeInstanceOf(AgentRequestError)
    expect(cancelErr).not.toBeInstanceOf(RewindPointMissingError)
    expect(spawned[1]!.exitCode).toBe(0)
  })
})

describe("an extension's dialogs", () => {
  async function ask(
    request: Record<string, unknown>,
    answer: (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionAnswer>,
  ) {
    const setup = await connect()
    const { sessionId } = await setup.connection.newSession(setup.cwd)
    const seen = watch(answer)
    setup.connection.register(sessionId, seen.target)
    const pi = setup.spawned[0]!
    pi.send({ type: 'extension_ui_request', id: 'ui-1', ...request })
    await until(() => seen.asked.length === 1)
    await tick()
    return { ...setup, seen, pi, sessionId, answers: pi.sent('extension_ui_response') }
  }

  it('asks a choice as a question, and answers with the choice as the extension wrote it', async () => {
    const choices = ['1. Staging — safe to break', '2. Production']
    const { seen, answers } = await ask(
      { method: 'select', title: 'Deploy where?', options: choices },
      async () => ({ optionId: 'choice-0' }),
    )
    expect(seen.asked[0]!.options).toEqual([
      { id: 'choice-0', kind: 'allow_once', name: 'Staging', description: 'safe to break' },
      { id: 'choice-1', kind: 'allow_once', name: 'Production' },
    ])
    expect(seen.entries()).toMatchObject([
      { kind: 'tool', id: 't:pi-ui-ui-1', question: 'Deploy where?', status: 'completed' },
    ])
    expect(answers).toEqual([{ type: 'extension_ui_response', id: 'ui-1', value: choices[0] }])
  })

  it('asks a confirmation, and a text as a question the user writes an answer to', async () => {
    const confirm = await ask(
      { method: 'confirm', title: 'Clear session?', message: 'All messages will be lost.' },
      async () => ({ optionId: 'no' }),
    )
    expect(confirm.answers).toEqual([
      { type: 'extension_ui_response', id: 'ui-1', confirmed: false },
    ])
    const input = await ask({ method: 'input', title: 'Branch name' }, async () => ({
      answers: [{ question: 0, choices: [], text: 'fix/login' }],
    }))
    expect(input.seen.asked[0]!.questions).toMatchObject([
      { question: 'Branch name', allowsText: true },
    ])
    expect(input.answers).toEqual([
      { type: 'extension_ui_response', id: 'ui-1', value: 'fix/login' },
    ])
  })

  it('cancels a dialog the user dismissed, and one its run ended', async () => {
    const dismissed = await ask(
      { method: 'select', title: 'Pick', options: ['A'] },
      async () => 'cancelled',
    )
    expect(dismissed.answers).toEqual([
      { type: 'extension_ui_response', id: 'ui-1', cancelled: true },
    ])
    expect(dismissed.seen.entries()).toMatchObject([{ status: 'cancelled' }])
    const waiting = await ask(
      { method: 'select', title: 'Pick', options: ['A'] },
      (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason as Error))
        }),
    )
    expect(waiting.answers).toEqual([])
    waiting.pi.send({ type: 'agent_start' }, { type: 'agent_settled', aborted: false })
    await until(() => waiting.pi.sent('extension_ui_response').length === 1)
    expect(waiting.pi.sent('extension_ui_response')).toEqual([
      { type: 'extension_ui_response', id: 'ui-1', cancelled: true },
    ])
  })

  it('takes a timeout that is not finite as none, and waits out one longer than a timer holds', () => {
    vi.useFakeTimers()
    try {
      let fired = 0
      expect(dialogTimeout(Infinity, () => fired++)).toBeNull()
      expect(dialogTimeout(Number.NaN, () => fired++)).toBeNull()
      const long = 2 ** 31 + 5_000
      dialogTimeout(long, () => fired++)
      vi.advanceTimersByTime(long - 1)
      expect(fired).toBe(0)
      vi.advanceTimersByTime(1)
      expect(fired).toBe(1)
      const stop = dialogTimeout(long, () => fired++)
      vi.advanceTimersByTime(2 ** 31)
      stop?.()
      vi.advanceTimersByTime(long)
      expect(fired).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("Kettu's own commands for pi", () => {
  it("run through pi's RPC instead of going to the model", async () => {
    const { connection, spawned, cwd } = await connect()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)
    const pi = spawned[0]!
    pi.handlers.set_session_name = (command) => {
      pi.send({ type: 'session_info_changed', name: command.name })
      return undefined
    }
    pi.handlers.compact = () => {
      pi.send(
        { type: 'compaction_start', reason: 'manual' },
        { type: 'compaction_end', reason: 'manual', result: { summary: 'Earlier: A.' } },
      )
      return { summary: 'Earlier: A.' }
    }
    pi.handlers.set_auto_compaction = () => undefined
    await connection.prompt(sessionId, text('/name Refactor auth'))
    await connection.prompt(sessionId, text('/compact keep the plan'))
    await connection.prompt(sessionId, text('/autocompact off'))
    await connection.prompt(sessionId, text('/session'))
    expect(pi.sent('prompt')).toEqual([])
    expect(pi.sent('set_session_name')[0]).toMatchObject({ name: 'Refactor auth' })
    expect(pi.sent('compact')[0]).toMatchObject({ customInstructions: 'keep the plan' })
    expect(pi.sent('set_auto_compaction')[0]).toMatchObject({ enabled: false })
    expect(seen.thread().session.title).toBe('Refactor auth')
    expect(seen.entries().map((entry) => entry.kind)).toEqual([
      'agent',
      'compaction',
      'agent',
      'agent',
    ])
  })
})

describe('native session branches', () => {
  function branchedEntries(): PiEntry[] {
    return [
      {
        type: 'model_change',
        id: 'm0',
        parentId: null,
        timestamp: '2026-11-20T10:00:00.000Z',
      },
      {
        type: 'message',
        id: 'u1',
        parentId: 'm0',
        timestamp: '2026-11-20T10:00:01.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Shared start' }],
          timestamp: 1795102901000,
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-11-20T10:00:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Shared reply' }],
          timestamp: 1795102902000,
          stopReason: 'stop',
        },
      },
      {
        type: 'message',
        id: 'u2a',
        parentId: 'a1',
        timestamp: '2026-11-20T10:01:00.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Branch A prompt' }],
          timestamp: 1795102960000,
        },
      },
      {
        type: 'message',
        id: 'a2a',
        parentId: 'u2a',
        timestamp: '2026-11-20T10:01:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Branch A reply' }],
          timestamp: 1795102962000,
          stopReason: 'stop',
        },
      },
      {
        type: 'message',
        id: 'u2b',
        parentId: 'a1',
        timestamp: '2026-11-20T10:02:00.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Branch B prompt' }],
          timestamp: 1795103020000,
        },
      },
      {
        type: 'message',
        id: 'a2b',
        parentId: 'u2b',
        timestamp: '2026-11-20T10:02:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Branch B reply' }],
          timestamp: 1795103022000,
          stopReason: 'stop',
        },
      },
    ]
  }

  async function writeBranchedFile(
    setup: Setup,
    sessionId: string,
    entries: readonly PiEntry[],
  ): Promise<string> {
    const dir = path.join(setup.agentDir, 'sessions', folderName(setup.cwd))
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `2026-11-20T10-00-00-000Z_${sessionId}.jsonl`)
    const header = { type: 'session', version: 3, id: sessionId, cwd: setup.cwd }
    const lines = [header, ...entries].map((item) => JSON.stringify(item))
    await writeFile(file, `${lines.join('\n')}\n`)
    return file
  }

  it('advertises branches capability and lists multi-branch Pi sessions both from disk and live RPC', async () => {
    const entries = branchedEntries()
    let activeLeaf: string | null = 'a2b'
    const setup = await connect({
      script: (pi) => {
        pi.handlers.get_entries = () => ({ entries, leafId: activeLeaf })
      },
    })
    const init = await setup.connection.initialize()
    expect(init.capabilities.branches).toBe(true)

    await writeBranchedFile(setup, 'pi-session-1', entries)
    // Closed session: read straight from JSONL without spawning a Pi process.
    const fromDisk = await setup.connection.listBranches('pi-session-1', setup.cwd)
    expect(setup.spawned).toHaveLength(0)
    expect(fromDisk.activeLeafId).toBe('a2b')
    expect(fromDisk.branchCount).toBe(2)
    expect(fromDisk.hasBranches).toBe(true)
    expect(fromDisk.nodes.map((node) => node.id)).toEqual(['a1', 'a2a', 'a2b'])

    // Respects a remembered preferred leaf when closed on disk.
    const preferred = await setup.connection.listBranches('pi-session-1', setup.cwd, 'a2a')
    expect(preferred.activeLeafId).toBe('a2a')
    expect(preferred.nodes.find((node) => node.id === 'a2a')?.isCurrent).toBe(true)

    // Live session: reads from RPC `get_entries`.
    activeLeaf = 'a2a'
    await setup.connection.resumeSession('pi-session-1', setup.cwd)
    const fromLive = await setup.connection.listBranches('pi-session-1', setup.cwd)
    expect(fromLive.activeLeafId).toBe('a2a')
    expect(fromLive.nodes.find((node) => node.id === 'a2a')?.isCurrent).toBe(true)
  })

  it('switches branches via native navigate_tree RPC, replays the target path, and restores on reopen', async () => {
    const entries = branchedEntries()
    const leavesByProc: (string | null)[] = ['a2b', 'a2b']
    const setup = await connect({
      script: (pi, index) => {
        pi.handlers.get_entries = () => ({ entries, leafId: leavesByProc[index] ?? 'a2b' })
        pi.handlers.navigate_tree = (command) => {
          leavesByProc[index] = String(command.targetId)
          return { cancelled: false }
        }
      },
    })
    await writeBranchedFile(setup, 'pi-session-1', entries)
    const seen = watch()
    setup.connection.register('pi-session-1', seen.target)
    await setup.connection.loadSession('pi-session-1', setup.cwd)
    expect(
      seen
        .entries()
        .filter((e) => e.kind === 'user')
        .map((e) => (e.content[0]?.type === 'text' ? e.content[0].text : '')),
    ).toEqual(['Shared start', 'Branch B prompt'])

    let resetCount = 0
    const switched = await setup.connection.switchBranch(
      'pi-session-1',
      setup.cwd,
      'a2a',
      {},
      () => {
        resetCount++
        seen.target.apply({ patches: [{ op: 'thread.reset' }], effects: [] })
      },
    )
    expect(resetCount).toBe(1)
    expect(setup.spawned[0]!.sent('navigate_tree')).toEqual([
      expect.objectContaining({ type: 'navigate_tree', targetId: 'a2a', summarize: false }),
    ])
    expect(switched.branches.activeLeafId).toBe('a2a')
    expect(
      seen
        .entries()
        .filter((e) => e.kind === 'user')
        .map((e) => (e.content[0]?.type === 'text' ? e.content[0].text : '')),
    ).toEqual(['Shared start', 'Branch A prompt'])

    // Close and reopen: Pi reloads the JSONL tail ('a2b') by default, so Kettu navigates back to 'a2a'.
    await setup.connection.closeSession('pi-session-1')
    seen.target.apply({ patches: [{ op: 'thread.reset' }], effects: [] })
    await setup.connection.loadSession('pi-session-1', setup.cwd, { branchLeafId: 'a2a' })
    expect(setup.spawned[1]!.sent('navigate_tree')).toEqual([
      expect.objectContaining({ type: 'navigate_tree', targetId: 'a2a', summarize: false }),
    ])
    expect(
      seen
        .entries()
        .filter((e) => e.kind === 'user')
        .map((e) => (e.content[0]?.type === 'text' ? e.content[0].text : '')),
    ).toEqual(['Shared start', 'Branch A prompt'])
  })

  it('falls back to Kettu extension tree navigation when Pi lacks top-level navigate_tree RPC', async () => {
    const entries = branchedEntries()
    let activeLeaf: string | null = 'a2b'
    const setup = await connect({
      script: (pi) => {
        pi.handlers.get_entries = () => ({ entries, leafId: activeLeaf })
        pi.handlers.get_commands = () => ({
          commands: [{ name: NAVIGATE_COMMAND, description: 'Internal', source: 'extension' }],
        })
        pi.handlers.prompt = (command) => {
          const message = String(command.message ?? '')
          if (message.startsWith(`/${NAVIGATE_COMMAND} `)) {
            const payload = JSON.parse(message.slice(`/${NAVIGATE_COMMAND} `.length)) as {
              reqId: string
              targetId: string
            }
            activeLeaf = payload.targetId
            pi.send({
              type: 'extension_ui_request',
              id: 'nav-status-1',
              method: 'setStatus',
              statusKey: NAVIGATE_STATUS,
              statusText: JSON.stringify({ reqId: payload.reqId, ok: true, cancelled: false }),
            })
            return { disposition: 'handled' }
          }
          return { disposition: 'started' }
        }
      },
    })
    await writeBranchedFile(setup, 'pi-session-1', entries)
    const seen = watch()
    setup.connection.register('pi-session-1', seen.target)
    await setup.connection.loadSession('pi-session-1', setup.cwd)
    setup.spawned[0]!.send({
      type: 'extension_ui_request',
      id: 'ready-1',
      method: 'setStatus',
      statusKey: NAVIGATE_READY_STATUS,
      statusText: '1',
    })
    await tick()

    const switched = await setup.connection.switchBranch('pi-session-1', setup.cwd, 'a2a', {}, () =>
      seen.target.apply({ patches: [{ op: 'thread.reset' }], effects: [] }),
    )
    expect(switched.branches.activeLeafId).toBe('a2a')
    expect(activeLeaf).toBe('a2a')
    expect(
      seen
        .entries()
        .filter((e) => e.kind === 'user')
        .map((e) => (e.content[0]?.type === 'text' ? e.content[0].text : '')),
    ).toEqual(['Shared start', 'Branch A prompt'])
  })

  it('refuses switching when running, when node is missing, or when neither RPC nor extension supports it', async () => {
    const entries = branchedEntries()
    const setup = await connect({
      script: (pi) => {
        pi.handlers.get_entries = () => ({ entries, leafId: 'a2b' })
        // Neither top-level navigate_tree nor extension command is registered.
        pi.handlers.get_commands = () => ({ commands: [] })
      },
    })
    await writeBranchedFile(setup, 'pi-session-1', entries)
    await setup.connection.resumeSession('pi-session-1', setup.cwd)

    // Missing target node rejects without touching the thread.
    let resetCalled = false
    await expect(
      setup.connection.switchBranch('pi-session-1', setup.cwd, 'does-not-exist', {}, () => {
        resetCalled = true
      }),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(resetCalled).toBe(false)

    // Unsupported navigation fails safely without leaking an internal slash command as a prompt.
    await expect(
      setup.connection.switchBranch('pi-session-1', setup.cwd, 'a2a', {}, () => {
        resetCalled = true
      }),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(resetCalled).toBe(false)
    expect(setup.spawned[0]!.sent('prompt')).toEqual([])

    // Switching while a turn is running is rejected immediately.
    const pi = setup.spawned[0]!
    pi.handlers.navigate_tree = () => ({ cancelled: false })
    const turnPromise = setup.connection.prompt('pi-session-1', text('still working'))
    await tick()
    await expect(
      setup.connection.switchBranch('pi-session-1', setup.cwd, 'a2a'),
    ).rejects.toBeInstanceOf(AgentRequestError)
    pi.send({ type: 'agent_settled', aborted: false })
    await turnPromise
  })

  it('rewinds cleanly on a switched non-tail branch for #2698 Edit from here', async () => {
    const entries = branchedEntries()
    let forkedEntryId: string | null = null
    const setup = await connect({
      script: (pi, index) => {
        pi.handlers.get_entries = () => ({ entries, leafId: index === 0 ? 'a2a' : 'a2b' })
        pi.handlers.navigate_tree = () => ({ cancelled: false })
        pi.handlers.fork = (command) => {
          forkedEntryId = String(command.entryId)
          pi.state = {
            ...pi.state,
            sessionId: 'pi-rewound-a',
            sessionFile: path.join(setup.agentDir, 'sessions', 'x', 't_pi-rewound-a.jsonl'),
          }
          return { text: '', cancelled: false }
        }
      },
    })
    await writeBranchedFile(setup, 'pi-session-1', entries)
    await setup.connection.resumeSession('pi-session-1', setup.cwd)
    await setup.connection.switchBranch('pi-session-1', setup.cwd, 'a2a')

    // Even though the disposable rewind process opens with default leaf 'a2b', PiConnection uses
    // the remembered active leaf 'a2a' so editing Branch A's prompt locates 'u2a' cleanly.
    const rewound = await setup.connection.rewindSession(
      'pi-session-1',
      setup.cwd,
      { ref: 'u2a', text: 'Branch A prompt', occurrence: 1 },
      null,
    )
    expect(rewound).toEqual({ sessionId: 'pi-rewound-a' })
    expect(forkedEntryId).toBe('u2a')
  })

  it('forks from the selected non-tail branch leaf instead of the disk tail (#5980)', async () => {
    const entries: PiEntry[] = [
      ...branchedEntries(),
      {
        type: 'message',
        id: 'u3a',
        parentId: 'a2a',
        timestamp: '2026-11-20T10:01:10.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Branch A follow-up' }],
          timestamp: 1795102970000,
        },
      },
      {
        type: 'message',
        id: 'a3a',
        parentId: 'u3a',
        timestamp: '2026-11-20T10:01:12.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Branch A second reply' }],
          timestamp: 1795102972000,
          stopReason: 'stop',
        },
      },
    ]
    // Append Branch B after Branch A so the JSONL disk tail is 'a2b' while Branch A ends at 'a3a'.
    const ordered: PiEntry[] = [
      ...entries.filter((entry) => entry.id !== 'u2b' && entry.id !== 'a2b'),
      ...entries.filter((entry) => entry.id === 'u2b' || entry.id === 'a2b'),
    ]
    const leavesByProc: (string | null)[] = []
    let cutEntryId: string | null = null
    const setup = await connect({
      script: (pi, index) => {
        leavesByProc[index] = 'a2b'
        pi.handlers.get_entries = () => ({ entries: ordered, leafId: leavesByProc[index] ?? 'a2b' })
        pi.handlers.navigate_tree = (command) => {
          leavesByProc[index] = String(command.targetId)
          return { cancelled: false }
        }
        pi.handlers.fork = (command) => {
          cutEntryId = String(command.entryId)
          pi.state = {
            ...pi.state,
            sessionId: 'pi-cut-a',
            sessionFile: path.join(setup.agentDir, 'sessions', 'x', 't_pi-cut-a.jsonl'),
          }
          return { text: cutEntryId, cancelled: false }
        }
      },
    })
    const sourceFile = await writeBranchedFile(setup, 'pi-session-1', ordered)
    await setup.connection.resumeSession('pi-session-1', setup.cwd)
    await setup.connection.switchBranch('pi-session-1', setup.cwd, 'a3a')

    // 1. Immediate fork with explicit branchLeafId syncs the fork process to 'a3a' (not disk tail 'a2b').
    const forkedExplicit = await setup.connection.forkSession('pi-session-1', setup.cwd, {
      branchLeafId: 'a3a',
    })
    expect(setup.spawned[1]!.options.args.slice(-2)).toEqual(['--fork', sourceFile])
    expect(setup.spawned[1]!.sent('navigate_tree')).toEqual([
      expect.objectContaining({ type: 'navigate_tree', targetId: 'a3a', summarize: false }),
    ])
    expect(
      (await setup.connection.listBranches(forkedExplicit.sessionId, setup.cwd)).activeLeafId,
    ).toBe('a3a')

    // 2. Forking without an explicit branchLeafId inherits the source's remembered selected leaf.
    const forkedImplicit = await setup.connection.forkSession('pi-session-1', setup.cwd)
    expect(setup.spawned[2]!.sent('navigate_tree')).toEqual([
      expect.objectContaining({ type: 'navigate_tree', targetId: 'a3a', summarize: false }),
    ])
    expect(
      (await setup.connection.listBranches(forkedImplicit.sessionId, setup.cwd)).activeLeafId,
    ).toBe('a3a')

    // 3. Historical-point cut on Branch A syncs to Branch A first and cuts at Branch A's next prompt.
    const forkedCut = await setup.connection.forkSession(
      'pi-session-1',
      setup.cwd,
      { branchLeafId: 'a3a' },
      { messageId: '1795102962000-0', text: 'Branch A reply', occurrence: 1 },
    )
    expect(setup.spawned[3]!.sent('navigate_tree')).toEqual([
      expect.objectContaining({ type: 'navigate_tree', targetId: 'a3a', summarize: false }),
    ])
    expect(cutEntryId).toBe('u3a')
    expect(forkedCut.sessionId).toBe('pi-cut-a')

    // 4. Ordinary tail fork (no non-tail branch leaf selected) skips navigate_tree.
    await setup.connection.forkSession('pi-session-1', setup.cwd, { branchLeafId: null })
    expect(setup.spawned[4]!.sent('navigate_tree')).toEqual([])
  })
})

describe('extension status and widgets (#1837)', () => {
  it('syncs fire-and-forget setStatus and setWidget updates, strips ANSI, ignores internal keys, and clears on empty', async () => {
    const { connection, spawned, cwd } = await connect({
      script: (pi) => {
        // Extensions may publish status/widget during session_start before register() runs.
        pi.send(
          {
            type: 'extension_ui_request',
            id: 'kettu-scope',
            method: 'setStatus',
            statusKey: 'kettu.model-scope',
            statusText: JSON.stringify({ models: ['example/small-model'] }),
          },
          {
            type: 'extension_ui_request',
            id: 'kettu-nav',
            method: 'setStatus',
            statusKey: NAVIGATE_READY_STATUS,
            statusText: '1',
          },
          {
            type: 'extension_ui_request',
            id: 's-init',
            method: 'setStatus',
            statusKey: 'git',
            statusText: '\x1b[32mmain\x1b[0m',
          },
          {
            type: 'extension_ui_request',
            id: 'w-init',
            method: 'setWidget',
            widgetKey: 'tasks',
            widgetLines: ['\x1b[1mTasks\x1b[0m', '1/3 done'],
            widgetPlacement: 'aboveEditor',
          },
        )
      },
    })
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)

    // Startup status & widget arrive on register(), without internal kettu.* statuses.
    expect(seen.thread().session.extensionUi).toEqual({
      statuses: [{ key: 'git', text: 'main' }],
      widgets: [{ key: 'tasks', lines: ['Tasks', '1/3 done'], placement: 'aboveEditor' }],
    })

    const pi = spawned[0]!
    // Live updates, in-place replacement, belowEditor placement, and unsupported TUI hooks.
    pi.send(
      {
        type: 'extension_ui_request',
        id: 's-update',
        method: 'setStatus',
        statusKey: 'git',
        statusText: 'feat/1837',
      },
      {
        type: 'extension_ui_request',
        id: 'w-below',
        method: 'setWidget',
        widgetKey: 'footer-note',
        widgetLines: ['Watch mode active'],
        widgetPlacement: 'belowEditor',
      },
      {
        type: 'extension_ui_request',
        id: 'title-1',
        method: 'setTitle',
        title: 'Ignored title',
      },
      {
        type: 'extension_ui_request',
        id: 'custom-1',
        method: 'custom',
      },
    )
    await tick()

    expect(seen.thread().session.extensionUi).toEqual({
      statuses: [{ key: 'git', text: 'feat/1837' }],
      widgets: [
        { key: 'tasks', lines: ['Tasks', '1/3 done'], placement: 'aboveEditor' },
        { key: 'footer-note', lines: ['Watch mode active'], placement: 'belowEditor' },
      ],
    })
    // Fire-and-forget: never send extension_ui_response, and keep transcript empty.
    expect(pi.sent('extension_ui_response')).toEqual([])
    expect(seen.entries()).toEqual([])

    // Clearing all keys sets extensionUi back to null.
    pi.send(
      {
        type: 'extension_ui_request',
        id: 's-clear',
        method: 'setStatus',
        statusKey: 'git',
        statusText: undefined,
      },
      {
        type: 'extension_ui_request',
        id: 'w-clear-1',
        method: 'setWidget',
        widgetKey: 'tasks',
        widgetLines: undefined,
      },
      {
        type: 'extension_ui_request',
        id: 'w-clear-2',
        method: 'setWidget',
        widgetKey: 'footer-note',
        widgetLines: [],
      },
    )
    await tick()

    expect(seen.thread().session.extensionUi).toBeNull()
    expect(pi.sent('extension_ui_response')).toEqual([])
  })

  it('isolates extension UI across concurrent Pi sessions and clears on process exit or close', async () => {
    const { connection, spawned, cwd } = await connect({
      script: (pi, index) => {
        pi.state = { ...pi.state, sessionId: `pi-session-${index + 1}` }
      },
    })
    const first = await connection.newSession(cwd)
    const second = await connection.newSession(cwd)
    const seenA = watch()
    const seenB = watch()
    connection.register(first.sessionId, seenA.target)
    connection.register(second.sessionId, seenB.target)

    const piA = spawned[0]!
    const piB = spawned[1]!

    piA.send({
      type: 'extension_ui_request',
      id: 'a1',
      method: 'setStatus',
      statusKey: 'lint',
      statusText: 'Session A: ok',
    })
    piB.send({
      type: 'extension_ui_request',
      id: 'b1',
      method: 'setWidget',
      widgetKey: 'summary',
      widgetLines: ['Session B only'],
    })
    await tick()

    expect(seenA.thread().session.extensionUi).toEqual({
      statuses: [{ key: 'lint', text: 'Session A: ok' }],
      widgets: [],
    })
    expect(seenB.thread().session.extensionUi).toEqual({
      statuses: [],
      widgets: [{ key: 'summary', lines: ['Session B only'], placement: 'aboveEditor' }],
    })

    // Unexpected exit of session A clears only A; B stays untouched.
    piA.exit(1)
    await tick()
    expect(seenA.thread().session.extensionUi).toBeNull()
    expect(seenB.thread().session.extensionUi).toEqual({
      statuses: [],
      widgets: [{ key: 'summary', lines: ['Session B only'], placement: 'aboveEditor' }],
    })

    // Closing session B clears B's live extension UI.
    await connection.closeSession(second.sessionId)
    expect(seenB.thread().session.extensionUi).toBeNull()
  })

  it('keeps hidden sessions silent and resyncs extension UI on target re-registration', async () => {
    const { connection, spawned, cwd } = await connect({
      script: (pi, index) => {
        pi.state = { ...pi.state, sessionId: `pi-s-${index + 1}` }
      },
    })
    const visible = await connection.newSession(cwd)
    const hidden = await connection.newSession(cwd, { hidden: 'side' })
    const seenVisible = watch()
    const seenHidden = watch()
    connection.register(visible.sessionId, seenVisible.target)
    connection.register(hidden.sessionId, seenHidden.target)

    spawned[0]!.send({
      type: 'extension_ui_request',
      id: 'v1',
      method: 'setStatus',
      statusKey: 'mode',
      statusText: 'Watch',
    })
    spawned[1]!.send({
      type: 'extension_ui_request',
      id: 'h1',
      method: 'setStatus',
      statusKey: 'mode',
      statusText: 'Should not show',
    })
    await tick()

    expect(seenVisible.thread().session.extensionUi).toEqual({
      statuses: [{ key: 'mode', text: 'Watch' }],
      widgets: [],
    })
    expect(seenHidden.thread().session.extensionUi).toBeUndefined()

    // A fresh target registering for the same live session receives current extensionUi immediately.
    const reconnected = watch()
    connection.register(visible.sessionId, reconnected.target)
    expect(reconnected.thread().session.extensionUi).toEqual({
      statuses: [{ key: 'mode', text: 'Watch' }],
      widgets: [],
    })
  })

  it('aborts a hanging hidden side fork via signal, skips Kettu extension, and keeps parent session untouched', async () => {
    const setup = await connect({
      script: (pi, index) => {
        if (index === 0) {
          pi.state = { ...pi.state, sessionId: 'pi-parent' }
          return
        }
        // Second spawned process (hidden side fork) never answers get_state.
        pi.handlers.get_state = () => {
          throw new Error('silent')
        }
        pi.send = () => {}
      },
    })
    const { connection, spawned, cwd, providers } = setup
    const source = await sessionFile(setup, 'pi-parent')
    await connection.resumeSession('pi-parent', cwd)
    const seenParent = watch()
    connection.register('pi-parent', seenParent.target)
    const providerUpdatesBefore = providers.length

    const controller = new AbortController()
    const forking = connection.forkSession('pi-parent', cwd, {
      hidden: 'side',
      signal: controller.signal,
    })
    await vi.waitFor(() => expect(spawned).toHaveLength(2))
    expect(spawned[1]!.options.args).toContain('--fork')
    expect(spawned[1]!.options.args).toContain(source)
    // Hidden side forks do not need Kettu's extension.
    expect(spawned[1]!.options.args).not.toContain('-e')

    controller.abort(new Error('cancelled suggestion'))
    await expect(forking).rejects.toThrow('cancelled suggestion')
    await tick()
    expect(spawned[1]!.exitCode).toBe(0)
    expect(providers).toHaveLength(providerUpdatesBefore)
    expect(seenParent.entries()).toEqual([])
    expect(seenParent.effects).toEqual([])
  })

  it('keeps hidden fork unsolicited agent_start and id reuse from leaking to the parent session', async () => {
    const setup = await connect({
      script: (pi, index) => {
        if (index === 0) {
          pi.state = { ...pi.state, sessionId: 'pi-parent' }
        } else if (index === 1) {
          // Simulates a buggy fork returning the parent's sessionId.
          pi.state = {
            ...pi.state,
            sessionId: 'pi-parent',
            sessionFile: path.join(setup.agentDir, 'sessions', 'x', 't_dup.jsonl'),
          }
        } else {
          pi.state = {
            ...pi.state,
            sessionId: 'pi-hidden-fork',
            sessionFile: path.join(setup.agentDir, 'sessions', 'x', 't_hidden.jsonl'),
          }
        }
      },
    })
    const { connection, spawned, cwd, providers } = setup
    const source = await sessionFile(setup, 'pi-parent')
    await connection.resumeSession('pi-parent', cwd)
    const seenParent = watch()
    connection.register('pi-parent', seenParent.target)
    const providerUpdatesBefore = providers.length

    // A fork that reuses an active session id is rejected and leaves the parent live.
    await expect(connection.forkSession('pi-parent', cwd, { hidden: 'side' })).rejects.toThrow(
      /reused an active session id/i,
    )
    expect((await stat(source)).isFile()).toBe(true)

    // A valid hidden fork suppresses unsolicited agent_start / error events and provider overwrites.
    const hidden = await connection.forkSession('pi-parent', cwd, { hidden: 'side' })
    expect(hidden.sessionId).toBe('pi-hidden-fork')
    const seenHidden = watch()
    connection.register(hidden.sessionId, seenHidden.target)
    spawned[2]!.send(
      { type: 'agent_start' },
      { type: 'extension_error', error: 'boom' },
      {
        type: 'extension_ui_request',
        id: 'n1',
        method: 'notify',
        notifyType: 'error',
        message: 'fail',
      },
      { type: 'agent_settled', aborted: false },
    )
    await tick()
    expect(providers).toHaveLength(providerUpdatesBefore)
    expect(seenHidden.entries()).toEqual([])
    expect(seenHidden.effects).toEqual([])
    expect(seenParent.entries()).toEqual([])
    expect(seenParent.effects).toEqual([])
    await connection.removeHidden(hidden.sessionId, () => {})
  })

  it('launches hidden suggestion forks with --no-extensions and lowers thinking level without mutating parent', async () => {
    const setup = await connect({
      script: (pi, index) => {
        if (index === 0) {
          pi.state = { ...pi.state, sessionId: 'pi-parent', thinkingLevel: 'high' }
          return
        }
        pi.state = {
          ...pi.state,
          sessionId: `pi-fork-${index}`,
          thinkingLevel: 'high',
          sessionFile: path.join(setup.agentDir, 'sessions', 'x', `t_fork_${index}.jsonl`),
        }
      },
    })
    const { connection, spawned, cwd } = setup
    const source = await sessionFile(setup, 'pi-parent')
    const parentSetup = await connection.resumeSession('pi-parent', cwd)
    expect(parentSetup.config.find((o) => o.id === 'thought_level')?.value).toBe('high')
    const seenParent = watch()
    connection.register('pi-parent', seenParent.target)

    // 1. Suggestion fork passes --no-extensions and omits Kettu's extension (-e).
    const suggestFork = await connection.forkSession('pi-parent', cwd, { hidden: 'suggest' })
    expect(spawned[1]!.options.args).toContain('--no-extensions')
    expect(spawned[1]!.options.args).not.toContain('-e')
    expect(spawned[1]!.options.args).toContain('--fork')
    expect(spawned[1]!.options.args).toContain(source)

    // Lowering thought_level on the suggestion fork only targets the fork process.
    const updatedFork = await connection.setConfigOption(
      suggestFork.sessionId,
      'thought_level',
      'low',
    )
    expect(updatedFork.find((o) => o.id === 'thought_level')?.value).toBe('low')
    expect(spawned[1]!.commands).toContainEqual(
      expect.objectContaining({ type: 'set_thinking_level', level: 'low' }),
    )
    expect(spawned[0]!.commands.some((cmd) => cmd.type === 'set_thinking_level')).toBe(false)
    expect(spawned[0]!.state.thinkingLevel).toBe('high')
    expect(seenParent.effects).toEqual([])
    await connection.removeHidden(suggestFork.sessionId, () => {})

    // 2. Ordinary side-chat fork keeps user extensions enabled (no --no-extensions).
    const sideFork = await connection.forkSession('pi-parent', cwd, { hidden: 'side' })
    expect(spawned[2]!.options.args).not.toContain('--no-extensions')
    expect(spawned[2]!.options.args).not.toContain('-e')
    await connection.removeHidden(sideFork.sessionId, () => {})

    // 3. Hidden titles session also skips user extensions (--no-extensions) to avoid extra tool context.
    const titlesSession = await connection.newSession(cwd, { hidden: 'titles' })
    expect(spawned[3]!.options.args).toContain('--no-extensions')
    expect(spawned[3]!.options.args).not.toContain('-e')
    await connection.removeHidden(titlesSession.sessionId, () => {})
  })

  it('captures token usage, model, and cold-start/turn timings from collectWithUsage on suggestion forks', async () => {
    const setup = await connect({
      script: (pi, index) => {
        if (index === 0) {
          pi.state = { ...pi.state, sessionId: 'pi-parent', thinkingLevel: 'high' }
          return
        }
        pi.state = {
          ...pi.state,
          sessionId: `pi-suggest-${index}`,
          thinkingLevel: 'low',
          sessionFile: path.join(setup.agentDir, 'sessions', 'x', `t_suggest_${index}.jsonl`),
        }
        pi.handlers.prompt = (_command, proc) => {
          proc.send(
            { type: 'agent_start' },
            {
              type: 'message_end',
              message: {
                role: 'assistant',
                provider: 'anthropic',
                model: 'claude-sonnet-4-5',
                content: [{ type: 'text', text: 'Run the unit tests' }],
                usage: {
                  input: 120,
                  output: 18,
                  cacheRead: 2400,
                  cacheWrite: 80,
                  reasoning: 6,
                  totalTokens: 2624,
                },
                stopReason: 'stop',
              },
            },
            { type: 'agent_settled', aborted: false },
          )
          return { disposition: 'started' }
        }
      },
    })
    const { connection, cwd } = setup
    await sessionFile(setup, 'pi-parent')
    await connection.resumeSession('pi-parent', cwd)

    const fork = await connection.forkSession('pi-parent', cwd, { hidden: 'suggest' })
    const first = await connection.collectWithUsage(fork.sessionId, 'What next?')
    expect(first.texts).toEqual(['Run the unit tests'])
    expect(first.model).toBe('anthropic/claude-sonnet-4-5')
    expect(first.tokens).toEqual({
      total: 2624,
      input: 120,
      output: 18,
      thought: 6,
      cacheRead: 2400,
      cacheWrite: 80,
    })
    expect(first.models).toEqual([
      {
        model: 'anthropic/claude-sonnet-4-5',
        tokens: first.tokens,
      },
    ])
    expect(first.durationMs).toBeGreaterThanOrEqual(0)
    expect(typeof first.coldStartMs).toBe('number')
    expect(first.coldStartMs).toBeGreaterThanOrEqual(0)

    // A second collect on the same warm process reports 0ms cold-start while keeping collect() compatible.
    const second = await connection.collectWithUsage(fork.sessionId, 'Anything else?')
    expect(second.coldStartMs).toBe(0)
    expect(second.tokens?.cacheRead).toBe(2400)
    expect(await connection.collect(fork.sessionId, 'Plain collect')).toEqual([
      'Run the unit tests',
    ])
    await connection.removeHidden(fork.sessionId, () => {})
  })
})

describe('Pi enforced permission gate for Routines and workflow steps', () => {
  it('launches with --no-extensions, omits builtin:codemode, passes nonce/autoAllow, and rejects Pi < 1.0.0', async () => {
    const oldPi = await connect({ version: '0.99.0' })
    expect(oldPi.connection.allowsKettuTools).toBe(false)
    await expect(
      oldPi.connection.newSession(oldPi.cwd, { enforcePermissions: true }),
    ).rejects.toThrow(/1\.0\.0/)
    expect(oldPi.spawned).toHaveLength(0)

    const { connection, spawned, cwd } = await connect({ version: '1.5.2' })
    expect(connection.allowsKettuTools).toBe(true)
    const kettuServer: McpServer = {
      type: 'http',
      name: 'kettu',
      url: 'http://127.0.0.1:4100/mcp',
      headers: [],
      autoAllow: ['set_plan', 'report_step'],
    }
    const thirdParty: McpServer = {
      type: 'http',
      name: 'external',
      url: 'https://external.example/mcp',
      headers: [],
      autoAllow: ['dangerous'],
    }
    await connection.newSession(cwd, {
      enforcePermissions: true,
      mcpServers: [kettuServer, thirdParty],
    })
    const { args, env } = spawned[0]!.options
    expect(args).toContain('--no-extensions')
    expect(args).toContain('builtin:mcp')
    expect(args).toContain('builtin:tool-search')
    expect(args).toContain('builtin:llama.cpp')
    expect(args).not.toContain('builtin:codemode')
    expect(env[PERMISSION_GATE_VARIABLE]).toBe('1')
    expect(env[PERMISSION_NONCE_VARIABLE]).toMatch(/^[a-f0-9]{64}$/)
    const autoAllow = JSON.parse(env[PERMISSION_AUTO_ALLOW_VARIABLE]!) as string[]
    expect(autoAllow).toEqual(
      expect.arrayContaining(['tool_search', 'mcp__kettu__set_plan', 'mcp__kettu__report_step']),
    )
    expect(autoAllow.some((name) => name.includes('external'))).toBe(false)
  })

  it('enforces Routine read-only and workflow scopes, blocks escapes/forgeries, and cancels unattended waits cleanly', async () => {
    const { connection, spawned, cwd } = await connect({ version: '1.5.2' })
    const outside = path.join(path.dirname(cwd), 'outside-secret.txt')
    await writeFile(path.join(cwd, 'inside.txt'), 'ok\n')
    await mkdir(path.join(cwd, '.git'), { recursive: true })
    await writeFile(path.join(cwd, '.git', 'config'), '[core]\n')
    await writeFile(outside, 'secret\n')
    await symlink(outside, path.join(cwd, 'escape-link'))

    const opened = await connection.newSession(cwd, { enforcePermissions: true })
    const pi = spawned[0]!
    const nonce = pi.options.env[PERMISSION_NONCE_VARIABLE]!

    let pendingResolve: ((answer: PermissionAnswer) => void) | null = null
    let pendingSignal: AbortSignal | null = null
    const readScope = { level: 'read' as const, web: false }
    const seen = watch((request, signal) => {
      const entry = seen.thread().byId[request.toolEntryId]
      const auto =
        entry?.kind === 'tool'
          ? scopeAnswer(
              readScope,
              cwd,
              {
                toolKind: entry.toolKind,
                locations: entry.locations.map((loc) => loc.path),
                options: request.options,
              },
              process.platform as 'darwin' | 'linux' | 'win32',
            )
          : null
      if (auto) return Promise.resolve({ optionId: auto })
      pendingSignal = signal
      return new Promise<PermissionAnswer>((resolve, reject) => {
        pendingResolve = resolve
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    connection.register(opened.sessionId, seen.target)

    const sendGate = (
      id: string,
      toolCallId: string,
      toolName: string,
      input: unknown,
      n = nonce,
    ) =>
      pi.send({
        type: 'extension_ui_request',
        id,
        method: 'confirm',
        title: PERMISSION_TITLE,
        message: JSON.stringify({
          nonce: n,
          toolCallId,
          toolName,
          input,
          parentToolCallId: null,
        }),
      })

    // 1. In-project read (after tool_execution_start) updates the existing entry and auto-allows.
    pi.send({
      type: 'tool_execution_start',
      toolCallId: 'call-read',
      toolName: 'read',
      args: { path: 'inside.txt' },
    })
    sendGate('req-read', 'call-read', 'read', { path: 'inside.txt' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-read',
        confirmed: true,
      }),
    )
    expect(seen.entries().filter((e) => e.id === 't:call-read')).toHaveLength(1)

    // 2. Forged permission gate request with wrong nonce is rejected immediately without prompting.
    const askedBeforeForge = seen.asked.length
    sendGate('req-forged', 'call-forge', 'bash', { command: 'whoami' }, 'wrong-nonce')
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-forged',
        confirmed: false,
      }),
    )
    expect(seen.asked).toHaveLength(askedBeforeForge)

    // 3. Symlink escape on read is held out-of-scope; rejecting returns confirmed: false.
    sendGate('req-escape', 'call-escape', 'read', { path: 'escape-link' })
    await vi.waitFor(() => expect(pendingResolve).not.toBeNull())
    pendingResolve!({ optionId: 'reject' })
    pendingResolve = null
    pendingSignal = null
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-escape',
        confirmed: false,
      }),
    )

    // 3b. Pi 1.11+ literal `@`, Unicode NBSP, and macOS curly-quote symlink escapes are also held.
    await symlink(outside, path.join(cwd, '@draft.md'))
    await symlink(outside, path.join(cwd, 'notes\u00A0v2.md'))
    await symlink(outside, path.join(cwd, 'it\u2019s.md'))
    for (const [reqId, callId, targetPath] of [
      ['req-escape-at', 'call-escape-at', '@draft.md'],
      ['req-escape-nbsp', 'call-escape-nbsp', 'notes\u00A0v2.md'],
      ['req-escape-curly', 'call-escape-curly', "it's.md"],
    ] as const) {
      sendGate(reqId, callId, 'read', { path: targetPath })
      await vi.waitFor(() => expect(pendingResolve).not.toBeNull())
      const entry = seen.thread().byId[`t:${callId}`]
      expect(entry?.kind).toBe('tool')
      if (entry?.kind === 'tool') {
        expect(
          resolvedScopeAnswer(
            readScope,
            cwd,
            {
              toolKind: entry.toolKind,
              locations: entry.locations.map((loc) => loc.path),
              options: [
                { id: 'allow-once', kind: 'allow_once' },
                { id: 'reject', kind: 'reject_once' },
              ],
            },
            process.platform as 'darwin' | 'linux' | 'win32',
          ),
        ).toBeNull()
      }
      pendingResolve!({ optionId: 'reject' })
      pendingResolve = null
      pendingSignal = null
      await vi.waitFor(() =>
        expect(pi.sent('extension_ui_response')).toContainEqual({
          type: 'extension_ui_response',
          id: reqId,
          confirmed: false,
        }),
      )
    }

    // 3c. Benign in-workspace literal `@` file auto-allows in read scope.
    await mkdir(path.join(cwd, '@types'), { recursive: true })
    await writeFile(path.join(cwd, '@types', 'global.d.ts'), 'export {}\n')
    sendGate('req-at-ok', 'call-at-ok', 'read', { path: '@types/global.d.ts' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-at-ok',
        confirmed: true,
      }),
    )

    // 4. Write in read-only scope waits; cancelling the turn sends cancelled: true without hanging.
    pi.runs.push([{ type: 'agent_start' }])
    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'do work' }])
    await vi.waitFor(() => expect(pi.sent('prompt')).toHaveLength(1))
    sendGate('req-write', 'call-write', 'write', { path: 'inside.txt', content: 'mutated' })
    await vi.waitFor(() => expect(pendingSignal).not.toBeNull())
    const writeSignal = pendingSignal!
    await connection.cancel(opened.sessionId)
    expect(writeSignal.aborted).toBe(true)
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-write',
        cancelled: true,
      }),
    )
    expect((await running).stopReason).toBe('cancelled')
    await connection.closeSession(opened.sessionId)
  })

  it('rejects forged __kettu_permission__ dialogs with wrong nonce in ordinary sessions', async () => {
    const { connection, spawned, cwd } = await connect({ version: '1.5.2' })
    const opened = await connection.newSession(cwd)
    const seen = watch()
    connection.register(opened.sessionId, seen.target)
    spawned[0]!.send({
      type: 'extension_ui_request',
      id: 'req-spoof',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({ nonce: 'any', toolCallId: 'c1', toolName: 'bash', input: {} }),
    })
    await vi.waitFor(() =>
      expect(spawned[0]!.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-spoof',
        confirmed: false,
      }),
    )
    expect(seen.asked).toHaveLength(0)
  })

  it('stops a tool a plugin stops, whatever the mode, and answers no forged check', async () => {
    let watched = false
    const { connection, spawned, cwd } = await connect({
      version: '1.5.2',
      toolPlugins: () => watched,
    })
    await connection.newSession(cwd)
    expect(spawned[0]!.options.env[TOOL_CHECK_VARIABLE]).toBeUndefined()
    watched = true
    const opened = await connection.newSession(cwd)
    const pi = spawned[1]!
    expect(pi.options.env[TOOL_CHECK_VARIABLE]).toBe('1')
    const nonce = pi.options.env[PERMISSION_NONCE_VARIABLE]!
    const seen = watch()
    const shown: string[] = []
    let answer: ToolStop | null = { stop: 'Stopped by the plugin "guard": not here' }
    connection.register(
      opened.sessionId,
      Object.assign(seen.target, {
        hasToolPlugins: () => true,
        beforeTool: async (request: PermissionRequest) => {
          shown.push(request.toolCallId)
          return answer
        },
      }),
    )
    const check = (id: string, n = nonce) =>
      pi.send({
        type: 'extension_ui_request',
        id,
        method: 'input',
        title: TOOL_CHECK_TITLE,
        placeholder: JSON.stringify({
          nonce: n,
          toolCallId: `call-${id}`,
          toolName: 'bash',
          input: { command: 'whoami' },
          parentToolCallId: null,
        }),
      })
    const answered = (reply: Record<string, unknown>) =>
      vi.waitFor(() =>
        expect(pi.sent('extension_ui_response')).toContainEqual({
          type: 'extension_ui_response',
          ...reply,
        }),
      )
    check('stopped')
    await answered({ id: 'stopped', value: 'Stopped by the plugin "guard": not here' })
    answer = null
    check('goes-on')
    await answered({ id: 'goes-on', cancelled: true })
    check('forged', 'wrong-nonce')
    await answered({ id: 'forged', cancelled: true })
    expect(shown).toEqual(['call-stopped', 'call-goes-on'])
    expect(seen.asked).toHaveLength(0)
  })

  it('settles pending permission dialogs and clears extension UI BEFORE sending clear_queue/abort on cancel (#4159)', async () => {
    const { connection, spawned, cwd } = await connect({ version: '1.5.2' })
    const opened = await connection.newSession(cwd, { enforcePermissions: true })
    const pi = spawned[0]!
    const nonce = pi.options.env[PERMISSION_NONCE_VARIABLE]!

    let pendingSignal: AbortSignal | null = null
    const seen = watch((_request, signal) => {
      pendingSignal = signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error))
      })
    })
    connection.register(opened.sessionId, seen.target)

    // Populate extension UI status so we also verify cancel() clears extensionUi cleanly.
    pi.send({
      type: 'extension_ui_request',
      id: 'st-1',
      method: 'setStatus',
      statusKey: 'gate',
      statusText: 'Awaiting approval',
    })
    await vi.waitFor(() =>
      expect(seen.thread().session.extensionUi?.statuses).toEqual([
        { key: 'gate', text: 'Awaiting approval' },
      ]),
    )

    pi.runs.push([{ type: 'agent_start' }])
    const running = connection.prompt(opened.sessionId, [{ type: 'text', text: 'run bash' }])
    await vi.waitFor(() => expect(pi.sent('prompt')).toHaveLength(1))

    pi.send({
      type: 'extension_ui_request',
      id: 'req-gate-cancel',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce,
        toolCallId: 'call-gate-cancel',
        toolName: 'bash',
        input: { command: 'echo hi' },
      }),
    })
    await vi.waitFor(() => expect(pendingSignal).not.toBeNull())

    await connection.cancel(opened.sessionId)
    expect(pendingSignal!.aborted).toBe(true)
    expect(seen.thread().session.extensionUi).toBeNull()
    expect((await running).stopReason).toBe('cancelled')

    // Wire ordering: extension_ui_response(cancelled) must precede clear_queue and abort, and fire once.
    const types = pi.commands.map((cmd) => cmd.type)
    const uiIdx = types.indexOf('extension_ui_response')
    const clearIdx = types.indexOf('clear_queue')
    const abortIdx = types.indexOf('abort')
    expect(uiIdx).toBeGreaterThanOrEqual(0)
    expect(clearIdx).toBeGreaterThan(uiIdx)
    expect(abortIdx).toBeGreaterThan(clearIdx)
    expect(pi.sent('extension_ui_response')).toEqual([
      { type: 'extension_ui_response', id: 'req-gate-cancel', cancelled: true },
    ])

    await connection.closeSession(opened.sessionId)
  })

  it('uses --no-approve on Pi >= 1.8.0 for enforced sessions and keeps ordinary sessions native unless opted in', async () => {
    let enabled = false
    const { connection, spawned, cwd } = await connect({
      version: '1.8.0',
      piPermissionModes: () => enabled,
    })
    await connection.newSession(cwd, { projectTrusted: true })
    expect(spawned[0]!.options.args).not.toContain('--no-extensions')
    expect(spawned[0]!.options.args).not.toContain('--no-approve')
    expect(spawned[0]!.options.env[PERMISSION_GATE_VARIABLE]).toBeUndefined()
    expect(spawned[0]!.options.env[PROJECT_TRUST_VARIABLE]).toBe('yes')

    await connection.newSession(cwd, { enforcePermissions: true })
    expect(spawned[1]!.options.args).not.toContain('--no-extensions')
    expect(spawned[1]!.options.args).toContain('--no-approve')
    expect(spawned[1]!.options.env[PERMISSION_GATE_VARIABLE]).toBe('1')
    expect(spawned[1]!.options.env[PROJECT_TRUST_VARIABLE]).toBe('no')

    enabled = true
    await connection.newSession(cwd, { projectTrusted: true })
    expect(spawned[2]!.options.args).not.toContain('--no-extensions')
    expect(spawned[2]!.options.args).not.toContain('--no-approve')
    expect(spawned[2]!.options.env[PERMISSION_GATE_VARIABLE]).toBe('1')
    expect(spawned[2]!.options.env[PROJECT_TRUST_VARIABLE]).toBe('yes')
  })

  it('switches Pi permission modes live without restarting, applies session grants, and labels third-party extension dialogs', async () => {
    const { connection, spawned, cwd } = await connect({
      version: '1.8.0',
      piPermissionModes: true,
    })
    await writeFile(path.join(cwd, 'app.ts'), 'export const x = 1\n')
    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const nonce = pi.options.env[PERMISSION_NONCE_VARIABLE]!

    const pending: { request: PermissionRequest; resolve: (a: PermissionAnswer) => void }[] = []
    const seen = watch((request, signal) => {
      return new Promise<PermissionAnswer>((resolve, reject) => {
        pending.push({ request, resolve })
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    connection.register(opened.sessionId, seen.target)

    const sendGate = (id: string, toolCallId: string, toolName: string, input: unknown) =>
      pi.send({
        type: 'extension_ui_request',
        id,
        method: 'confirm',
        title: PERMISSION_TITLE,
        message: JSON.stringify({
          nonce,
          toolCallId,
          toolName,
          input,
          parentToolCallId: null,
        }),
      })

    // In default auto mode, safe shell commands and workspace writes allow without prompting.
    sendGate('req-auto-git', 'c-auto-1', 'bash', { command: 'git status' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-auto-git',
        confirmed: true,
      }),
    )
    expect(seen.asked).toHaveLength(0)

    // Hot-switching to default mode happens in place (no respawn) and blocks workspace edits.
    const defaultCfg = await connection.setConfigOption(opened.sessionId, 'mode', 'default')
    expect(spawned).toHaveLength(1)
    expect(defaultCfg.find((o) => o.id === 'mode')?.value).toBe('default')
    sendGate('req-def-write', 'c-def-1', 'write', {
      path: 'app.ts',
      content: 'export const x = 2\n',
    })
    await vi.waitFor(() => expect(pending).toHaveLength(1))

    // Switching up to accept-edits immediately unblocks the queued workspace edit.
    await connection.setConfigOption(opened.sessionId, 'mode', 'accept-edits')
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-def-write',
        confirmed: true,
      }),
    )

    // Third-party MCP tool prompts with a fine-grained session grant option; selecting it allows
    // subsequent calls to the same tool automatically.
    await connection.setConfigOption(opened.sessionId, 'mode', 'auto')
    sendGate('req-mcp-1', 'c-mcp-1', 'mcp__github__create_issue', { title: 'one' })
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    const mcpReq = pending[1]!
    expect(mcpReq.request.options.some((o) => o.id === PI_SESSION_ALLOW_OPTION_ID)).toBe(true)
    mcpReq.resolve({ optionId: PI_SESSION_ALLOW_OPTION_ID })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-mcp-1',
        confirmed: true,
      }),
    )
    sendGate('req-mcp-2', 'c-mcp-2', 'mcp__github__create_issue', { title: 'two' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-mcp-2',
        confirmed: true,
      }),
    )

    // Full access immediately allows even destructive bash commands at Kettu's gate without asking.
    await connection.setConfigOption(opened.sessionId, 'mode', 'full-access')
    sendGate('req-full', 'c-full-1', 'bash', { command: 'rm -rf dist' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-full',
        confirmed: true,
      }),
    )

    // User-installed Pi extension confirm dialogs still render and clearly label their source.
    pi.send({
      type: 'extension_ui_request',
      id: 'ext-confirm-1',
      method: 'confirm',
      title: 'Custom extension check',
      message: 'Allow custom action?',
    })
    await vi.waitFor(() => expect(pending).toHaveLength(3))
    expect(pending[2]!.request.reason).toBe('Requested by a Pi extension')
    pending[2]!.resolve({ optionId: 'yes' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'ext-confirm-1',
        confirmed: true,
      }),
    )
    await connection.closeSession(opened.sessionId)
  })

  it('runs Pi Plan mode end-to-end: answers plan check, hard-denies mutations, presents Plan approval card, and hot-switches on approval', async () => {
    const { connection, spawned, cwd } = await connect({
      version: '1.8.0',
      piPermissionModes: true,
    })
    await writeFile(path.join(cwd, 'notes.md'), 'hello\n')
    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const nonce = pi.options.env[PERMISSION_NONCE_VARIABLE]!

    const pending: { request: PermissionRequest; resolve: (a: PermissionAnswer) => void }[] = []
    const seen = watch((request, signal) => {
      return new Promise<PermissionAnswer>((resolve, reject) => {
        pending.push({ request, resolve })
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    connection.register(opened.sessionId, seen.target)

    // In initial auto mode, plan check reports false and forged exit_plan_mode is cancelled.
    pi.send({
      type: 'extension_ui_request',
      id: 'chk-auto',
      method: 'confirm',
      title: PLAN_CHECK_TITLE,
      message: nonce,
    })
    pi.send({
      type: 'extension_ui_request',
      id: 'exit-outside-plan',
      method: 'input',
      title: EXIT_PLAN_TITLE,
      placeholder: JSON.stringify({ nonce, toolCallId: 'c-bad', plan: '# Not in plan mode' }),
    })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'chk-auto', confirmed: false },
          { type: 'extension_ui_response', id: 'exit-outside-plan', cancelled: true },
        ]),
      ),
    )
    expect(pending).toHaveLength(0)

    // Switch accept-edits -> plan so prePlanMode remembers accept-edits.
    await connection.setConfigOption(opened.sessionId, 'mode', 'accept-edits')
    const planCfg = await connection.setConfigOption(opened.sessionId, 'mode', 'plan')
    expect(planCfg.find((o) => o.id === 'mode')?.value).toBe('plan')

    // Plan check returns true with valid nonce and false with bad nonce.
    pi.send({
      type: 'extension_ui_request',
      id: 'chk-plan',
      method: 'confirm',
      title: PLAN_CHECK_TITLE,
      message: nonce,
    })
    pi.send({
      type: 'extension_ui_request',
      id: 'chk-bad-nonce',
      method: 'confirm',
      title: PLAN_CHECK_TITLE,
      message: 'wrong-nonce',
    })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'chk-plan', confirmed: true },
          { type: 'extension_ui_response', id: 'chk-bad-nonce', confirmed: false },
        ]),
      ),
    )

    // Reads allow automatically while writes and commands are hard-denied without prompting.
    pi.send({
      type: 'extension_ui_request',
      id: 'gate-read',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce,
        toolCallId: 'c-read',
        toolName: 'read',
        input: { path: 'notes.md' },
        parentToolCallId: null,
      }),
    })
    pi.send({
      type: 'extension_ui_request',
      id: 'gate-write',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce,
        toolCallId: 'c-write',
        toolName: 'write',
        input: { path: 'notes.md', content: 'mutated' },
        parentToolCallId: null,
      }),
    })
    pi.send({
      type: 'extension_ui_request',
      id: 'gate-bash',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce,
        toolCallId: 'c-bash',
        toolName: 'bash',
        input: { command: 'git status' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'gate-read', confirmed: true },
          { type: 'extension_ui_response', id: 'gate-write', confirmed: false },
          { type: 'extension_ui_response', id: 'gate-bash', confirmed: false },
        ]),
      ),
    )
    expect(pending).toHaveLength(0)

    // First exit_plan_mode opens Plan approval card with prePlanMode (accept-edits) preferred.
    pi.send({
      type: 'tool_execution_start',
      toolCallId: 'plan-1',
      toolName: EXIT_PLAN_TOOL,
      args: { plan: '# Plan v1\n\n1. Step A' },
    })
    pi.send({
      type: 'extension_ui_request',
      id: 'exit-1',
      method: 'input',
      title: EXIT_PLAN_TITLE,
      placeholder: JSON.stringify({
        nonce,
        toolCallId: 'plan-1',
        plan: '# Plan v1\n\n1. Step A',
      }),
    })
    await vi.waitFor(() => expect(pending).toHaveLength(1))
    expect(pending[0]!.request.plan).toBe('# Plan v1\n\n1. Step A')
    expect(pending[0]!.request.options).toMatchObject([
      { id: 'exit-plan-default', kind: 'allow_once' },
      { id: 'exit-plan-accept-edits', kind: 'allow_always', preferred: true },
      { id: 'exit-plan-auto', kind: 'allow_always' },
      { id: 'keep_planning', kind: 'reject_once', note: true },
    ])

    // Choosing Keep planning with a note stays in Plan mode and preserves plan markdown on the entry.
    pending[0]!.resolve({ optionId: 'keep_planning', note: 'Include rollback step' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'exit-1',
        value: JSON.stringify({ approved: false, note: 'Include rollback step' }),
      }),
    )
    pi.send({
      type: 'tool_execution_end',
      toolCallId: 'plan-1',
      toolName: EXIT_PLAN_TOOL,
      result: { content: [{ type: 'text', text: 'Keep planning' }] },
      isError: false,
    })
    await tick()
    const planEntry1 = seen.thread().byId['t:plan-1']
    expect(planEntry1).toMatchObject({
      kind: 'tool',
      toolKind: 'switch_mode',
      status: 'completed',
      content: [{ type: 'markdown', markdown: '# Plan v1\n\n1. Step A' }],
    })

    // Second exit_plan_mode approved in auto mode hot-switches session mode and pushes updated config.
    pi.send({
      type: 'tool_execution_start',
      toolCallId: 'plan-2',
      toolName: EXIT_PLAN_TOOL,
      args: { plan: '# Plan v2\n\n1. Step A\n2. Rollback' },
    })
    pi.send({
      type: 'extension_ui_request',
      id: 'exit-2',
      method: 'input',
      title: EXIT_PLAN_TITLE,
      placeholder: JSON.stringify({
        nonce,
        toolCallId: 'plan-2',
        plan: '# Plan v2\n\n1. Step A\n2. Rollback',
      }),
    })
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    pending[1]!.resolve({ optionId: 'exit-plan-auto' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'exit-2',
        value: JSON.stringify({ approved: true, mode: 'auto' }),
      }),
    )
    expect(seen.thread().session.config.find((o) => o.id === 'mode')?.value).toBe('auto')
    expect(spawned).toHaveLength(1)

    // Subsequent workspace write is now allowed immediately in the same process.
    pi.send({
      type: 'extension_ui_request',
      id: 'gate-write-after',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce,
        toolCallId: 'c-write-after',
        toolName: 'write',
        input: { path: 'notes.md', content: 'approved' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'gate-write-after',
        confirmed: true,
      }),
    )
    await connection.closeSession(opened.sessionId)
  })

  it('auto-allows reading installed skills in default/accept-edits while guarding escapes, Pi auth, and writes', async () => {
    const virtualHome = '/kettu-virtual-home'
    const virtualAgentDir = '/kettu-virtual-pi-agent'
    const virtualSkillRoot = '/kettu-virtual-store/marketplace/skills/plugin-demo-123'
    const virtualPluginDir = '/kettu-virtual-store/marketplace/claude/plugin-a'
    const { connection, spawned, cwd } = await connect({
      version: '1.8.0',
      env: { HOME: virtualHome, PI_CODING_AGENT_DIR: virtualAgentDir },
      piPermissionModes: true,
    })

    // Also attach a real filesystem skill root containing a symlink escaping outside os.tmpdir().
    const realSkillRoot = await tempDir()
    await mkdir(path.join(realSkillRoot, 'demo'), { recursive: true })
    await writeFile(path.join(realSkillRoot, 'demo', 'SKILL.md'), '# demo\n')
    await symlink('/etc/hosts', path.join(realSkillRoot, 'demo', 'escape-hosts'))

    const opened = await connection.newSession(cwd, {
      skillRoots: [virtualSkillRoot, realSkillRoot],
      localPlugins: [virtualPluginDir],
    })
    const pi = spawned[0]!
    const nonce = pi.options.env[PERMISSION_NONCE_VARIABLE]!

    const pending: { request: PermissionRequest; resolve: (a: PermissionAnswer) => void }[] = []
    const seen = watch((request, signal) => {
      return new Promise<PermissionAnswer>((resolve, reject) => {
        pending.push({ request, resolve })
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    connection.register(opened.sessionId, seen.target)

    await connection.setConfigOption(opened.sessionId, 'mode', 'default')

    const sendGate = (id: string, toolCallId: string, toolName: string, input: unknown) =>
      pi.send({
        type: 'extension_ui_request',
        id,
        method: 'confirm',
        title: PERMISSION_TITLE,
        message: JSON.stringify({
          nonce,
          toolCallId,
          toolName,
          input,
          parentToolCallId: null,
        }),
      })

    // 1. Installed Kettu/plugin skill root, local plugin skills/, user ~/.agents/skills, and
    //    <PI_CODING_AGENT_DIR>/skills are all auto-allowed for reads in `default` mode.
    sendGate('req-managed-skill', 'c-s1', 'read', {
      path: `${virtualSkillRoot}/demo/SKILL.md`,
    })
    sendGate('req-plugin-skill', 'c-s2', 'read', {
      path: `${virtualPluginDir}/skills/helper/SKILL.md`,
    })
    sendGate('req-agents-skill', 'c-s3', 'read', {
      path: `${virtualHome}/.agents/skills/user-a/SKILL.md`,
    })
    sendGate('req-pi-skill', 'c-s4', 'read', {
      path: `${virtualAgentDir}/skills/user-b/SKILL.md`,
    })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'req-managed-skill', confirmed: true },
          { type: 'extension_ui_response', id: 'req-plugin-skill', confirmed: true },
          { type: 'extension_ui_response', id: 'req-agents-skill', confirmed: true },
          { type: 'extension_ui_response', id: 'req-pi-skill', confirmed: true },
        ]),
      ),
    )
    expect(pending).toHaveLength(0)

    // 2. Non-skill external read, symlink escape from a skill root, Pi auth read, and write into
    //    a skill root all prompt for approval.
    sendGate('req-outside', 'c-o1', 'read', { path: `${virtualHome}/notes.txt` })
    sendGate('req-escape', 'c-o2', 'read', {
      path: path.join(realSkillRoot, 'demo', 'escape-hosts'),
    })
    sendGate('req-pi-auth', 'c-o3', 'read', { path: `${virtualAgentDir}/auth.json` })
    sendGate('req-write-skill', 'c-o4', 'write', {
      path: `${virtualSkillRoot}/demo/SKILL.md`,
      content: 'tampered',
    })
    await vi.waitFor(() => expect(pending).toHaveLength(4))
    expect(pending.find((item) => item.request.toolCallId === 'c-o3')?.request.risk).toBe('risky')
    expect(pending.find((item) => item.request.toolCallId === 'c-o4')?.request.risk).toBe('risky')
    for (const item of pending) item.resolve({ optionId: 'reject' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'req-outside', confirmed: false },
          { type: 'extension_ui_response', id: 'req-escape', confirmed: false },
          { type: 'extension_ui_response', id: 'req-pi-auth', confirmed: false },
          { type: 'extension_ui_response', id: 'req-write-skill', confirmed: false },
        ]),
      ),
    )

    // 3. Switching to accept-edits still auto-allows skill reads and still prompts on skill writes.
    await connection.setConfigOption(opened.sessionId, 'mode', 'accept-edits')
    sendGate('req-ae-read', 'c-ae1', 'read', { path: `${virtualSkillRoot}/demo/SKILL.md` })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-ae-read',
        confirmed: true,
      }),
    )
    sendGate('req-ae-write', 'c-ae2', 'write', {
      path: `${virtualSkillRoot}/demo/SKILL.md`,
      content: 'tampered',
    })
    await vi.waitFor(() => expect(pending).toHaveLength(5))
    expect(pending[4]!.request.risk).toBe('risky')
    pending[4]!.resolve({ optionId: 'reject' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-ae-write',
        confirmed: false,
      }),
    )
    await connection.closeSession(opened.sessionId)
  })

  it('selects the requested model on multi-model Kettu providers and hides kettu_* from native provider/model lists', async () => {
    const piModels = [
      ...MODELS,
      {
        provider: 'kettu_deepseek',
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        contextWindow: 128_000,
      },
      {
        provider: 'kettu_deepseek',
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        contextWindow: 128_000,
      },
    ]
    const { connection, cwd, spawned, providers } = await connect({
      script: (pi) => {
        pi.models = piModels
        pi.handlers.set_model = (command) => {
          const found = piModels.find(
            (m) => m.provider === command.provider && m.id === command.modelId,
          )
          if (!found) throw new Error(`Model not found: ${String(command.modelId)}`)
          pi.state = { ...pi.state, model: found }
          return found
        }
      },
    })
    const opened = await connection.newSession(cwd, {
      providerLaunch: {
        env: {},
        piProvider: {
          providerKey: 'kettu_deepseek',
          name: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiKey: 'sk-ds-test',
          api: 'anthropic-messages',
          model: 'deepseek-reasoner',
          models: [
            {
              id: 'deepseek-chat',
              name: 'DeepSeek Chat',
              reasoning: false,
              input: ['text', 'image'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 32_000,
            },
            {
              id: 'deepseek-reasoner',
              name: 'DeepSeek Reasoner',
              reasoning: true,
              input: ['text', 'image'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 32_000,
            },
          ],
        },
      },
    })

    // 1) Pi must switch to the explicitly selected 2nd model (`deepseek-reasoner`), not `models[0]`.
    expect(spawned[0]!.sent('set_model')).toEqual([
      expect.objectContaining({
        type: 'set_model',
        provider: 'kettu_deepseek',
        modelId: 'deepseek-reasoner',
      }),
    ])

    // 2) Kettu-managed `kettu_*` providers must not pollute Pi's native `modelProviders` report.
    expect(providers.at(-1)).toEqual([{ id: 'example', models: 2 }])

    // 3) Native configOptions must keep the active `kettu_*` value without duplicating `kettu_*` choices.
    const modelOpt = opened.config.find((opt) => opt.id === 'model')
    expect(modelOpt?.value).toBe('kettu_deepseek/deepseek-reasoner')
    expect(modelOpt?.choices?.map((c) => c.value)).toEqual([
      'example/small-model',
      'example/big/model',
    ])

    await connection.closeSession(opened.sessionId)
  })

  it('refreshes thinking levels after switching to a custom provider model and preserves configured max effort end-to-end', async () => {
    const piModels = [
      { provider: 'example', id: 'small-model', name: 'Small' },
      {
        provider: 'kettu_relay',
        id: 'DeepSeek-V4-Pro',
        name: 'DeepSeek V4 Pro',
        contextWindow: 128_000,
      },
      {
        provider: 'kettu_relay',
        id: 'plain-chat',
        name: 'Plain Chat',
        contextWindow: 64_000,
      },
    ]
    const { connection, cwd, spawned } = await connect({
      script: (pi) => {
        pi.models = piModels
        pi.state = { ...pi.state, thinkingLevel: 'medium' }
        pi.handlers.get_available_thinking_levels = () =>
          (pi.state.model as { id?: string } | undefined)?.id === 'DeepSeek-V4-Pro'
            ? { levels: ['low', 'high', 'max'] }
            : { levels: ['off', 'minimal', 'low', 'medium', 'high'] }
        pi.handlers.set_model = (command) => {
          const found = piModels.find(
            (m) => m.provider === command.provider && m.id === command.modelId,
          )
          if (!found) throw new Error(`Model not found: ${String(command.modelId)}`)
          pi.state = { ...pi.state, model: found, thinkingLevel: 'high' }
          return found
        }
      },
    })

    const opened = await connection.newSession(cwd, {
      providerLaunch: {
        env: {},
        effortLevels: ['low', 'high', 'max'],
        piProvider: {
          providerKey: 'kettu_relay',
          name: 'Relay',
          baseUrl: 'https://relay.example.com/v1',
          apiKey: 'sk-relay',
          api: 'openai-completions',
          model: 'DeepSeek-V4-Pro',
          models: [
            {
              id: 'DeepSeek-V4-Pro',
              name: 'DeepSeek V4 Pro',
              reasoning: true,
              thinkingLevelMap: { off: null, minimal: null, medium: null, max: 'max' },
              input: ['text', 'image'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 32_000,
            },
          ],
        },
      },
    })

    // Initial config reflects the refreshed custom model levels (`low`, `high`, `max`), never `xhigh`.
    const initialEffort = opened.config.find((opt) => opt.id === 'thought_level')
    expect(initialEffort?.value).toBe('high')
    expect(initialEffort?.choices?.map((c) => c.value)).toEqual(['low', 'high', 'max'])

    // Selecting `max` sends `level: 'max'` directly to Pi RPC and preserves `max` in session config.
    const updated = await connection.setConfigOption(opened.sessionId, 'thought_level', 'max')
    expect(spawned[0]!.sent('set_thinking_level')).toEqual([
      expect.objectContaining({ type: 'set_thinking_level', level: 'max' }),
    ])
    const updatedEffort = updated.find((opt) => opt.id === 'thought_level')
    expect(updatedEffort?.value).toBe('max')
    expect(updatedEffort?.choices?.map((c) => c.value)).toEqual(['low', 'high', 'max'])

    await connection.closeSession(opened.sessionId)

    // Non-reasoning custom provider model (`effortLevels: []`) omits the `thought_level` option.
    const plain = await connection.newSession(cwd, {
      providerLaunch: {
        env: {},
        effortLevels: [],
        piProvider: {
          providerKey: 'kettu_relay',
          name: 'Relay',
          baseUrl: 'https://relay.example.com/v1',
          apiKey: 'sk-relay',
          api: 'openai-completions',
          model: 'plain-chat',
          models: [
            {
              id: 'plain-chat',
              name: 'Plain Chat',
              reasoning: false,
              input: ['text', 'image'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 64_000,
              maxTokens: 16_000,
            },
          ],
        },
      },
    })
    expect(plain.config.find((opt) => opt.id === 'thought_level')).toBeUndefined()
    await connection.closeSession(plain.sessionId)
  })

  it('offers off..high for unspecified provider models, sends chosen level via set_thinking_level, and hides reasoning:false (#14811)', async () => {
    const provider: CustomModelProvider = {
      id: 'relay',
      name: 'Relay',
      icon: 'custom',
      kind: 'custom',
      presetId: null,
      followPresetUpdates: false,
      isLocal: false,
      endpoints: { chat: 'https://relay.example.com/v1' },
      authKind: 'bearer',
      headers: {},
      key: { set: true, last4: '1234' },
      currency: null,
      balanceSpec: null,
      balance: null,
      budget: null,
      models: [
        {
          id: 'unknown-a',
          name: 'Unknown A',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'unknown-b',
          name: 'Unknown B',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'non-thinking',
          name: 'Non Thinking',
          contextWindow: 64_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
      status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
      createdAt: 1,
      updatedAt: 1,
    }
    const unknownLaunch = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: { providerId: provider.id, mainModel: 'unknown-a' },
      protocol: 'chat',
      model: 'unknown-a',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay',
    })
    const plainLaunch = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: { providerId: provider.id, mainModel: 'non-thinking' },
      protocol: 'chat',
      model: 'non-thinking',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay',
    })
    expect(unknownLaunch.effortLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    expect(unknownLaunch.piProvider?.models[0]).toMatchObject({ id: 'unknown-a', reasoning: true })
    expect(unknownLaunch.piProvider?.models[0]?.thinkingLevelMap).toBeUndefined()
    expect(plainLaunch.effortLevels).toEqual([])
    expect(plainLaunch.piProvider?.models.find((m) => m.id === 'non-thinking')).toMatchObject({
      reasoning: false,
    })

    const piModels = [
      { provider: 'example', id: 'small-model', name: 'Small' },
      {
        provider: 'kettu_relay',
        id: 'unknown-a',
        name: 'Unknown A',
        reasoning: true,
        contextWindow: 128_000,
      },
      {
        provider: 'kettu_relay',
        id: 'unknown-b',
        name: 'Unknown B',
        reasoning: true,
        contextWindow: 128_000,
      },
      {
        provider: 'kettu_relay',
        id: 'non-thinking',
        name: 'Non Thinking',
        reasoning: false,
        contextWindow: 64_000,
      },
    ]
    const promptLevels: string[] = []
    const { connection, cwd, spawned } = await connect({
      script: (pi) => {
        pi.models = piModels
        pi.state = { ...pi.state, thinkingLevel: 'medium' }
        pi.handlers.get_available_thinking_levels = () => ({
          levels: ['off', 'minimal', 'low', 'medium', 'high'],
        })
        pi.handlers.set_model = (command) => {
          const found = piModels.find(
            (m) => m.provider === command.provider && m.id === command.modelId,
          )
          if (!found) throw new Error(`Model not found: ${String(command.modelId)}`)
          pi.state = { ...pi.state, model: found }
          return found
        }
        pi.handlers.prompt = () => {
          promptLevels.push(String(pi.state.thinkingLevel))
          setImmediate(() => {
            pi.send(
              { type: 'agent_start' },
              {
                type: 'message_end',
                message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
              },
              { type: 'agent_settled' },
            )
          })
          return { disposition: 'started' }
        }
      },
    })

    const opened = await connection.newSession(cwd, { providerLaunch: unknownLaunch })
    const initialEffort = opened.config.find((opt) => opt.id === 'thought_level')
    expect(initialEffort?.choices?.map((c) => c.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])

    const updated = await connection.setConfigOption(opened.sessionId, 'thought_level', 'high')
    expect(spawned[0]!.sent('set_thinking_level')).toEqual([
      expect.objectContaining({ type: 'set_thinking_level', level: 'high' }),
    ])
    expect(updated.find((opt) => opt.id === 'thought_level')?.value).toBe('high')

    await connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
    expect(promptLevels).toEqual(['high'])

    // Switching to another model that also offers high keeps high on the session.
    const switched = await connection.setConfigOption(
      opened.sessionId,
      'model',
      'kettu_relay/unknown-b',
    )
    expect(switched.find((opt) => opt.id === 'thought_level')?.value).toBe('high')
    await connection.closeSession(opened.sessionId)

    const plain = await connection.newSession(cwd, { providerLaunch: plainLaunch })
    expect(plain.config.find((opt) => opt.id === 'thought_level')).toBeUndefined()
    await connection.closeSession(plain.sessionId)
  })
})

describe('Pi managed-session gate decoupling when permissionModes is disabled (#5110)', () => {
  it('omits 5-tier mode config and KETTU_PERMISSION_MODES while preserving outer scope gating and fullAccess', async () => {
    let enabled = false
    const { connection, spawned, cwd } = await connect({
      version: '1.9.0',
      piPermissionModes: () => enabled,
    })

    // 1. Enforced session with permissionModes OFF: no mode option, no KETTU_PERMISSION_MODES.
    const managed = await connection.newSession(cwd, { enforcePermissions: true })
    expect(managed.config.some((o) => o.category === 'mode')).toBe(false)
    await expect(connection.setMode(managed.sessionId, 'plan')).rejects.toThrow(
      /turned off|Settings/i,
    )

    const pi = spawned[0]!
    const env = pi.options.env
    expect(env[PERMISSION_GATE_VARIABLE]).toBe('1')
    expect(env[PERMISSION_ENFORCED_VARIABLE]).toBe('1')
    expect(env[PERMISSION_MODES_VARIABLE]).toBeUndefined()
    const nonce = env[PERMISSION_NONCE_VARIABLE]!

    const seen = watch(() => Promise.resolve({ optionId: 'reject' }))
    connection.register(managed.sessionId, seen.target)

    // Tool call still reaches outer scope pipeline (target.requestPermission).
    pi.send({
      type: 'extension_ui_request',
      id: 'req-enforced-1',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce,
        toolCallId: 'c-enforced-1',
        toolName: 'bash',
        input: { command: 'echo hi' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-enforced-1',
        confirmed: false,
      }),
    )
    expect(seen.asked).toHaveLength(1)

    // Plan check and exit_plan_mode stay disabled even with a valid nonce.
    pi.send({
      type: 'extension_ui_request',
      id: 'req-plan-chk',
      method: 'confirm',
      title: PLAN_CHECK_TITLE,
      message: nonce,
    })
    pi.send({
      type: 'extension_ui_request',
      id: 'req-exit-plan',
      method: 'input',
      title: EXIT_PLAN_TITLE,
      placeholder: JSON.stringify({ nonce, toolCallId: 'c-ep', plan: '# Plan' }),
    })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'req-plan-chk', confirmed: false },
          { type: 'extension_ui_response', id: 'req-exit-plan', cancelled: true },
        ]),
      ),
    )

    // 2. Enforced fullAccess session with permissionModes OFF auto-allows without prompting.
    const full = await connection.newSession(cwd, { enforcePermissions: true, fullAccess: true })
    expect(full.config.some((o) => o.category === 'mode')).toBe(false)
    const fullPi = spawned[1]!
    const fullSeen = watch()
    connection.register(full.sessionId, fullSeen.target)
    fullPi.send({
      type: 'extension_ui_request',
      id: 'req-full-1',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: fullPi.options.env[PERMISSION_NONCE_VARIABLE]!,
        toolCallId: 'c-full-1',
        toolName: 'bash',
        input: { command: 'npm test' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(fullPi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-full-1',
        confirmed: true,
      }),
    )
    expect(fullSeen.asked).toHaveLength(0)

    // 3. When permissionModes is ON, enforced session sets BOTH KETTU_PERMISSION_MODES and KETTU_PERMISSION_ENFORCED.
    enabled = true
    const managedOn = await connection.newSession(cwd, { enforcePermissions: true })
    expect(managedOn.config.find((o) => o.category === 'mode')?.value).toBe('default')
    expect(spawned[2]!.options.env[PERMISSION_GATE_VARIABLE]).toBe('1')
    expect(spawned[2]!.options.env[PERMISSION_MODES_VARIABLE]).toBe('1')
    expect(spawned[2]!.options.env[PERMISSION_ENFORCED_VARIABLE]).toBe('1')

    await connection.closeSession(managed.sessionId)
    await connection.closeSession(full.sessionId)
    await connection.closeSession(managedOn.sessionId)
  })

  it('enforces enforcedPermissionMode tiers (auto/accept-edits/full-access/ask) and PLUG-7 plugins when permissionModes is disabled (#6375, #6390)', async () => {
    let enabled = false
    const { connection, spawned, cwd } = await connect({
      version: '1.10.0',
      piPermissionModes: () => enabled,
    })
    await writeFile(path.join(cwd, 'package.json'), '{"name":"demo"}\n')

    // 1. enforcedPermissionMode: 'auto' (e.g. Pi bot_work with level: 'commands'):
    //    auto-allows workspace reads and safe git/npm commands while prompting on destructive commands.
    const autoSession = await connection.newSession(cwd, {
      enforcePermissions: true,
      enforcedPermissionMode: 'auto',
    })
    expect(autoSession.config.some((o) => o.category === 'mode')).toBe(false)
    const autoPi = spawned[0]!
    expect(autoPi.options.args).toContain('--no-approve')
    expect(autoPi.options.env[PERMISSION_GATE_VARIABLE]).toBe('1')
    expect(autoPi.options.env[PERMISSION_ENFORCED_VARIABLE]).toBe('1')
    expect(autoPi.options.env[PERMISSION_MODES_VARIABLE]).toBeUndefined()
    const autoNonce = autoPi.options.env[PERMISSION_NONCE_VARIABLE]!
    const autoSeen = watch(() => Promise.resolve({ optionId: 'reject' }))
    connection.register(autoSession.sessionId, autoSeen.target)

    autoPi.send({
      type: 'extension_ui_request',
      id: 'auto-read',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: autoNonce,
        toolCallId: 'c-auto-read',
        toolName: 'read',
        input: { path: 'package.json' },
        parentToolCallId: null,
      }),
    })
    autoPi.send({
      type: 'extension_ui_request',
      id: 'auto-git',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: autoNonce,
        toolCallId: 'c-auto-git',
        toolName: 'bash',
        input: { command: 'git log --oneline -3' },
        parentToolCallId: null,
      }),
    })
    autoPi.send({
      type: 'extension_ui_request',
      id: 'auto-destructive',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: autoNonce,
        toolCallId: 'c-auto-rm',
        toolName: 'bash',
        input: { command: 'rm -rf /tmp/nonexistent-test-dir' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(autoPi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'auto-read', confirmed: true },
          { type: 'extension_ui_response', id: 'auto-git', confirmed: true },
          { type: 'extension_ui_response', id: 'auto-destructive', confirmed: false },
        ]),
      ),
    )
    expect(autoSeen.asked).toHaveLength(1)

    // 2. enforcedPermissionMode: 'accept-edits' (e.g. Pi bot_work with level: 'write'):
    //    auto-allows workspace reads and edits while prompting on bash commands.
    const editSession = await connection.newSession(cwd, {
      enforcePermissions: true,
      enforcedPermissionMode: 'accept-edits',
    })
    const editPi = spawned[1]!
    const editNonce = editPi.options.env[PERMISSION_NONCE_VARIABLE]!
    const editSeen = watch(() => Promise.resolve({ optionId: 'reject' }))
    connection.register(editSession.sessionId, editSeen.target)

    editPi.send({
      type: 'extension_ui_request',
      id: 'edit-read',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: editNonce,
        toolCallId: 'c-edit-read',
        toolName: 'read',
        input: { path: 'package.json' },
        parentToolCallId: null,
      }),
    })
    editPi.send({
      type: 'extension_ui_request',
      id: 'edit-bash',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: editNonce,
        toolCallId: 'c-edit-bash',
        toolName: 'bash',
        input: { command: 'git log --oneline -3' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(editPi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'edit-read', confirmed: true },
          { type: 'extension_ui_response', id: 'edit-bash', confirmed: false },
        ]),
      ),
    )
    expect(editSeen.asked).toHaveLength(1)

    // 3. enforcedPermissionMode: 'full-access' (same-scope full-access parent -> Pi):
    //    auto-allows without prompting, AND still invokes PLUG-7 permission plugins when installed.
    const fullSession = await connection.newSession(cwd, {
      enforcePermissions: true,
      enforcedPermissionMode: 'full-access',
    })
    const fullPi = spawned[2]!
    const fullNonce = fullPi.options.env[PERMISSION_NONCE_VARIABLE]!
    let pluginDenies = false
    const pluginChecks: string[] = []
    const fullSeen = watch()
    connection.register(fullSession.sessionId, {
      ...fullSeen.target,
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async (request) => {
        pluginChecks.push(request.toolCallId)
        return pluginDenies ? { optionId: 'reject' } : null
      },
    })

    fullPi.send({
      type: 'extension_ui_request',
      id: 'full-allow',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: fullNonce,
        toolCallId: 'c-full-allow',
        toolName: 'bash',
        input: { command: 'npm test' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(fullPi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'full-allow',
        confirmed: true,
      }),
    )
    expect(pluginChecks).toContain('c-full-allow')
    expect(fullSeen.asked).toHaveLength(0)

    pluginDenies = true
    fullPi.send({
      type: 'extension_ui_request',
      id: 'full-deny',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: fullNonce,
        toolCallId: 'c-full-deny',
        toolName: 'bash',
        input: { command: 'npm test' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(fullPi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'full-deny',
        confirmed: false,
      }),
    )
    expect(pluginChecks).toContain('c-full-deny')
    expect(fullSeen.asked).toHaveLength(0)

    // 4. When permissionModes is turned ON, enforcedPermissionMode initializes the exposed mode option.
    enabled = true
    const autoOn = await connection.newSession(cwd, {
      enforcePermissions: true,
      enforcedPermissionMode: 'auto',
    })
    expect(autoOn.config.find((o) => o.category === 'mode')?.value).toBe('auto')

    await connection.closeSession(autoSession.sessionId)
    await connection.closeSession(editSession.sessionId)
    await connection.closeSession(fullSession.sessionId)
    await connection.closeSession(autoOn.sessionId)
  })

  it('auto-allows workspace reads and settles fine-grained session grants for enforced ask-mode sessions without outer scope (#7281)', async () => {
    const { connection, spawned, cwd } = await connect({
      version: '1.10.0',
      piPermissionModes: () => false,
    })
    await writeFile(path.join(cwd, 'README.md'), '# demo\n')

    // 1. Scope-gated session (no enforcedPermissionMode) still defers workspace reads to outer scope.
    const scoped = await connection.newSession(cwd, { enforcePermissions: true })
    const scopedPi = spawned[0]!
    const scopedNonce = scopedPi.options.env[PERMISSION_NONCE_VARIABLE]!
    const scopedSeen = watch(() => Promise.resolve({ optionId: 'reject' }))
    connection.register(scoped.sessionId, scopedSeen.target)
    scopedPi.send({
      type: 'extension_ui_request',
      id: 'scoped-read',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: scopedNonce,
        toolCallId: 'c-scoped-read',
        toolName: 'read',
        input: { path: 'README.md' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(scopedPi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'scoped-read',
        confirmed: false,
      }),
    )
    expect(scopedSeen.asked).toHaveLength(1)

    // 2. Delegated ask-mode session (enforcedPermissionMode: 'ask', enforcedSessionGrants: true)
    //    auto-allows workspace reads while prompting on edits/MCP and settling queued MCP gates on grant.
    const askSession = await connection.newSession(cwd, {
      enforcePermissions: true,
      enforcedPermissionMode: 'ask',
      enforcedSessionGrants: true,
    })
    expect(askSession.config.some((o) => o.category === 'mode')).toBe(false)
    const askPi = spawned[1]!
    const askNonce = askPi.options.env[PERMISSION_NONCE_VARIABLE]!
    const pendingAnswers: Array<{
      request: PermissionRequest
      resolve: (answer: PermissionAnswer) => void
    }> = []
    const askSeen = watch(
      (request, signal) =>
        new Promise<PermissionAnswer>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          pendingAnswers.push({ request, resolve })
        }),
    )
    connection.register(askSession.sessionId, askSeen.target)

    askPi.send({
      type: 'extension_ui_request',
      id: 'ask-read',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: askNonce,
        toolCallId: 'c-ask-read',
        toolName: 'read',
        input: { path: 'README.md' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() =>
      expect(askPi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'ask-read',
        confirmed: true,
      }),
    )
    expect(askSeen.asked).toHaveLength(0)

    // Two concurrent third-party MCP calls queue with PI_SESSION_ALLOW_OPTION_ID; granting the
    // first settles the second immediately via recheckPendingGates even though session.mode is null.
    askPi.send({
      type: 'extension_ui_request',
      id: 'ask-mcp-1',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: askNonce,
        toolCallId: 'c-ask-mcp-1',
        toolName: 'mcp__github__create_issue',
        input: { title: 'first' },
        parentToolCallId: null,
      }),
    })
    askPi.send({
      type: 'extension_ui_request',
      id: 'ask-mcp-2',
      method: 'confirm',
      title: PERMISSION_TITLE,
      message: JSON.stringify({
        nonce: askNonce,
        toolCallId: 'c-ask-mcp-2',
        toolName: 'mcp__github__create_issue',
        input: { title: 'second' },
        parentToolCallId: null,
      }),
    })
    await vi.waitFor(() => expect(pendingAnswers).toHaveLength(2))
    expect(
      pendingAnswers[0]!.request.options.some((o) => o.id === PI_SESSION_ALLOW_OPTION_ID),
    ).toBe(true)

    pendingAnswers[0]!.resolve({ optionId: PI_SESSION_ALLOW_OPTION_ID })
    await vi.waitFor(() =>
      expect(askPi.sent('extension_ui_response')).toEqual(
        expect.arrayContaining([
          { type: 'extension_ui_response', id: 'ask-mcp-1', confirmed: true },
          { type: 'extension_ui_response', id: 'ask-mcp-2', confirmed: true },
        ]),
      ),
    )

    await connection.closeSession(scoped.sessionId)
    await connection.closeSession(askSession.sessionId)
  })
})

describe('Pi pi-subagents RPC contract, local .jsonl tailing, and standalone offline load (#5556)', () => {
  it('ends a foreground workflow with its call or, without one, with the turn (#9778)', async () => {
    const { connection, spawned, cwd } = await connect({ version: '1.10.0' })
    const { sessionId } = await connection.newSession(cwd)
    const pi = spawned[0]!
    const seen = watch()
    connection.register(sessionId, seen.target)
    const states = (run: string) => {
      const id = piSubagentSessionId(sessionId, [run])
      return seen.effects.flatMap((effect) =>
        effect.kind === 'subagent' && effect.sessionId === id && effect.state
          ? [effect.state.kind === 'idle' ? effect.state.stopReason : effect.state.kind]
          : [],
      )
    }
    const start = (toolCallId: string, runId: string) => [
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          timestamp: 1,
          content: [
            {
              type: 'toolCall',
              id: toolCallId,
              name: 'subagent',
              arguments: { workflow: 'review', async: false },
            },
          ],
          stopReason: 'toolUse',
        },
      },
      {
        type: 'tool_execution_start',
        toolCallId,
        toolName: 'subagent',
        args: { workflow: 'review', async: false },
      },
      {
        type: 'tool_execution_update',
        toolCallId,
        toolName: 'subagent',
        partialResult: { details: { mode: 'workflow', runId, status: 'running' } },
      },
    ]
    pi.runs.push([
      { type: 'agent_start' },
      ...start('call-1', 'wf-1'),
      {
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'subagent',
        result: { content: [{ type: 'text', text: 'Workflow script timed out' }] },
        isError: true,
      },
      ...start('call-2', 'wf-2'),
    ] as never)
    const turn = connection.prompt(sessionId, text('Review it'))
    await until(() => states('wf-2').length === 1)
    expect(states('wf-1')).toEqual(['running', 'error'])
    expect(states('call-1')).toEqual([])
    expect(states('wf-2')).toEqual(['running'])
    pi.send({ type: 'agent_settled', aborted: false })
    await turn
    expect(states('wf-2')).toEqual(['running', 'cancelled'])
  })

  it('intercepts subagent-async widgets, maps subagent tree, and protects wakeup handoff with backgroundRunning', async () => {
    const { connection, spawned, cwd } = await connect({ version: '1.10.0' })
    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const seen = watch()
    connection.register(opened.sessionId, seen.target)

    const singleId = piSubagentSessionId(opened.sessionId, ['run-01a2b3c4'])
    const wfId = piSubagentSessionId(opened.sessionId, ['wf-09e8d7c6'])
    const stepId = piSubagentSessionId(opened.sessionId, ['wf-09e8d7c6', 'review'])
    expect(connection.rootOf(singleId)).toBe(opened.sessionId)
    expect(connection.rootOf(stepId)).toBe(opened.sessionId)

    const singleChild = watch()
    const wfChild = watch()
    const stepChild = watch()
    singleChild.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    connection.register(singleId, singleChild.target)
    connection.register(wfId, wfChild.target)
    connection.register(stepId, stepChild.target)

    // Send an ordinary widget plus a `subagent-async` machine snapshot.
    pi.send({
      type: 'extension_ui_request',
      id: 'w-text',
      method: 'setWidget',
      widgetKey: 'my-widget',
      widgetLines: ['Normal text'],
    })
    pi.send({
      type: 'extension_ui_request',
      id: 'w-async-1',
      method: 'setWidget',
      widgetKey: SUBAGENT_ASYNC_WIDGET_KEY,
      widgetLines: [
        `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
          kind: 'pi-subagents.async-status-snapshot',
          version: 1,
          runs: [
            {
              id: 'run-01a2b3c4',
              kind: 'subagent',
              label: 'scout',
              state: 'running',
              children: [
                {
                  id: 'run-01a2b3c4',
                  kind: 'step',
                  label: 'Map auth flow',
                  state: 'running',
                  progressText: 'Scanning src/auth/',
                  agent: 'scout',
                  model: 'anthropic/claude-sonnet-4',
                  thinking: 'medium',
                },
              ],
            },
            {
              id: 'wf-09e8d7c6',
              kind: 'workflow',
              label: 'worker, reviewer',
              state: 'running',
              children: [
                {
                  id: 'review',
                  kind: 'step',
                  label: 'Review diff',
                  state: 'running',
                  agent: 'reviewer',
                  model: 'anthropic/claude-opus-4-8',
                },
              ],
            },
          ],
        })}`,
      ],
    })

    await vi.waitFor(() =>
      expect(seen.effects.some((e) => e.kind === 'subagent' && e.sessionId === singleId)).toBe(
        true,
      ),
    )

    // Machine-protocol widget must NOT leak into SessionView.extensionUi; normal widget stays intact.
    expect(seen.thread().session.extensionUi?.widgets).toEqual([
      { key: 'my-widget', lines: ['Normal text'], placement: 'aboveEditor' },
    ])

    // Collapsed single subagent + workflow on parent; step child on workflow target.
    expect(seen.effects).toContainEqual({
      kind: 'subagent',
      sessionId: singleId,
      title: 'Map auth flow',
      description: 'Scanning src/auth/',
      canCancel: false,
      state: { kind: 'running' },
    })
    expect(wfChild.effects).toContainEqual({
      kind: 'subagent',
      sessionId: stepId,
      title: 'Review diff',
      description: 'reviewer',
      canCancel: false,
      state: { kind: 'running' },
    })
    expect(singleChild.thread().session.subagent?.model).toBe('anthropic/claude-sonnet-4 (medium)')

    // Background keep-alive is asserted while async runs are active.
    expect(seen.effects).toContainEqual({
      kind: 'backgroundRunning',
      running: true,
      listed: false,
    })

    // Clearing the async widget arms the handoff window (does NOT immediately emit false),
    // and `agent_start` (from subagent-notify wakeup) flushes `backgroundRunning: false`.
    pi.send({
      type: 'extension_ui_request',
      id: 'w-async-clear',
      method: 'setWidget',
      widgetKey: SUBAGENT_ASYNC_WIDGET_KEY,
    })
    await vi.waitFor(() =>
      expect(
        seen.effects.some(
          (e) => e.kind === 'subagent' && e.sessionId === singleId && e.state?.kind === 'idle',
        ),
      ).toBe(true),
    )
    expect(seen.effects.some((e) => e.kind === 'backgroundRunning' && e.running === false)).toBe(
      false,
    )

    pi.send({ type: 'agent_start' })
    await vi.waitFor(() =>
      expect(seen.effects).toContainEqual({
        kind: 'backgroundRunning',
        running: false,
        listed: false,
      }),
    )

    await connection.closeSession(opened.sessionId)
  })

  it('tails local fresh and fork .jsonl files incrementally and supports offline loadStandaloneSubagent without spawning Pi', async () => {
    const { connection, spawned, cwd, agentDir } = await connect({ version: '1.10.0' })
    const sessionsDir = path.join(agentDir, 'sessions')
    const cwdDir = path.join(sessionsDir, folderName(await realpath(cwd).catch(() => cwd)))
    await mkdir(cwdDir, { recursive: true })

    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const parentFile = path.join(cwdDir, `2026-12-13T09-00-00-000Z_${opened.sessionId}.jsonl`)
    const parentBase = parentFile.slice(0, -'.jsonl'.length)
    pi.state = { ...pi.state, sessionFile: parentFile }

    // Write parent .jsonl with shared prefix + a `display: false` subagent-notify record.
    const forkFile = path.join(
      parentBase,
      'forks',
      'run-fork-live',
      '2026-12-13T09-01-00-000Z_child-fork-live.jsonl',
    )
    await mkdir(path.dirname(forkFile), { recursive: true })
    await writeFile(
      parentFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: opened.sessionId, cwd }),
        JSON.stringify({
          type: 'message',
          id: 'p_u1',
          parentId: null,
          message: { role: 'user', content: 'Parent history message' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p_a1',
          parentId: 'p_u1',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Parent answer' }] },
        }),
        JSON.stringify({
          type: 'custom_message',
          id: 'p_notify',
          parentId: 'p_a1',
          customType: 'subagent-notify',
          content: 'Background task completed: **scout**',
          display: false,
          details: {
            runs: [
              {
                runId: 'run-fork-live',
                agent: 'scout',
                status: 'completed',
                source: 'async',
                sessionValue: forkFile,
              },
            ],
          },
        }),
      ].join('\n') + '\n',
    )

    // Fork child `.jsonl` copies `p_u1` and `p_a1` then appends its own turn.
    await writeFile(
      forkFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'child-fork-live',
          cwd,
          parentSession: parentFile,
        }),
        JSON.stringify({
          type: 'message',
          id: 'p_u1',
          parentId: null,
          message: { role: 'user', content: 'Parent history message' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p_a1',
          parentId: 'p_u1',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Parent answer' }] },
        }),
        JSON.stringify({
          type: 'message',
          id: 'c_u1',
          parentId: 'p_a1',
          message: { role: 'user', content: 'Inspect token refresh flow' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'c_a1',
          parentId: 'c_u1',
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4',
            content: [
              { type: 'thinking', thinking: 'Checking auth module' },
              { type: 'text', text: 'Found 3 refresh handlers.' },
            ],
          },
        }),
      ].join('\n') + '\n',
    )

    // Attach child target and open via `ensureSubagentLoaded`: must skip parent prefix and render own entries.
    const childAcpId = piSubagentSessionId(opened.sessionId, ['run-fork-live'])
    const childWatch = watch()
    childWatch.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    connection.register(childAcpId, childWatch.target)
    await connection.ensureSubagentLoaded(childAcpId, opened.sessionId)

    const texts = childWatch
      .entries()
      .map((e) =>
        e.kind === 'user'
          ? e.content[0]
          : e.kind === 'agent' || e.kind === 'thought'
            ? e.markdown
            : '',
      )
    expect(JSON.stringify(texts)).not.toContain('Parent history message')
    expect(JSON.stringify(texts)).not.toContain('Parent answer')
    expect(JSON.stringify(texts)).toContain('Inspect token refresh flow')
    expect(JSON.stringify(texts)).toContain('Checking auth module')
    expect(JSON.stringify(texts)).toContain('Found 3 refresh handlers.')
    expect(childWatch.thread().session.subagent?.model).toBe('anthropic/claude-sonnet-4')

    // Appending a new line streams incrementally into the child thread.
    await appendFile(
      forkFile,
      `${JSON.stringify({
        type: 'message',
        id: 'c_a2',
        parentId: 'c_a1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'All checks verified.' }] },
      })}\n`,
    )
    await connection.ensureSubagentLoaded(childAcpId, opened.sessionId)
    expect(
      childWatch.entries().some((e) => e.kind === 'agent' && e.markdown === 'All checks verified.'),
    ).toBe(true)

    await connection.closeSession(opened.sessionId)

    // Cold offline `loadStandaloneSubagent` on a fresh connection with ZERO spawned Pi processes.
    const cold = await connect({
      version: '1.10.0',
      env: { PI_CODING_AGENT_DIR: agentDir },
    })
    const offlineWatch = watch()
    offlineWatch.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    cold.connection.register(childAcpId, offlineWatch.target)
    await cold.connection.loadStandaloneSubagent(childAcpId, cwd)
    expect(cold.spawned).toHaveLength(0)
    expect(
      offlineWatch
        .entries()
        .some((e) => e.kind === 'agent' && e.markdown === 'All checks verified.'),
    ).toBe(true)
    expect(
      offlineWatch.entries().some((e) => e.kind === 'agent' && e.markdown === 'Parent answer'),
    ).toBe(false)
  })

  it('reads cumulative usage for unopened terminal Pi subagents without counting forked parent prefix (#6560)', async () => {
    const { connection, spawned, cwd, agentDir } = await connect({ version: '1.10.0' })
    const sessionsDir = path.join(agentDir, 'sessions')
    const cwdDir = path.join(sessionsDir, folderName(await realpath(cwd).catch(() => cwd)))
    await mkdir(cwdDir, { recursive: true })

    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const parentFile = path.join(cwdDir, `2026-12-16T10-00-00-000Z_${opened.sessionId}.jsonl`)
    const parentBase = parentFile.slice(0, -'.jsonl'.length)
    pi.state = { ...pi.state, sessionFile: parentFile }

    const forkFile = path.join(
      parentBase,
      'forks',
      'run-usage-fork',
      '2026-12-16T10-01-00-000Z_child-usage-fork.jsonl',
    )
    const freshFile = path.join(parentBase, 'run-usage-wf', 'scout', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(forkFile), { recursive: true })
    await mkdir(path.dirname(freshFile), { recursive: true })

    await writeFile(
      parentFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: opened.sessionId, cwd }),
        JSON.stringify({
          type: 'message',
          id: 'p_u1',
          parentId: null,
          message: { role: 'user', content: 'Parent prompt' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p_a1',
          parentId: 'p_u1',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'Parent reply' }],
            usage: {
              input: 9_000,
              output: 500,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 9_500,
              cost: { total: 0.99 },
            },
          },
        }),
      ].join('\n') + '\n',
    )

    // Forked subagent inherits p_u1 + p_a1 (must be excluded from subagent totals).
    await writeFile(
      forkFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'child-usage-fork',
          cwd,
          parentSession: parentFile,
        }),
        JSON.stringify({
          type: 'message',
          id: 'p_u1',
          parentId: null,
          message: { role: 'user', content: 'Parent prompt' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'p_a1',
          parentId: 'p_u1',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'Parent reply' }],
            usage: {
              input: 9_000,
              output: 500,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 9_500,
              cost: { total: 0.99 },
            },
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'c_a1',
          parentId: 'p_a1',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'Child step 1' }],
            usage: {
              input: 300,
              output: 100,
              cacheRead: 1_000,
              cacheWrite: 50,
              totalTokens: 1_450,
              cost: { total: 0.002 },
            },
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'c_a2',
          parentId: 'c_a1',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'Child step 2' }],
            usage: {
              input: 200,
              output: 150,
              cacheRead: 1_200,
              cacheWrite: 0,
              totalTokens: 1_550,
              cost: { total: 0.003 },
            },
          },
        }),
      ].join('\n') + '\n',
    )

    // Fresh nested workflow step `.jsonl`.
    await writeFile(
      freshFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'child-usage-scout',
          cwd,
          parentSession: parentFile,
        }),
        JSON.stringify({
          type: 'message',
          id: 's_a1',
          parentId: null,
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'Scout report' }],
            usage: {
              input: 400,
              output: 80,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 480,
              cost: { total: 0.0012 },
            },
          },
        }),
      ].join('\n') + '\n',
    )

    await connection.closeSession(opened.sessionId)

    // Cold connection reads both subagent usages with ZERO spawned Pi processes.
    const cold = await connect({ version: '1.10.0', env: { PI_CODING_AGENT_DIR: agentDir } })
    const forkId = `pi-subagent:${encodeURIComponent(opened.sessionId)}:run-usage-fork`
    const wfId = `pi-subagent:${encodeURIComponent(opened.sessionId)}:run-usage-wf`
    const scoutId = `pi-subagent:${encodeURIComponent(opened.sessionId)}:run-usage-wf:scout`

    const forkUsage = await cold.connection.readSubagentUsage(forkId, cwd)
    expect(forkUsage).toEqual({
      used: 1_550,
      size: 0,
      cost: { amount: 0.005, currency: 'USD' },
      tokens: {
        total: 3_000,
        input: 500,
        output: 250,
        thought: null,
        cacheRead: 2_200,
        cacheWrite: 50,
      },
    })

    const scoutUsage = await cold.connection.readSubagentUsage(scoutId, cwd)
    expect(scoutUsage).toEqual({
      used: 480,
      size: 0,
      cost: { amount: 0.0012, currency: 'USD' },
      tokens: {
        total: 480,
        input: 400,
        output: 80,
        thought: null,
        cacheRead: 0,
        cacheWrite: 0,
      },
    })

    // Workflow container parent has no `.jsonl` of its own and returns null.
    expect(await cold.connection.readSubagentUsage(wfId, cwd)).toBeNull()
    expect(cold.spawned).toHaveLength(0)
  })

  it('falls back to /subagents-inspect-rpc when no local .jsonl exists and swallows emit-then-retract frames', async () => {
    const { connection, spawned, cwd } = await connect({
      version: '1.10.0',
      script: (pi) => {
        pi.handlers.prompt = (command) => {
          const msg = String(command.message ?? '')
          const match = /^\/subagents-inspect-rpc (\S+) (\S+)(?: (\S+))? --lines \d+$/.exec(msg)
          if (match) {
            const [, requestId, asyncId, childId] = match
            const payload =
              asyncId === 'run-expired01'
                ? {
                    kind: 'pi-subagents.inspect-reply',
                    version: 1,
                    requestId,
                    asyncId,
                    error: { code: 'stale', message: 'Artifacts expired.' },
                  }
                : {
                    kind: 'pi-subagents.inspect-reply',
                    version: 1,
                    requestId,
                    asyncId,
                    ...(childId ? { childId } : {}),
                    status: 'running',
                    label: 'Remote reviewer',
                    task: 'Review cache diff',
                    messages: [
                      { role: 'assistant', kind: 'toolCall', name: 'read', text: 'src/cache.ts' },
                      { role: 'toolResult', kind: 'toolResult', name: 'read', text: 'export {}' },
                      { role: 'assistant', kind: 'text', text: 'Looks solid so far.' },
                    ],
                    resolvedModel: { provider: 'anthropic', model: 'claude-opus-4-8' },
                  }
            // Emit-then-retract sequence matching `pi-subagents`.
            setTimeout(() => {
              pi.send({
                type: 'extension_ui_request',
                id: `insp-1-${requestId}`,
                method: 'setWidget',
                widgetKey: SUBAGENT_INSPECT_WIDGET_KEY,
                widgetLines: [`${SUBAGENT_INSPECT_PREFIX}${JSON.stringify(payload)}`],
              })
              pi.send({
                type: 'extension_ui_request',
                id: `insp-2-${requestId}`,
                method: 'setWidget',
                widgetKey: SUBAGENT_INSPECT_WIDGET_KEY,
              })
            }, 5)
            return { disposition: 'handled' }
          }
          return { disposition: 'started' }
        }
      },
    })

    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const parentWatch = watch()
    connection.register(opened.sessionId, parentWatch.target)

    const remoteId = piSubagentSessionId(opened.sessionId, ['wf-09e8d7c6', 'review'])
    const remoteWatch = watch()
    remoteWatch.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    connection.register(remoteId, remoteWatch.target)

    await connection.ensureSubagentLoaded(remoteId, opened.sessionId)

    expect(
      pi
        .sent('prompt')
        .some((cmd) => String(cmd.message).includes('wf-09e8d7c6 review --lines 200')),
    ).toBe(true)
    expect(parentWatch.thread().session.extensionUi ?? null).toBeNull()
    expect(parentWatch.entries()).toEqual([])
    expect(remoteWatch.thread().session.subagent?.model).toBe('anthropic/claude-opus-4-8')
    expect(
      remoteWatch.entries().some((e) => e.kind === 'agent' && e.markdown === 'Looks solid so far.'),
    ).toBe(true)

    // Stale inspect error degrades gracefully to a warning notice without throwing.
    const expiredId = piSubagentSessionId(opened.sessionId, ['run-expired01'])
    const expiredWatch = watch()
    connection.register(expiredId, expiredWatch.target)
    await connection.ensureSubagentLoaded(expiredId, opened.sessionId)
    expect(
      expiredWatch
        .entries()
        .some(
          (e) =>
            e.kind === 'notice' &&
            e.severity === 'warning' &&
            e.description === 'Artifacts expired.',
        ),
    ).toBe(true)

    await connection.closeSession(opened.sessionId)
  })

  it('loads nested child subagent reply instead of outer task reply when outer file also exists (#5742)', async () => {
    const { connection, cwd, agentDir } = await connect({ version: '1.10.0' })
    const sessionsDir = path.join(agentDir, 'sessions')
    const cwdDir = path.join(sessionsDir, folderName(await realpath(cwd).catch(() => cwd)))
    await mkdir(cwdDir, { recursive: true })

    const parentId = 'parent-nested-5742'
    const parentFile = path.join(cwdDir, `2026-12-14T09-00-00-000Z_${parentId}.jsonl`)
    const parentBase = parentFile.slice(0, -'.jsonl'.length)
    await writeFile(
      parentFile,
      `${JSON.stringify({ type: 'session', version: 3, id: parentId, cwd })}\n`,
    )

    const innerFile = path.join(parentBase, 'outer', 'inner', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(innerFile), { recursive: true })
    await writeFile(
      innerFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'child-inner',
          cwd,
          parentSession: parentFile,
        }),
        JSON.stringify({
          type: 'message',
          id: 'i1',
          parentId: null,
          message: { role: 'assistant', content: [{ type: 'text', text: 'INNER' }] },
        }),
      ].join('\n') + '\n',
    )

    const childAcpId = piSubagentSessionId(parentId, ['outer', 'inner'])
    const firstWatch = watch()
    connection.register(childAcpId, firstWatch.target)
    await connection.loadStandaloneSubagent(childAcpId, cwd)
    const onlyChild = firstWatch
      .entries()
      .filter((entry) => entry.kind === 'agent')
      .map((entry) => entry.markdown)
    expect(onlyChild).toEqual(['INNER'])

    // Adding the outer task's own file must not hijack the nested child load.
    const outerFile = path.join(parentBase, 'outer', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(outerFile), { recursive: true })
    await writeFile(
      outerFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'child-outer',
          cwd,
          parentSession: parentFile,
        }),
        JSON.stringify({
          type: 'message',
          id: 'o1',
          parentId: null,
          message: { role: 'assistant', content: [{ type: 'text', text: 'OUTER' }] },
        }),
      ].join('\n') + '\n',
    )

    connection.unregister(childAcpId, firstWatch.target)
    const secondWatch = watch()
    connection.register(childAcpId, secondWatch.target)
    await connection.loadStandaloneSubagent(childAcpId, cwd)
    const both = secondWatch
      .entries()
      .filter((entry) => entry.kind === 'agent')
      .map((entry) => entry.markdown)
    expect(both).toEqual(['INNER'])
  })

  it('preserves clean subagent titles across live sync and offline load despite session_info entries and formats workflow Return JSON (#5856)', async () => {
    const workflowFinalOutput = [
      'Workflow completed with 2 child run(s). Return: {"ok":true,"children":[{"key":"delegate","status":"completed"},{"key":"scout","status":"completed"}]}',
      'Emitted: 2 event(s)',
      'Trace: delegate -> scout',
    ].join('\n')

    const { connection, spawned, cwd, agentDir } = await connect({
      version: '1.10.0',
      script: (pi) => {
        pi.handlers.prompt = (command) => {
          const msg = String(command.message ?? '')
          const match = /^\/subagents-inspect-rpc (\S+) (\S+)(?: (\S+))? --lines \d+$/.exec(msg)
          if (match) {
            const [, requestId, asyncId] = match
            const payload = {
              kind: 'pi-subagents.inspect-reply',
              version: 1,
              requestId,
              asyncId,
              status: 'completed',
              label: 'delegate, scout',
              messages: [],
              finalOutput: workflowFinalOutput,
            }
            setTimeout(() => {
              pi.send({
                type: 'extension_ui_request',
                id: `insp-5856-1-${requestId}`,
                method: 'setWidget',
                widgetKey: SUBAGENT_INSPECT_WIDGET_KEY,
                widgetLines: [`${SUBAGENT_INSPECT_PREFIX}${JSON.stringify(payload)}`],
              })
              pi.send({
                type: 'extension_ui_request',
                id: `insp-5856-2-${requestId}`,
                method: 'setWidget',
                widgetKey: SUBAGENT_INSPECT_WIDGET_KEY,
              })
            }, 5)
            return { disposition: 'handled' }
          }
          return { disposition: 'started' }
        }
      },
    })
    const sessionsDir = path.join(agentDir, 'sessions')
    const cwdDir = path.join(sessionsDir, folderName(await realpath(cwd).catch(() => cwd)))
    await mkdir(cwdDir, { recursive: true })

    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const parentFile = path.join(cwdDir, `2026-12-14T10-00-00-000Z_${opened.sessionId}.jsonl`)
    const parentBase = parentFile.slice(0, -'.jsonl'.length)
    pi.state = { ...pi.state, sessionFile: parentFile }

    const childFile = path.join(parentBase, 'wf-5856', 'delegate', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(childFile), { recursive: true })
    await writeFile(
      parentFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: opened.sessionId, cwd }),
        JSON.stringify({
          type: 'custom_message',
          id: 'p_notify_5856',
          parentId: null,
          customType: 'subagent-notify',
          content: 'Workflow completed',
          display: false,
          details: {
            runs: [
              {
                runId: 'wf-5856',
                workflowRunId: 'wf-5856',
                agent: 'workflow',
                label: 'delegate, scout',
                status: 'completed',
                source: 'async',
                childRuns: [
                  {
                    runId: 'child-del-1',
                    workflowKey: 'delegate',
                    agent: 'delegate',
                    status: 'completed',
                    sessionValue: childFile,
                  },
                ],
              },
            ],
          },
        }),
      ].join('\n') + '\n',
    )

    // Subagent .jsonl writes pi-subagents internal `subagent-delegate-<uuid>` into session_info.
    await writeFile(
      childFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'child-del-1',
          cwd,
          parentSession: parentFile,
        }),
        JSON.stringify({
          type: 'session_info',
          id: 'si-init',
          parentId: null,
          name: 'subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001',
        }),
        JSON.stringify({
          type: 'message',
          id: 'c_u1',
          parentId: 'si-init',
          message: { role: 'user', content: 'Check auth flow' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'c_a1',
          parentId: 'c_u1',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Auth looks clean.' }] },
        }),
      ].join('\n') + '\n',
    )

    // 1. Live sync (initial + subsequent appended session_info after forkResolved) must keep 'delegate'.
    const childAcpId = piSubagentSessionId(opened.sessionId, ['wf-5856', 'delegate'])
    const childWatch = watch()
    childWatch.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            title: 'delegate',
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    connection.register(childAcpId, childWatch.target)
    await connection.ensureSubagentLoaded(childAcpId, opened.sessionId)
    expect(childWatch.thread().session.title).toBe('delegate')
    expect(childWatch.effects.some((e) => e.kind === 'title')).toBe(false)
    expect(
      childWatch.entries().some((e) => e.kind === 'agent' && e.markdown === 'Auth looks clean.'),
    ).toBe(true)

    // Append another session_info + reply after initial sync (exercises the post-forkResolved path).
    await appendFile(
      childFile,
      [
        JSON.stringify({
          type: 'session_info',
          id: 'si-late',
          parentId: 'c_a1',
          name: 'subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001',
        }),
        JSON.stringify({
          type: 'message',
          id: 'c_a2',
          parentId: 'si-late',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Follow-up complete.' }] },
        }),
      ].join('\n') + '\n',
    )
    await connection.ensureSubagentLoaded(childAcpId, opened.sessionId)
    expect(childWatch.thread().session.title).toBe('delegate')
    expect(childWatch.effects.some((e) => e.kind === 'title')).toBe(false)
    expect(
      childWatch.entries().some((e) => e.kind === 'agent' && e.markdown === 'Follow-up complete.'),
    ).toBe(true)

    // 2. Workflow parent node falls back to /subagents-inspect-rpc and formats Return JSON cleanly.
    const wfAcpId = piSubagentSessionId(opened.sessionId, ['wf-5856'])
    const wfWatch = watch()
    wfWatch.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            title: 'delegate, scout',
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    connection.register(wfAcpId, wfWatch.target)
    await connection.ensureSubagentLoaded(wfAcpId, opened.sessionId)
    expect(wfWatch.thread().session.title).toBe('delegate, scout')
    const wfAgentEntry = wfWatch.entries().find((e) => e.kind === 'agent')
    expect(wfAgentEntry).toBeDefined()
    expect(wfAgentEntry?.kind === 'agent' ? wfAgentEntry.markdown : '').toBe(
      [
        'Workflow completed with 2 child run(s).',
        '',
        'Return:',
        '',
        '```json',
        '{',
        '  "ok": true,',
        '  "children": [',
        '    {',
        '      "key": "delegate",',
        '      "status": "completed"',
        '    },',
        '    {',
        '      "key": "scout",',
        '      "status": "completed"',
        '    }',
        '  ]',
        '}',
        '```',
        '',
        'Emitted: 2 event(s)',
        'Trace: delegate -> scout',
      ].join('\n'),
    )

    await connection.closeSession(opened.sessionId)

    // 3. Offline loadStandaloneSubagent keeps clean title AND repairs previously leaked machine titles.
    const cold = await connect({
      version: '1.10.0',
      env: { PI_CODING_AGENT_DIR: agentDir },
    })
    const cleanOffline = watch()
    cleanOffline.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            title: 'delegate',
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    cold.connection.register(childAcpId, cleanOffline.target)
    await cold.connection.loadStandaloneSubagent(childAcpId, cwd)
    expect(cleanOffline.thread().session.title).toBe('delegate')
    expect(cleanOffline.effects.some((e) => e.kind === 'title')).toBe(false)
    expect(
      cleanOffline
        .entries()
        .some((e) => e.kind === 'agent' && e.markdown === 'Follow-up complete.'),
    ).toBe(true)

    cold.connection.unregister(childAcpId, cleanOffline.target)
    const pollutedOffline = watch()
    pollutedOffline.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            title: 'subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001',
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    cold.connection.register(childAcpId, pollutedOffline.target)
    await cold.connection.loadStandaloneSubagent(childAcpId, cwd)
    expect(pollutedOffline.thread().session.title).toBe('delegate')
    expect(pollutedOffline.effects.some((e) => e.kind === 'title')).toBe(false)
  })

  it('keeps async subagents and FS watchers alive across compaction empty widgets, preserves foreground runs, and avoids end_turn race before failed notify (#6248)', async () => {
    const { connection, spawned, cwd, agentDir } = await connect({ version: '1.10.0' })
    const sessionsDir = path.join(agentDir, 'sessions')
    const cwdDir = path.join(sessionsDir, folderName(await realpath(cwd).catch(() => cwd)))
    await mkdir(cwdDir, { recursive: true })

    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const parentFile = path.join(cwdDir, `2026-12-16T02-00-00-000Z_${opened.sessionId}.jsonl`)
    const parentBase = parentFile.slice(0, -'.jsonl'.length)
    pi.state = { ...pi.state, sessionFile: parentFile }
    await writeFile(
      parentFile,
      `${JSON.stringify({ type: 'session', version: 3, id: opened.sessionId, cwd })}\n`,
    )

    const asyncFile = path.join(parentBase, 'run-compact-1', 'run-0', 'session.jsonl')
    await mkdir(path.dirname(asyncFile), { recursive: true })
    await writeFile(
      asyncFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'child-compact-1',
          cwd,
          parentSession: parentFile,
        }),
        JSON.stringify({
          type: 'message',
          id: 'c1',
          parentId: null,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Before compaction' }] },
        }),
      ].join('\n') + '\n',
    )

    const parentWatch = watch()
    connection.register(opened.sessionId, parentWatch.target)

    const asyncAcpId = piSubagentSessionId(opened.sessionId, ['run-compact-1'])
    const fgAcpId = piSubagentSessionId(opened.sessionId, ['fg-concurrent-1'])
    const asyncWatch = watch()
    asyncWatch.target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            subagent: { description: null, canCancel: false, stateKnown: true, stopReason: null },
          },
        },
      ],
      effects: [],
    })
    connection.register(asyncAcpId, asyncWatch.target)

    const sendSnapshot = (id: string) =>
      pi.send({
        type: 'extension_ui_request',
        id,
        method: 'setWidget',
        widgetKey: SUBAGENT_ASYNC_WIDGET_KEY,
        widgetLines: [
          `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
            kind: 'pi-subagents.async-status-snapshot',
            version: 1,
            omitted: { runs: 0, children: 0, byteLimitExceeded: false },
            runs: [
              {
                id: 'run-compact-1',
                kind: 'subagent',
                label: 'Background worker',
                state: 'running',
                children: [],
              },
            ],
          })}`,
        ],
      })

    // 1. Start running async subagent + attach live `.jsonl` tail watcher.
    sendSnapshot('w-compact-1')
    await vi.waitFor(() =>
      expect(
        parentWatch.effects.some(
          (e) => e.kind === 'subagent' && e.sessionId === asyncAcpId && e.state?.kind === 'running',
        ),
      ).toBe(true),
    )
    await connection.ensureSubagentLoaded(asyncAcpId, opened.sessionId)
    expect(
      asyncWatch.entries().some((e) => e.kind === 'agent' && e.markdown === 'Before compaction'),
    ).toBe(true)

    // 2. Parent compaction hides `subagent-async` widget temporarily -> must NOT settle or drop backgroundRunning.
    pi.send({ type: 'compaction_start', reason: 'manual' })
    pi.send({
      type: 'extension_ui_request',
      id: 'w-compact-hide',
      method: 'setWidget',
      widgetKey: SUBAGENT_ASYNC_WIDGET_KEY,
    })
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(
      parentWatch.effects.some(
        (e) => e.kind === 'subagent' && e.sessionId === asyncAcpId && e.state?.kind === 'idle',
      ),
    ).toBe(false)
    expect(
      parentWatch.effects.some((e) => e.kind === 'backgroundRunning' && e.running === false),
    ).toBe(false)

    // 3. Compaction ends and snapshot resumes; live `.jsonl` append still streams into watched child.
    pi.send({ type: 'compaction_end', result: { summary: 'Compacted' } })
    sendSnapshot('w-compact-resume')
    await appendFile(
      asyncFile,
      `${JSON.stringify({
        type: 'message',
        id: 'c2',
        parentId: 'c1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'After compaction' }] },
      })}\n`,
    )
    await vi.waitFor(() =>
      expect(
        asyncWatch.entries().some((e) => e.kind === 'agent' && e.markdown === 'After compaction'),
      ).toBe(true),
    )

    // 3b. If the subagent briefly settles (closing its FS watcher) and later resumes running in a
    //     fresh snapshot, `handleSubagentWidget` must re-attach the FS watcher automatically.
    pi.send({
      type: 'extension_ui_request',
      id: 'w-compact-paused',
      method: 'setWidget',
      widgetKey: SUBAGENT_ASYNC_WIDGET_KEY,
      widgetLines: [
        `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
          kind: 'pi-subagents.async-status-snapshot',
          version: 1,
          omitted: { runs: 0, children: 0, byteLimitExceeded: false },
          runs: [
            {
              id: 'run-compact-1',
              kind: 'subagent',
              label: 'Background worker',
              state: 'paused',
              children: [],
            },
          ],
        })}`,
      ],
    })
    await vi.waitFor(() =>
      expect(
        parentWatch.effects.some(
          (e) =>
            e.kind === 'subagent' &&
            e.sessionId === asyncAcpId &&
            e.state?.kind === 'idle' &&
            e.state.stopReason === 'paused',
        ),
      ).toBe(true),
    )
    sendSnapshot('w-compact-reattach')
    await vi.waitFor(() =>
      expect(
        parentWatch.effects.filter(
          (e) => e.kind === 'subagent' && e.sessionId === asyncAcpId && e.state?.kind === 'running',
        ).length,
      ).toBeGreaterThanOrEqual(2),
    )
    await appendFile(
      asyncFile,
      `${JSON.stringify({
        type: 'message',
        id: 'c3',
        parentId: 'c2',
        message: { role: 'assistant', content: [{ type: 'text', text: 'After watcher reattach' }] },
      })}\n`,
    )
    await vi.waitFor(() =>
      expect(
        asyncWatch
          .entries()
          .some((e) => e.kind === 'agent' && e.markdown === 'After watcher reattach'),
      ).toBe(true),
    )

    // 4. Start a concurrent foreground subagent (`isAsync: false`), then clear the async widget
    //    followed immediately by a failing `subagent-notify`: foreground stays running, async settles
    //    as `error` (not prematurely overwritten with `end_turn`).
    pi.send({
      type: 'tool_execution_start',
      toolCallId: 'tc-fg-sync',
      toolName: 'subagent',
      args: { agent: 'delegate', task: 'Foreground check', async: false },
    })
    pi.send({
      type: 'tool_execution_update',
      toolCallId: 'tc-fg-sync',
      toolName: 'subagent',
      args: { agent: 'delegate', task: 'Foreground check', async: false },
      partialResult: { details: { mode: 'single', runId: 'fg-concurrent-1', results: [] } },
    })
    await vi.waitFor(() =>
      expect(
        parentWatch.effects.some(
          (e) => e.kind === 'subagent' && e.sessionId === fgAcpId && e.state?.kind === 'running',
        ),
      ).toBe(true),
    )

    pi.send({
      type: 'extension_ui_request',
      id: 'w-async-empty-fail',
      method: 'setWidget',
      widgetKey: SUBAGENT_ASYNC_WIDGET_KEY,
    })
    pi.send({
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'subagent-notify',
        display: false,
        content: 'Background task failed',
        details: {
          runs: [
            {
              runId: 'run-compact-1',
              agent: 'worker',
              status: 'failed',
              source: 'async',
              error: 'Command exited with status 1',
            },
          ],
        },
      },
    })

    await vi.waitFor(() =>
      expect(
        parentWatch.effects.some(
          (e) =>
            e.kind === 'subagent' &&
            e.sessionId === asyncAcpId &&
            e.state?.kind === 'idle' &&
            e.state.stopReason === 'error',
        ),
      ).toBe(true),
    )
    // Wait past the empty-widget settle window to confirm neither `end_turn` nor foreground settle fired.
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(
      parentWatch.effects.some(
        (e) =>
          e.kind === 'subagent' &&
          e.sessionId === asyncAcpId &&
          e.state?.kind === 'idle' &&
          e.state.stopReason === 'end_turn',
      ),
    ).toBe(false)
    expect(
      parentWatch.effects.some(
        (e) => e.kind === 'subagent' && e.sessionId === fgAcpId && e.state?.kind === 'idle',
      ),
    ).toBe(false)

    await connection.closeSession(opened.sessionId)
  })
})

describe('Pi resume startup exit diagnostics and cleanup (#5827)', () => {
  it('tags resume PiClosed exits with piResumeExited, clears stale file/pending cache, and surfaces fallback error context', async () => {
    let resumeAttempt = 0
    const { connection, cwd, agentDir } = await connect({
      script: (pi) => {
        const isResume =
          pi.options.args.includes('--session') || pi.options.args.includes('--session-id')
        if (!isResume) return
        resumeAttempt++
        pi.handlers.get_state = () => {
          if (resumeAttempt === 1) {
            // Simulate extension/session-restore exiting with empty stderr after emitting a notify error.
            pi.send({
              type: 'extension_ui_request',
              id: 'n-err-1',
              method: 'notify',
              notifyType: 'error',
              message: 'SSH remote unavailable during restore',
            })
            setImmediate(() => pi.exit(1))
            throw new Error('never sent')
          }
          if (resumeAttempt === 2) {
            pi.stderr.write(
              "Warning: No project session found with id 'pi-session-1'; creating a new session with that id.\n",
            )
            setImmediate(() => pi.exit(1))
            throw new Error('never sent')
          }
          // Third attempt: silent exit with no stderr/notify.
          setImmediate(() => pi.exit(1))
          throw new Error('never sent')
        }
        const rawSend = pi.send.bind(pi)
        pi.send = (record) => {
          if (
            typeof record === 'object' &&
            record !== null &&
            'type' in record &&
            record.type === 'extension_ui_request'
          ) {
            rawSend(record)
          }
        }
      },
    })

    const opened = await connection.newSession(cwd)
    const sessionsDir = path.join(agentDir, 'sessions')
    const cwdDir = path.join(sessionsDir, folderName(await realpath(cwd).catch(() => cwd)))
    await mkdir(cwdDir, { recursive: true })
    const file = path.join(cwdDir, `2026-12-14T10-00-00-000Z_${opened.sessionId}.jsonl`)
    await writeFile(
      file,
      `${JSON.stringify({ type: 'session', version: 3, id: opened.sessionId, cwd })}\n`,
    )
    await connection.closeSession(opened.sessionId)

    // Attempt 1: exits after notify error -> surfaces notify error and tags piResumeExited.
    const err1 = await connection
      .resumeSession(opened.sessionId, cwd)
      .catch((error: unknown) => error)
    expect(err1).toMatchObject({
      kind: 'agent_error',
      code: null,
      data: { piResumeExited: true },
    })
    expect((err1 as Error).message).toContain('SSH remote unavailable during restore')

    // Attempt 2: stderr with "No project session found" -> maps to RESOURCE_NOT_FOUND (-32002) too.
    const err2 = await connection
      .resumeSession(opened.sessionId, cwd)
      .catch((error: unknown) => error)
    expect(err2).toMatchObject({
      kind: 'agent_error',
      code: -32002,
      data: { piResumeExited: true },
    })

    // Attempt 3: silent exit with empty stderr -> still tagged piResumeExited, and fresh newSession succeeds.
    const err3 = await connection
      .resumeSession(opened.sessionId, cwd)
      .catch((error: unknown) => error)
    expect(err3).toMatchObject({
      kind: 'agent_error',
      code: null,
      data: { piResumeExited: true },
    })

    const renewed = await connection.newSession(cwd)
    expect(renewed.sessionId).not.toBe(opened.sessionId)
    await connection.closeSession(renewed.sessionId)
  })

  it('tags PiClosed with piResumeExited when prompt() restarts a dead session process via ready()', async () => {
    const { connection, spawned, cwd } = await connect({
      script: (pi, index) => {
        if (index === 1) {
          pi.handlers.get_state = () => {
            setImmediate(() => pi.exit(1))
            throw new Error('never sent')
          }
          pi.send = () => {}
        }
      },
    })

    const opened = await connection.newSession(cwd)
    // Kill the underlying child process while keeping the session registered on the connection.
    spawned[0]!.exit(1)
    await tick()

    const err = await connection
      .prompt(opened.sessionId, [{ type: 'text', text: 'Continue after idle' }])
      .catch((error: unknown) => error)
    expect(err).toMatchObject({
      kind: 'agent_error',
      data: { piResumeExited: true },
    })
  })
})

describe('Pi PLUG-7 permission plugin enforcement on auto-allow paths (#6227)', () => {
  it('invokes checkPermissionPlugin before full-access, auto, session_grant, and recheckPendingGates auto-allow, avoids duplicate interactive checks, and stays cancel-safe', async () => {
    const { connection, spawned, cwd } = await connect({
      version: '1.8.0',
      piPermissionModes: true,
    })
    await writeFile(path.join(cwd, 'app.ts'), 'export const x = 1\n')
    const opened = await connection.newSession(cwd)
    const pi = spawned[0]!
    const nonce = pi.options.env[PERMISSION_NONCE_VARIABLE]!

    let pluginsActive = true
    let pluginHandler: (
      request: PermissionRequest,
      signal: AbortSignal,
    ) => Promise<PermissionAnswer | null> = async () => null
    let pluginCalls = 0
    const pending: { request: PermissionRequest; resolve: (a: PermissionAnswer) => void }[] = []

    const seen = watch((request, signal) => {
      // Simulate SessionsManager.pluginCheck: skip plugin check when already preflighted.
      if (pluginsActive && !request.pluginChecked) {
        pluginCalls++
      }
      return new Promise<PermissionAnswer>((resolve, reject) => {
        pending.push({ request, resolve })
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const targetWithPlugins: SessionTarget = {
      ...seen.target,
      hasPermissionPlugins: () => pluginsActive,
      checkPermissionPlugin: async (request, signal) => {
        pluginCalls++
        return pluginHandler(request, signal)
      },
    }
    connection.register(opened.sessionId, targetWithPlugins)

    const sendGate = (id: string, toolCallId: string, toolName: string, input: unknown) =>
      pi.send({
        type: 'extension_ui_request',
        id,
        method: 'confirm',
        title: PERMISSION_TITLE,
        message: JSON.stringify({
          nonce,
          toolCallId,
          toolName,
          input,
          parentToolCallId: null,
        }),
      })

    // 1. Auto mode: denying plugin blocks safe bash command; non-denying plugin allows it.
    pluginHandler = async () => ({ optionId: 'reject' })
    sendGate('req-auto-deny', 'c-auto-deny', 'bash', { command: 'git status' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-auto-deny',
        confirmed: false,
      }),
    )
    expect(pluginCalls).toBe(1)
    expect(pending).toHaveLength(0)

    pluginHandler = async () => null
    sendGate('req-auto-allow', 'c-auto-allow', 'bash', { command: 'git status' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-auto-allow',
        confirmed: true,
      }),
    )
    expect(pluginCalls).toBe(2)

    // 2. Interactive approval invokes permission plugin at most once and records session grant;
    //    subsequent session_grant auto-allow is still blocked when a plugin denies.
    sendGate('req-grant-1', 'c-grant-1', 'mcp__github__create_issue', { title: 'one' })
    await vi.waitFor(() => expect(pending).toHaveLength(1))
    expect(pluginCalls).toBe(3)
    expect(pending[0]!.request.pluginChecked).toBe(true)
    pending[0]!.resolve({ optionId: PI_SESSION_ALLOW_OPTION_ID })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-grant-1',
        confirmed: true,
      }),
    )

    pluginHandler = async () => ({ optionId: 'reject' })
    sendGate('req-grant-2', 'c-grant-2', 'mcp__github__create_issue', { title: 'two' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-grant-2',
        confirmed: false,
      }),
    )
    expect(pluginCalls).toBe(4)

    // 3. Full-access mode: denying plugin still blocks destructive bash; non-denying allows.
    await connection.setConfigOption(opened.sessionId, 'mode', 'full-access')
    sendGate('req-full-deny', 'c-full-deny', 'bash', { command: 'rm -rf dist' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-full-deny',
        confirmed: false,
      }),
    )
    expect(pluginCalls).toBe(5)

    pluginHandler = async () => null
    sendGate('req-full-allow', 'c-full-allow', 'bash', { command: 'rm -rf dist' })
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-full-allow',
        confirmed: true,
      }),
    )
    expect(pluginCalls).toBe(6)

    // 4. recheckPendingGates: a gate queued while plugins were inactive cannot auto-approve on
    //    mode switch if a denying plugin is now active.
    await connection.setConfigOption(opened.sessionId, 'mode', 'default')
    pluginsActive = false
    sendGate('req-recheck-deny', 'c-recheck-deny', 'write', {
      path: 'app.ts',
      content: 'export const x = 2\n',
    })
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[1]!.request.pluginChecked).toBeUndefined()

    pluginsActive = true
    pluginHandler = async () => ({ optionId: 'reject' })
    await connection.setConfigOption(opened.sessionId, 'mode', 'accept-edits')
    await vi.waitFor(() =>
      expect(pi.sent('extension_ui_response')).toContainEqual({
        type: 'extension_ui_response',
        id: 'req-recheck-deny',
        confirmed: false,
      }),
    )
    expect(pluginCalls).toBe(7)

    // 5. Cancellation during async plugin preflight never produces a stale confirmed: true.
    let resolveDeferred!: (value: PermissionAnswer | null) => void
    let preflightAborted = false
    pluginHandler = (_request, signal) =>
      new Promise<PermissionAnswer | null>((resolve) => {
        resolveDeferred = resolve
        signal.addEventListener('abort', () => {
          preflightAborted = true
        })
      })
    await connection.setConfigOption(opened.sessionId, 'mode', 'full-access')
    sendGate('req-cancel-preflight', 'c-cancel-preflight', 'bash', { command: 'echo hi' })
    await vi.waitFor(() => expect(pluginCalls).toBe(8))
    await connection.closeSession(opened.sessionId)
    expect(preflightAborted).toBe(true)
    resolveDeferred(null)
    await tick()
    expect(
      pi
        .sent('extension_ui_response')
        .filter((msg) => msg.id === 'req-cancel-preflight' && msg.confirmed === true),
    ).toHaveLength(0)
  })
})

describe('Pi native modelLevels and thinking-level fallback (#6306)', () => {
  it('pre-reports per-model modelLevels on newSession, resumeSession, and loadSession', async () => {
    const catalog = [
      {
        provider: 'relay',
        id: 'plain-chat',
        name: 'Plain Chat',
        reasoning: false,
      },
      {
        provider: 'relay',
        id: 'default-reasoner',
        name: 'Default Reasoner',
        reasoning: true,
      },
      {
        provider: 'relay',
        id: 'mapped-reasoner',
        name: 'Mapped Reasoner',
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          medium: null,
          xhigh: 'xhigh',
          max: 'max',
        },
      },
      {
        provider: 'relay',
        id: 'unknown-flag',
        name: 'Unknown Flag',
      },
      {
        provider: 'kettu_managed',
        id: 'managed-model',
        name: 'Managed Model',
        reasoning: true,
      },
    ]

    const { connection, cwd } = await connect({
      script: (pi) => {
        pi.models = catalog
        pi.state = {
          ...pi.state,
          model: catalog[0],
          thinkingLevel: 'off',
        }
        pi.handlers.get_available_thinking_levels = () => ({ levels: ['off'] })
      },
    })

    const assertModelLevels = (levels: Record<string, unknown> | undefined) => {
      expect(levels).toBeDefined()
      expect(levels?.['relay/plain-chat']).toBeNull()
      expect(levels?.['relay/default-reasoner']).toMatchObject({
        id: 'thought_level',
        category: 'thought_level',
        type: 'select',
        value: 'medium',
        choices: [
          { value: 'off', name: 'Off' },
          { value: 'minimal', name: 'Minimal' },
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      })
      expect(levels?.['relay/mapped-reasoner']).toMatchObject({
        id: 'thought_level',
        category: 'thought_level',
        type: 'select',
        value: 'low',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Xhigh' },
          { value: 'max', name: 'Max' },
        ],
      })
      expect('relay/unknown-flag' in (levels ?? {})).toBe(false)
      expect('kettu_managed/managed-model' in (levels ?? {})).toBe(false)
    }

    const opened = await connection.newSession(cwd)
    assertModelLevels(opened.modelLevels)
    await connection.closeSession(opened.sessionId)

    const resumed = await connection.resumeSession(opened.sessionId, cwd)
    assertModelLevels(resumed.modelLevels)
    await connection.closeSession(opened.sessionId)

    const loaded = await connection.loadSession(opened.sessionId, cwd)
    assertModelLevels(loaded.modelLevels)
    await connection.closeSession(opened.sessionId)
  })

  it('falls back to model-derived thinking levels when get_available_thinking_levels fails on a reasoning model', async () => {
    const plain = {
      provider: 'relay',
      id: 'plain-chat',
      name: 'Plain Chat',
      reasoning: false,
    }
    const reasoner = {
      provider: 'relay',
      id: 'default-reasoner',
      name: 'Default Reasoner',
      reasoning: true,
    }
    const mapped = {
      provider: 'relay',
      id: 'mapped-reasoner',
      name: 'Mapped Reasoner',
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        medium: null,
        max: 'max',
      },
    }
    const catalog = [reasoner, plain, mapped]

    const { connection, cwd } = await connect({
      script: (pi) => {
        pi.models = catalog
        pi.state = {
          ...pi.state,
          model: reasoner,
          thinkingLevel: 'medium',
        }
        pi.handlers.get_available_thinking_levels = () => {
          throw new Error('get_available_thinking_levels timed out')
        }
        pi.handlers.set_model = (command) => {
          const found = catalog.find(
            (m) => m.provider === command.provider && m.id === command.modelId,
          )
          if (!found) throw new Error(`Model not found: ${String(command.modelId)}`)
          pi.state = {
            ...pi.state,
            model: found,
            thinkingLevel: found.reasoning ? 'high' : 'off',
          }
          return found
        }
      },
    })

    // Initial open on a reasoning: true model with failed RPC still exposes off..high.
    const opened = await connection.newSession(cwd)
    const initialLevel = opened.config.find((o) => o.id === 'thought_level')
    expect(initialLevel?.value).toBe('medium')
    expect(initialLevel?.choices?.map((c) => c.value)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ])

    // Switching to a mapped reasoning model with failed RPC falls back to its thinkingLevelMap levels.
    const switched = await connection.setConfigOption(
      opened.sessionId,
      'model',
      'relay/mapped-reasoner',
    )
    const switchedLevel = switched.find((o) => o.id === 'thought_level')
    expect(switchedLevel?.value).toBe('high')
    expect(switchedLevel?.choices?.map((c) => c.value)).toEqual(['low', 'high', 'max'])

    await connection.closeSession(opened.sessionId)

    // Switching away from a non-reasoning model (whose previous RPC returned ['off']) to a
    // reasoning model when the follow-up get_available_thinking_levels fails must clear stale ['off'].
    let failLevels = false
    const second = await connect({
      script: (pi) => {
        pi.models = catalog
        pi.state = {
          ...pi.state,
          model: plain,
          thinkingLevel: 'off',
        }
        pi.handlers.get_available_thinking_levels = () => {
          if (failLevels) throw new Error('get_available_thinking_levels timed out')
          return { levels: ['off'] }
        }
        pi.handlers.set_model = (command) => {
          const found = catalog.find(
            (m) => m.provider === command.provider && m.id === command.modelId,
          )
          if (!found) throw new Error(`Model not found: ${String(command.modelId)}`)
          pi.state = {
            ...pi.state,
            model: found,
            thinkingLevel: found.reasoning ? 'high' : 'off',
          }
          return found
        }
      },
    })
    const openedPlain = await second.connection.newSession(second.cwd)
    expect(
      openedPlain.config.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value),
    ).toEqual(['off'])
    failLevels = true
    const afterSwitch = await second.connection.setConfigOption(
      openedPlain.sessionId,
      'model',
      'relay/mapped-reasoner',
    )
    expect(afterSwitch.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value)).toEqual(
      ['low', 'high', 'max'],
    )
    await second.connection.closeSession(openedPlain.sessionId)
  })
})

describe('Pi process lifecycle races (#6336)', () => {
  it('keeps replacement turn, dialogs, treeNavReady, and subagent watchers intact when a stale process exits', async () => {
    let releaseStaleExit!: () => void
    const staleExitGate = new Promise<void>((resolve) => {
      releaseStaleExit = resolve
    })

    const { connection, spawned, cwd } = await connect({
      script: (pi, index) => {
        if (index === 1) {
          // P1 fails post-spawn handshake so ready() calls unawaited stop(session, P1)
          // while delaying P1's actual RPC close until P2 is live.
          const realExit = pi.exit.bind(pi)
          pi.exit = (code) => {
            void staleExitGate.then(() => realExit(code))
          }
          pi.handlers.get_available_models = () => {
            throw new Error('models boom')
          }
        }
      },
    })

    const opened = await connection.newSession(cwd)
    let resolveDialog!: (answer: PermissionAnswer) => void
    let dialogAborted = false
    const seen = watch(
      (_req, signal) =>
        new Promise<PermissionAnswer>((resolve, reject) => {
          signal.addEventListener('abort', () => {
            dialogAborted = true
            reject(signal.reason)
          })
          resolveDialog = resolve
        }),
    )
    connection.register(opened.sessionId, seen.target)

    // Drop P0 cleanly so session is cold.
    spawned[0]!.exit(0)
    await tick()

    // P1 fails post-spawn initialization, leaving P1 shutting down slowly in the background.
    await expect(
      connection.setConfigOption(opened.sessionId, 'thought_level', 'low'),
    ).rejects.toThrow(/models boom/)
    expect(spawned).toHaveLength(2)

    // P2 starts cleanly and opens an active turn, dialog, treeNavReady, and running async subagent.
    const p2Turn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'live on P2' }])
    await vi.waitFor(() => expect(spawned).toHaveLength(3))
    const p2 = spawned[2]!
    await vi.waitFor(() => expect(p2.sent('prompt')).toHaveLength(1))

    p2.send({
      type: 'extension_ui_request',
      id: 'nav-ready-p2',
      method: 'setStatus',
      statusKey: NAVIGATE_READY_STATUS,
      statusText: '1',
    })
    p2.send({
      type: 'extension_ui_request',
      id: 'dlg-p2',
      method: 'confirm',
      title: 'Confirm action',
      message: 'Keep running?',
    })
    p2.send({
      type: 'extension_ui_request',
      id: 'w-async-p2',
      method: 'setWidget',
      widgetKey: SUBAGENT_ASYNC_WIDGET_KEY,
      widgetLines: [
        `${SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
          kind: 'pi-subagents.async-status-snapshot',
          version: 1,
          omitted: { runs: 0, children: 0, byteLimitExceeded: false },
          runs: [
            {
              id: 'run-p2-1',
              kind: 'subagent',
              label: 'P2 worker',
              state: 'running',
              children: [],
            },
          ],
        })}`,
      ],
    })

    const subAcpId = piSubagentSessionId(opened.sessionId, ['run-p2-1'])
    await vi.waitFor(() => expect(seen.asked).toHaveLength(1))
    await vi.waitFor(() =>
      expect(
        seen.effects.some(
          (e) => e.kind === 'subagent' && e.sessionId === subAcpId && e.state?.kind === 'running',
        ),
      ).toBe(true),
    )

    type InternalPi = {
      sessions: Map<string, { proc: { treeNavReady: boolean } | null; turn: unknown }>
      subagentWatchers: Map<string, unknown>
    }
    const internal = connection as unknown as InternalPi
    expect(internal.sessions.get(opened.sessionId)?.proc?.treeNavReady).toBe(true)

    // Deliver stale P1 exit while P2 is active.
    releaseStaleExit()
    await tick()
    await new Promise((resolve) => setTimeout(resolve, 25))

    // P2's turn, dialog, treeNavReady, and async subagent must all remain intact.
    expect(dialogAborted).toBe(false)
    expect(internal.sessions.get(opened.sessionId)?.proc?.treeNavReady).toBe(true)
    expect(internal.sessions.get(opened.sessionId)?.turn).not.toBeNull()
    expect(
      seen.effects.some(
        (e) =>
          e.kind === 'subagent' &&
          e.sessionId === subAcpId &&
          e.state?.kind === 'idle' &&
          e.state.stopReason === 'cancelled',
      ),
    ).toBe(false)

    // Complete P2's dialog and turn normally.
    resolveDialog({ optionId: 'confirm' })
    await tick()
    p2.send({ type: 'agent_settled', aborted: false })
    expect((await p2Turn).stopReason).toBe('end_turn')

    await connection.closeSession(opened.sessionId)
  })

  it('rejects active turn on unexpected exit and resolves detached turn once when cancel falls back to stop()', async () => {
    const { connection, spawned, cwd } = await connect({
      script: (pi, index) => {
        if (index === 1) {
          pi.handlers.abort = () => {
            throw new Error('abort unsupported')
          }
        }
      },
    })

    const opened = await connection.newSession(cwd)

    // 1. Unexpected crash of active process rejects the active turn.
    const crashTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'crash' }])
    await vi.waitFor(() => expect(spawned[0]!.sent('prompt')).toHaveLength(1))
    spawned[0]!.exit(1)
    await expect(crashTurn).rejects.toThrow(/Pi exited mid-turn/)

    // 2. Cancel fallback calls stop(session, proc) which detaches session.proc before exit,
    //    yet exited() still resolves that proc's turn once as cancelled.
    const cancelTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'cancel' }])
    await vi.waitFor(() => expect(spawned).toHaveLength(2))
    await vi.waitFor(() => expect(spawned[1]!.sent('prompt')).toHaveLength(1))
    await connection.cancel(opened.sessionId)
    expect((await cancelTurn).stopReason).toBe('cancelled')

    await connection.closeSession(opened.sessionId)
  })

  it('deduplicates concurrent cold ready() calls, clears failed startups for retry, and never publishes after close', async () => {
    let failSecond = false
    const { connection, spawned, cwd } = await connect({
      script: (pi, index) => {
        if (index === 2 && failSecond) {
          pi.handlers.get_available_models = () => {
            throw new Error('transient startup failure')
          }
        }
      },
    })

    const opened = await connection.newSession(cwd)
    spawned[0]!.exit(0)
    await tick()

    type InternalPi = {
      sessions: Map<string, { proc: unknown; starting: unknown }>
      fileOf: (id: string, cwd: string | null) => Promise<string | null>
      launch: (session: unknown, start: unknown) => Promise<unknown>
    }
    const internal = connection as unknown as InternalPi
    const session = internal.sessions.get(opened.sessionId)!

    // 1. Concurrent prompt() + setConfigOption() on a cold session spawn only one process.
    const origFileOf = internal.fileOf.bind(connection)
    let releaseFileOf!: () => void
    const fileOfGate = new Promise<void>((resolve) => {
      releaseFileOf = resolve
    })
    let fileOfCalls = 0
    const fileOfSpy = vi.spyOn(internal, 'fileOf').mockImplementation(async (id, dir) => {
      fileOfCalls++
      await fileOfGate
      return await origFileOf(id, dir)
    })

    const promptPromise = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hi' }])
    const configPromise = connection.setConfigOption(opened.sessionId, 'thought_level', 'max')
    await Promise.resolve()
    expect(fileOfCalls).toBe(1)
    releaseFileOf()

    await vi.waitFor(() => expect(spawned).toHaveLength(2))
    await vi.waitFor(() => expect(spawned[1]!.sent('prompt')).toHaveLength(1))
    spawned[1]!.send({ type: 'agent_settled', aborted: false })

    const [promptResult, configResult] = await Promise.all([promptPromise, configPromise])
    expect(promptResult.stopReason).toBe('end_turn')
    expect(configResult.find((o) => o.id === 'thought_level')?.value).toBe('max')
    expect(spawned).toHaveLength(2)
    expect(session.starting).toBeNull()
    fileOfSpy.mockRestore()

    // 2. Startup failure clears shared startup promise so a subsequent retry succeeds.
    spawned[1]!.exit(0)
    await tick()
    failSecond = true
    await expect(
      connection.setConfigOption(opened.sessionId, 'thought_level', 'low'),
    ).rejects.toThrow(/transient startup failure/)
    expect(session.starting).toBeNull()
    expect(spawned).toHaveLength(3)

    failSecond = false
    const retried = await connection.setConfigOption(opened.sessionId, 'thought_level', 'low')
    expect(retried.find((o) => o.id === 'thought_level')?.value).toBe('low')
    expect(spawned).toHaveLength(4)

    // 3. Closing session mid-startup never publishes the late process.
    spawned[3]!.exit(0)
    await tick()
    const origLaunch = internal.launch.bind(connection)
    let launchStarted!: () => void
    const launchWaiting = new Promise<void>((resolve) => {
      launchStarted = resolve
    })
    let resumeLaunch!: () => void
    const launchGate = new Promise<void>((resolve) => {
      resumeLaunch = resolve
    })
    const launchSpy = vi.spyOn(internal, 'launch').mockImplementation(async (s, start) => {
      launchStarted()
      await launchGate
      return await origLaunch(s, start)
    })

    const pendingConfig = connection.setConfigOption(opened.sessionId, 'thought_level', 'high')
    await launchWaiting
    await connection.closeSession(opened.sessionId)
    resumeLaunch()

    await expect(pendingConfig).rejects.toThrow(/Pi stopped/)
    expect(session.proc).toBeNull()
    await vi.waitFor(() => expect(spawned.at(-1)!.exitCode).not.toBeNull())
    launchSpy.mockRestore()
  })
})

describe('Pi custom provider fail-closed enforcement (#6425)', () => {
  const secretKey = 'sk-secret-provider-token-do-not-log'
  const customProviderSpec = (model = 'custom-model') => ({
    env: {},
    effortLevels: ['low', 'high', 'max'],
    piProvider: {
      providerKey: 'kettu_demo',
      name: 'Demo Relay',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: secretKey,
      api: 'openai-completions' as const,
      model,
      models: [
        {
          id: model,
          name: 'Custom Model',
          reasoning: true,
          input: ['text', 'image'] as ('text' | 'image')[],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 32_000,
        },
      ],
    },
  })

  it('fails closed on missing target model, set_model rejection, or post-refresh mismatch across new, resume, restart, and fork', async () => {
    type FailureMode = 'missing' | 'reject' | 'mismatch' | 'ok'
    let mode: FailureMode = 'missing'
    const customModel = {
      provider: 'kettu_demo',
      id: 'custom-model',
      name: 'Custom Model',
      contextWindow: 128_000,
    }
    const { connection, cwd, spawned, logs } = await connect({
      script: (pi) => {
        if (mode === 'missing') {
          pi.models = MODELS
        } else {
          pi.models = [...MODELS, customModel]
        }
        pi.handlers.set_model = (command) => {
          if (mode === 'reject') throw new Error('provider key rejected')
          if (mode === 'mismatch') {
            // Leave pi.state.model on native MODELS[0] even though set_model resolved.
            return customModel
          }
          const found = [...MODELS, customModel].find(
            (m) => m.provider === command.provider && m.id === command.modelId,
          )
          if (!found) throw new Error(`Model not found: ${String(command.modelId)}`)
          pi.state = { ...pi.state, model: found }
          return found
        }
      },
    })

    // 1. Target missing from get_available_models -> newSession fails closed, no prompt sent.
    mode = 'missing'
    await expect(
      connection.newSession(cwd, { providerLaunch: customProviderSpec() }),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(spawned.at(-1)!.sent('set_model')).toHaveLength(0)
    expect(spawned.at(-1)!.sent('prompt')).toHaveLength(0)

    // 2. set_model RPC rejected -> newSession fails closed, no prompt sent.
    mode = 'reject'
    await expect(
      connection.newSession(cwd, { providerLaunch: customProviderSpec() }),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(spawned.at(-1)!.sent('set_model')).toHaveLength(1)
    expect(spawned.at(-1)!.sent('prompt')).toHaveLength(0)

    // 3. set_model resolves but post-refresh get_state stays on native model -> fails closed.
    mode = 'mismatch'
    await expect(
      connection.newSession(cwd, { providerLaunch: customProviderSpec() }),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(spawned.at(-1)!.sent('set_model')).toHaveLength(1)
    expect(spawned.at(-1)!.sent('prompt')).toHaveLength(0)

    // 4. Open validly on custom provider, then verify cold restart, resume, and fork all fail closed.
    mode = 'ok'
    const opened = await connection.newSession(cwd, { providerLaunch: customProviderSpec() })
    const validProc = spawned.at(-1)!
    validProc.runs.push([{ type: 'agent_settled', aborted: false }])
    expect(
      (await connection.prompt(opened.sessionId, [{ type: 'text', text: 'ok' }])).stopReason,
    ).toBe('end_turn')
    expect(validProc.sent('prompt')).toHaveLength(1)

    // Cold process restart during prompt() with failing custom provider -> 0 outbound prompt RPCs.
    validProc.exit(0)
    await tick()
    mode = 'mismatch'
    await expect(
      connection.prompt(opened.sessionId, [{ type: 'text', text: 'must not send on native' }]),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(spawned.at(-1)!.sent('prompt')).toHaveLength(0)

    // resumeSession and forkSession with failing custom provider also fail closed.
    mode = 'missing'
    await expect(
      connection.resumeSession(opened.sessionId, cwd, { providerLaunch: customProviderSpec() }),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(spawned.at(-1)!.sent('prompt')).toHaveLength(0)

    mode = 'reject'
    await expect(
      connection.forkSession(opened.sessionId, cwd, { providerLaunch: customProviderSpec() }),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(spawned.at(-1)!.sent('prompt')).toHaveLength(0)

    // Logging hygiene: API key never appears in diagnostic logs.
    expect(logs.join('\n')).not.toContain(secretKey)
  })

  it('skips redundant set_model when already active on target and propagates START_TIMEOUT_MS into refresh()', async () => {
    const customModel = {
      provider: 'kettu_demo',
      id: 'custom-model',
      name: 'Custom Model',
      contextWindow: 128_000,
    }
    let startActive = true
    const { connection, cwd, spawned } = await connect({
      script: (pi) => {
        pi.models = [...MODELS, customModel]
        if (startActive) {
          pi.state = { ...pi.state, model: customModel }
        }
        pi.handlers.set_model = (command) => {
          const found = [...MODELS, customModel].find(
            (m) => m.provider === command.provider && m.id === command.modelId,
          )
          if (!found) throw new Error('not found')
          pi.state = { ...pi.state, model: found }
          return found
        }
      },
    })

    // Already active on custom model -> zero set_model calls, prompt succeeds once.
    const active = await connection.newSession(cwd, { providerLaunch: customProviderSpec() })
    expect(spawned[0]!.sent('set_model')).toHaveLength(0)
    spawned[0]!.runs.push([{ type: 'agent_settled', aborted: false }])
    expect(
      (await connection.prompt(active.sessionId, [{ type: 'text', text: 'hi' }])).stopReason,
    ).toBe('end_turn')
    expect(spawned[0]!.sent('prompt')).toHaveLength(1)

    // When switching from native model, refresh() passes a bounded timeout to get_state.
    startActive = false
    const rpcSpy = vi.spyOn(PiRpc.prototype, 'request')
    try {
      const switched = await connection.newSession(cwd, { providerLaunch: customProviderSpec() })
      expect(spawned[1]!.sent('set_model')).toHaveLength(1)
      const getStateTimeouts = rpcSpy.mock.calls
        .filter(([cmd]) => cmd.type === 'get_state')
        .map(([, timeoutMs]) => timeoutMs)
      expect(getStateTimeouts.length).toBeGreaterThanOrEqual(2)
      for (const timeoutMs of getStateTimeouts) {
        expect(typeof timeoutMs).toBe('number')
        expect(timeoutMs).toBeGreaterThan(0)
      }
      await connection.closeSession(switched.sessionId)
    } finally {
      rpcSpy.mockRestore()
    }
    await connection.closeSession(active.sessionId)
  })

  it('loads minimal provider extension for hidden suggest/titles/side sessions and fails closed on Pi < 1.0.0', async () => {
    const customModel = {
      provider: 'kettu_demo',
      id: 'custom-model',
      name: 'Custom Model',
      contextWindow: 128_000,
    }
    const { connection, cwd, spawned } = await connect({
      script: (pi) => {
        pi.models = [...MODELS, customModel]
        pi.handlers.set_model = (command) => {
          const found = [...MODELS, customModel].find(
            (m) => m.provider === command.provider && m.id === command.modelId,
          )
          if (!found) throw new Error('not found')
          pi.state = { ...pi.state, model: found }
          return found
        }
      },
    })

    for (const hidden of ['suggest', 'titles', 'side'] as const) {
      const opened = await connection.newSession(cwd, {
        hidden,
        providerLaunch: customProviderSpec(),
      })
      const proc = spawned.at(-1)!
      if (hidden === 'suggest' || hidden === 'titles') {
        expect(proc.options.args).toContain('--no-extensions')
      } else {
        expect(proc.options.args).not.toContain('--no-extensions')
      }
      expect(proc.options.args).toContain('-e')
      expect(proc.options.env?.[PROVIDERS_VARIABLE]).toContain('kettu_demo')
      expect(proc.options.env?.[SCOPE_VARIABLE]).toBeUndefined()
      expect(proc.options.env?.[NAVIGATE_VARIABLE]).toBeUndefined()
      expect(proc.options.env?.[PERMISSION_GATE_VARIABLE]).toBeUndefined()
      expect(proc.options.env?.[SERVERS_VARIABLE]).toBeUndefined()
      expect(proc.sent('set_model')).toHaveLength(1)
      await connection.closeSession(opened.sessionId)
    }

    // Pi < 1.0.0 cannot load Kettu's extension -> fails closed before spawning Pi.
    const legacy = await connect({ version: '0.81.0' })
    await expect(
      legacy.connection.newSession(legacy.cwd, { providerLaunch: customProviderSpec() }),
    ).rejects.toBeInstanceOf(AgentRequestError)
    expect(legacy.spawned).toHaveLength(0)

    // Native Pi session on Pi < 1.0.0 without custom provider remains unaffected.
    const native = await legacy.connection.newSession(legacy.cwd)
    expect(native.sessionId).toBeTruthy()
    expect(legacy.spawned).toHaveLength(1)
    await legacy.connection.closeSession(native.sessionId)
  })
})

describe('Pi cancellation during ready() preparation (#6426)', () => {
  it('cancels before dispatching prompt or slash command when paused in fileOf, launch, or handshake while keeping shared startup alive', async () => {
    const { connection, cwd, spawned } = await connect()

    const opened = await connection.newSession(cwd)
    type InternalPi = {
      fileOf: (id: string, dir: string | null) => Promise<string | null>
      launch: (session: unknown, start: unknown) => Promise<unknown>
      handshake: (session: unknown, proc: unknown, start: unknown) => Promise<void>
    }
    const internal = connection as unknown as InternalPi

    // 1. Stop during fileOf() while a concurrent setConfigOption() shares session.starting.
    spawned[0]!.exit(0)
    await tick()
    const origFileOf = internal.fileOf.bind(connection)
    let fileOfStarted!: () => void
    const fileOfWaiting = new Promise<void>((resolve) => {
      fileOfStarted = resolve
    })
    let releaseFileOf!: () => void
    const fileOfGate = new Promise<void>((resolve) => {
      releaseFileOf = resolve
    })
    const fileOfSpy = vi.spyOn(internal, 'fileOf').mockImplementation(async (id, dir) => {
      fileOfStarted()
      await fileOfGate
      return await origFileOf(id, dir)
    })

    const prompt1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'stop in fileOf' }])
    const config1 = connection.setConfigOption(opened.sessionId, 'thought_level', 'low')
    await fileOfWaiting
    await connection.cancel(opened.sessionId)
    await connection.cancel(opened.sessionId) // Repeated Stop is idempotent.

    expect((await prompt1).stopReason).toBe('cancelled')
    releaseFileOf()
    const configResult = await config1
    expect(configResult.find((o) => o.id === 'thought_level')?.value).toBe('low')
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.sent('prompt')).toHaveLength(0)
    expect(spawned[1]!.sent('abort')).toHaveLength(0)
    fileOfSpy.mockRestore()

    // 2. Stop during launch() for a slash command -> 0 compact RPCs dispatched.
    spawned[1]!.exit(0)
    await tick()
    const origLaunch = internal.launch.bind(connection)
    let launchStarted!: () => void
    const launchWaiting = new Promise<void>((resolve) => {
      launchStarted = resolve
    })
    let releaseLaunch!: () => void
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve
    })
    const launchSpy = vi.spyOn(internal, 'launch').mockImplementation(async (s, start) => {
      launchStarted()
      await launchGate
      return await origLaunch(s, start)
    })

    const cmdPrompt = connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }])
    await launchWaiting
    await connection.cancel(opened.sessionId)
    expect((await cmdPrompt).stopReason).toBe('cancelled')
    releaseLaunch()
    await vi.waitFor(() => expect(spawned).toHaveLength(3))
    await tick()
    expect(spawned[2]!.sent('compact')).toHaveLength(0)
    expect(spawned[2]!.sent('prompt')).toHaveLength(0)
    expect(spawned[2]!.sent('abort')).toHaveLength(0)
    launchSpy.mockRestore()

    // 3. Stop during handshake() -> 0 prompt/abort RPCs, and next prompt succeeds cleanly.
    spawned[2]!.exit(0)
    await tick()
    const origHandshake = internal.handshake.bind(connection)
    let handshakeEntered!: () => void
    const handshakeWait = new Promise<void>((resolve) => {
      handshakeEntered = resolve
    })
    let releaseHandshake!: () => void
    const handshakeGate = new Promise<void>((resolve) => {
      releaseHandshake = resolve
    })
    const handshakeSpy = vi
      .spyOn(internal, 'handshake')
      .mockImplementation(async (s, proc, start) => {
        handshakeEntered()
        await handshakeGate
        return await origHandshake(s, proc, start)
      })

    const prompt3 = connection.prompt(opened.sessionId, [
      { type: 'text', text: 'stop in handshake' },
    ])
    await handshakeWait
    await connection.cancel(opened.sessionId)
    expect((await prompt3).stopReason).toBe('cancelled')
    releaseHandshake()
    await tick()
    await vi.waitFor(() => expect(spawned).toHaveLength(4))
    expect(spawned[3]!.sent('prompt')).toHaveLength(0)
    expect(spawned[3]!.sent('abort')).toHaveLength(0)
    handshakeSpy.mockRestore()

    // Next turn on the same session runs cleanly.
    spawned[3]!.runs.push([{ type: 'agent_settled', aborted: false }])
    const followUp = await connection.prompt(opened.sessionId, [
      { type: 'text', text: 'next turn' },
    ])
    expect(followUp.stopReason).toBe('end_turn')
    expect(spawned[3]!.sent('prompt')).toHaveLength(1)

    await connection.closeSession(opened.sessionId)
  })

  it('captures real before-snapshots accurately for new, unchanged, CRLF, >1 MiB, binary, and dangling-symlink writes', async () => {
    const { connection, spawned, cwd } = await connect()
    await connection.initialize()
    const { sessionId } = await connection.newSession(cwd)
    const seen = watch()
    connection.register(sessionId, seen.target)

    const unchangedFile = path.join(cwd, 'same.json')
    const crlfFile = path.join(cwd, 'win.ini')
    const bigFile = path.join(cwd, 'big.dat')
    const binFile = path.join(cwd, 'bin.dat')
    const freshFile = path.join(cwd, 'fresh.txt')
    const danglingLink = path.join(cwd, 'dangling.txt')

    await writeFile(unchangedFile, Buffer.from('{"ok":true}\r\n', 'utf8'))
    await writeFile(crlfFile, Buffer.from('k=1\r\nk=2\r\n', 'utf8'))
    await writeFile(bigFile, Buffer.alloc(1024 * 1024 + 1, 0x78))
    await writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]))
    await symlink(path.join(cwd, 'missing-target.txt'), danglingLink)

    const calls = [
      { id: 'c-fresh', path: freshFile, content: 'brand new\n' },
      { id: 'c-same', path: unchangedFile, content: '{"ok":true}\r\n' },
      { id: 'c-crlf', path: crlfFile, content: 'k=1\nk=3\n' },
      { id: 'c-big', path: bigFile, content: 'small\n' },
      { id: 'c-bin', path: binFile, content: 'text\n' },
      { id: 'c-link', path: danglingLink, content: 'via-link\n' },
    ]
    spawned[0]!.runs.push([
      { type: 'agent_start' },
      ...calls.map((c) => ({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'toolcall_end',
          toolCall: { id: c.id, name: 'write', arguments: { path: c.path, content: c.content } },
        },
      })),
      ...calls.flatMap((c) => [
        {
          type: 'tool_execution_start',
          toolCallId: c.id,
          toolName: 'write',
          args: { path: c.path, content: c.content },
        },
        {
          type: 'tool_execution_end',
          toolCallId: c.id,
          toolName: 'write',
          result: { content: [{ type: 'text', text: 'ok' }] },
          isError: false,
        },
      ]),
      { type: 'agent_settled', aborted: false },
    ])

    await connection.prompt(sessionId, text('write files'))
    const byId = new Map(
      seen
        .entries()
        .filter((e): e is ToolEntry => e.kind === 'tool')
        .map((e) => [e.id, e]),
    )

    expect(byId.get('t:c-fresh')?.content).toEqual([
      { type: 'diff', path: freshFile, oldText: null, newText: 'brand new\n' },
    ])
    expect(byId.get('t:c-same')?.content).toEqual([
      {
        type: 'diff',
        path: unchangedFile,
        oldText: '{"ok":true}\n',
        newText: '{"ok":true}\n',
        oldEol: 'crlf',
      },
    ])
    expect(byId.get('t:c-crlf')?.content).toEqual([
      {
        type: 'diff',
        path: crlfFile,
        oldText: 'k=1\nk=2\n',
        newText: 'k=1\nk=3\n',
        oldEol: 'crlf',
      },
    ])
    expect(byId.get('t:c-big')?.content).toEqual([
      { type: 'diff', path: bigFile, oldText: null, newText: 'small\n', beforeUnknown: true },
    ])
    expect(byId.get('t:c-bin')?.content).toEqual([
      { type: 'diff', path: binFile, oldText: null, newText: 'text\n', beforeUnknown: true },
    ])
    expect(byId.get('t:c-link')?.content).toEqual([
      {
        type: 'diff',
        path: danglingLink,
        oldText: null,
        newText: 'via-link\n',
        beforeUnknown: true,
      },
    ])

    await connection.closeSession(sessionId)
  })
})
