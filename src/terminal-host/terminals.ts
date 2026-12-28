import { randomUUID } from 'node:crypto'
import { CONTROL_WAIT_MS, ControlWait, SurfaceControls } from '@shared/control'
import type { BusyTerminal } from '@shared/host-control'
import { t, tEnglish } from '@shared/hosts-text'
import type { Platform } from '@shared/platform'
import type { PortErrorCode } from '@shared/port-rpc'
import type { ProxySettings } from '@shared/settings'
import { projectScriptCommandProblem } from '@shared/project-scripts'
import {
  MAX_SESSION_AGENT_TERMINALS,
  MAX_TOTAL_AGENT_TERMINALS,
  replyCommandProblem,
  TERMINAL_QUIET_MS,
  TERMINAL_WAIT_MS,
  type AgentTerminal,
  type TerminalCall,
  type TerminalCallAnswer,
  type TerminalCallErrorCode,
  type TerminalWaitReason,
} from '@shared/terminal-agent'
import type {
  TerminalCommand,
  TerminalInfo,
  TerminalParams,
  TerminalResult,
  TerminalWaitingSource,
} from '@shared/terminal-host'
import { newMoves, type ProjectFolderMove } from '@shared/project-move'
import { MAX_TERMINAL_NAME, TERMINAL_FLOW, terminalName } from '@shared/terminal-host'
import { stripTerminalReports } from '@shared/terminal-input'
import { movePath } from '../agent-host/project-move/rule'
import { BlockFiles } from './command-block'
import { commandTitle, typedTitle } from './command-title'
import { TerminalDsrResponder } from './dsr'
import { DeviceFlow, FlowControl } from './flow'
import * as lineInput from './line-input'
import { OutputScanner } from './output-scanner'
import { looksLikePasswordPrompt, readsPassword, type TtyModes } from './password'
import { plainTail } from '@shared/terminal-text'
import type { ProjectMatch, ProjectRegistry } from './projects'
import { ReplayBuffer } from './replay'
import { SensitiveOutputGuard } from './sensitive-output'
import {
  applyTerminalProxy,
  type Environment,
  type FindOnPath,
  pathLookup,
  readEnv,
  resolveShell,
  type ResolveShellOptions,
  shellEnvironment,
  type ShellLog,
  type ShellSpec,
} from './shell'
import {
  EMPTY_LINE_LIMIT_MS,
  lastLine,
  NO_UPDATE_QUESTION,
  READY_LIMIT_MS,
  shellReadiness,
} from './shell-ready'
import { collectUnixBusyTerminals, type UnixProcess } from './unix-busy'
import { hasRunningChildProcess, type WindowsProcess } from './windows-busy'
import {
  evaluateWindowsCommandCheck,
  finishWindowsCommand,
  hasNativeChildren,
  interruptWindowsCommand,
  isWindowsCommandPending,
  MIN_CHECK_GAP_MS,
  noteWindowsCommandInput,
  type WindowsCommandWatch,
} from './windows-command'

/** The part of node-pty's `IPty` the manager uses, so tests can drive it with a fake. */
export interface PtyProcess {
  readonly pid: number
  readonly process: string
  /** The pty's device on macOS and Linux, such as /dev/ttys003. */
  readonly ptsName?: string
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void }
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  pause(): void
  resume(): void
}

export type PtySpawn = (
  file: string,
  args: string[],
  options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
) => PtyProcess

export interface TerminalSink {
  data(id: string, data: string, ports: Iterable<string>): void
  /** A device's port caught up after it fell behind: its screen starts over from `replay`. */
  replay(id: string, port: string, replay: string): void
  info(info: TerminalInfo): void
  removed(id: string): void
}

export class TerminalError extends Error {
  /** The message in English, for logs; `message` is in the user's language. */
  readonly log: string

  constructor(
    readonly code: PortErrorCode,
    message: string,
    log = message,
  ) {
    super(message)
    this.log = log
  }
}

/** A terminal of the user's that the agent may not use until they allow it. */
class AskFirst extends Error {
  constructor(readonly terminal: Terminal) {
    super('The user has not allowed this terminal yet')
  }
}

/** The session a terminal serves: the one it belongs to, else the one whose agent started it. */
function sessionOf(terminal: Terminal): string | null {
  return terminal.info.sessionId ?? terminal.info.owner?.sessionId ?? null
}

export interface TerminalManagerOptions {
  platform: Platform
  appVersion: string
  env: Environment
  projects: ProjectRegistry
  sink: TerminalSink
  /** Loads node-pty on first use, so a native load failure disables terminals and nothing else. */
  loadPty: () => Promise<PtySpawn>
  findOnPath?: FindOnPath
  resolveShellOptions?: ResolveShellOptions
  warn?: (message: string) => void
  log?: ShellLog
  /** Reads the Windows process table once per busy check, or null when it cannot be read. */
  windowsProcesses?: (timeoutMs?: number) => Promise<readonly WindowsProcess[] | null>
  /** 非 Windows 平台在忙碌检查时读取进程表，用于检出内置终端下的后台子进程；不可读时返回 null。 */
  unixProcesses?: () => Promise<readonly UnixProcess[] | null>
  /** Windows 登录终端追踪子进程结束的轮询间隔（毫秒），测试可覆写。 */
  windowsBusyPollMs?: number
  /** Windows 登录终端在未检测到子进程时的最长等待时长（毫秒），避免无限空转。 */
  windowsBusyStartTimeoutMs?: number
  /** Terminates a Windows shell and its descendant processes before closing its ConPTY handle. */
  killWindowsTree?: (pid: number) => Promise<void>
  /** Maximum time (ms) `dispose()` waits for Windows process-tree kills before forcing `pty.kill()`. */
  windowsDisposeTimeoutMs?: number
  /** Whether a port serves a paired device, which never pauses the pty; none do when absent. */
  isDevicePort?: (port: string) => boolean
  /** Whether a port is still connected; when absent, port lifetime is tracked via `detach`. */
  isPortOpen?: (port: string) => boolean
  /** The user handed back a terminal an agent's turn uses, after holding it for `durationMs`. */
  handedBack?: (sessionId: string, durationMs: number) => void
  /** Reads the arguments of the program in a pty's foreground; titles keep its name when absent. */
  commandLine?: (pty: PtyProcess) => Promise<string[] | null>
  /** Reads a pty's echo and canonical input modes; none are read when absent. */
  ttyModes?: (pty: PtyProcess) => Promise<TtyModes | null>
  /** 单会话允许 Agent 打开的终端上限，测试可覆写。 */
  maxSessionAgentTerminals?: number
  /** 全局允许 Agent 打开的终端上限，测试可覆写。 */
  maxTotalAgentTerminals?: number
  /** Called whenever the count of open terminals changes, for host idle tracking. */
  onCountChange?: (count: number) => void
  now?: () => number
}

const TITLE_CHECK_MS = 100
const READY_QUIET_MS = 150
const WINDOWS_BUSY_INITIAL_DELAY_MS = 400
const WINDOWS_BUSY_POLL_MS = 1500
const WINDOWS_BUSY_START_TIMEOUT_MS = 10_000
// Reading the process table in the background may take longer than a quit can wait for it.
const WINDOWS_COMMAND_LIST_TIMEOUT_MS = 10_000
// Stay safely inside the 6000 ms host shutdown window (`stopMs` in UtilityHost / ForkedHost)
// so a wedged `taskkill` cannot stall shutdown past the parent's force-kill deadline.
export const WINDOWS_DISPOSE_TIMEOUT_MS = 4500
const asPaste = (text: string): string => `\x1b[200~${text.replace(/\r?\n/g, '\r')}\x1b[201~`
const CTRL_C = '\x03'
// How long output must stop before the host asks whether the program waits for a password.
const PASSWORD_CHECK_MS = 300
// ConPTY repaints the full viewport (often with trailing blank lines) shortly after a resize;
// keep an active password prompt intact while those redraw chunks settle.
const WINDOWS_RESIZE_REDRAW_MS = 1000
const WAIT_POLL_MS = 200
// A home folder sign-in no client shows has no tab to come back to. The wait lets a device whose
// connection dropped return to it.
const SIGN_IN_ORPHAN_MS = 2 * 60 * 1000
// A wait that saw no command start in this long finds the terminal idle at its prompt.
const IDLE_AFTER_MS = 1500
// The output kept to read the line the cursor waits on; large enough to survive ConPTY padding.
const TAIL_CHARS = 8192
// Keys that submit or abort a password prompt (Enter, Ctrl+C, Ctrl+D).
// eslint-disable-next-line no-control-regex
const PASSWORD_END_INPUT = /[\r\n\x03\x04]/
// An agent's command and text are typed as they are; a control character could act as a key.
// eslint-disable-next-line no-control-regex
const AGENT_CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/

interface Terminal {
  info: TerminalInfo
  cwd: string
  shell: ShellSpec
  cols: number
  rows: number
  pty: PtyProcess | null
  generation: number
  closed: boolean
  restartChain: Promise<void>
  replay: ReplayBuffer
  /** Agent-visible sanitized output buffer (kept separate from the user's raw xterm replay). */
  agentReplay: ReplayBuffer
  sensitive: SensitiveOutputGuard
  flow: FlowControl // windows' ports
  devices: DeviceFlow // devices' ports
  scanner: OutputScanner
  dsr: TerminalDsrResponder
  ports: Set<string>
  pending: string
  batchTimer: NodeJS.Timeout | null
  titleTimer: NodeJS.Timeout | null
  shellProcess: string | null // the foreground name at the shell's first output
  program: string | null // the foreground program the title names, while it runs
  command: TerminalCommand | null // typed once the shell is ready
  agentCommand: boolean // the command is an agent's, which runs: Enter follows it
  /** Who initiated or currently awaits the active command in this terminal. */
  commandSource: TerminalWaitingSource
  /** 是否经由受控主通道下发并允许自动回车执行（Agent 工具、回复代码块或已持久化项目脚本）。 */
  autoRun: boolean
  /** 是否为 Kettu 发起的 Agent 登录命令终端（用于代理透传与 Windows 登录结束追踪）。 */
  authCommand: boolean
  /** Ends a home folder sign-in that no port shows any more. */
  orphanTimer: NodeJS.Timeout | null
  /** Windows 下是否正在通过进程表追踪登录命令子进程何时结束。 */
  watchWindowsBusy: boolean
  /** 开始追踪 Windows 登录子进程的时间戳。 */
  windowsBusyStartedAt: number
  /** Follows the command typed into a Windows shell until the shell is back at its prompt. */
  windowsCommand: WindowsCommandWatch | null
  /** The Windows shell's prompt as the first key of the next command found it. */
  windowsPrompt: string | null
  /** Processes earlier commands left running behind the Windows shell's prompt. */
  windowsBackground: ReadonlySet<number>
  readyTimer: NodeJS.Timeout | null
  readyLimit: NodeJS.Timeout | null
  shellStartedAt: number
  heldLine: string | null // the last line when its command was held back
  /** Resolves once the command is typed or held back, false on failure, or 'superseded' on restart. */
  typed: ((ok: boolean | 'superseded') => void) | null
  tail: string // the latest output, for the line the cursor waits on
  lastOutputAt: number
  /** 最近一次被用户或 Agent 操作的时间戳，用于 LRU 回收与复用排序。 */
  lastUsedAt: number
  /** 最近一次向 shell 写入命令的时间戳，用于快速命令结束后的空闲判定。 */
  commandTypedAt: number | null
  /** 最近一次命令是否已确认执行完毕并回到 shell 提示符。 */
  commandCompleted: boolean
  /** 当前正在阻塞等待该终端的 terminal_wait 调用数，避免误回收等待中的终端。 */
  waiters: number
  lastFlushAt: number
  lastResizeAt: number | null
  lastPasswordCheckKey: string | null
  quietTimer: NodeJS.Timeout | null
  quietSeq: number // bumped by each output, so a password check that output overtook is dropped
  seenByClient: boolean
  headlessReplied: boolean
  lineInput: lineInput.UnsubmittedInputTracker
  ttyModeProbe: lineInput.TtyModeProbeState | null
}

/**
 * Windows shells title the console with their executable's path, often behind a prefix such as
 * "Administrator: "; the tab shows the program's name instead, as it does on macOS and Linux.
 */
function programTitle(title: string): string {
  return /(?:^|[\\/]|:\s+)([^\\/:]+)\.exe$/i.exec(title)?.[1] ?? title
}

interface PendingCreate {
  detached: boolean
  terminal: Terminal | null
}

interface PendingPtyTeardown {
  /** Resolves once `killWindowsTree` settles and `pty.kill()` has run (never rejects). */
  done: Promise<void>
  /** Forces `pty.kill()` immediately (idempotent) when shutdown timeout budget expires. */
  forceKillPty(): void
}

/** Owns every pty: spawning, output batching, flow control, replay, titles and exit. */
export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>()
  /** The changes of a project's folder that were followed here, by id. */
  private readonly moves: string[] = []
  private readonly pendingCreates = new Map<string, Set<PendingCreate>>()
  private readonly opening = new Set<Terminal>()
  private readonly pendingTeardowns = new Set<PendingPtyTeardown>()
  private readonly blockFiles = new BlockFiles()
  private shellPath: string | null = null
  /** 按当前 shellPath 缓存已解析的 Shell 规格，避免重复扫 PATH 与 Windows 别名探测。 */
  private resolvedShell: Promise<ShellSpec> | null = null
  /** 串行化 agentRun 请求，防止并发调用绕过会话/全局 Agent 终端限额。 */
  private agentRunTail: Promise<void> = Promise.resolve()
  private authCommands = new Set<string>()
  private proxy: ProxySettings = { mode: 'environment' }
  private windowsBusyTimer: NodeJS.Timeout | null = null
  private windowsBusyInFlight = false
  private windowsCommandTimer: NodeJS.Timeout | null = null
  private windowsCommandInFlight = false
  private windowsCommandCheckedAt = -Infinity
  private spawnPty: Promise<PtySpawn> | null = null
  private disposed = false
  private disposePromise: Promise<void> | null = null
  private readonly findOnPath: FindOnPath
  // Who uses each terminal an agent started, by terminal id, for the owner's running turn.
  private readonly controls: SurfaceControls

  constructor(private readonly options: TerminalManagerOptions) {
    this.findOnPath =
      options.findOnPath ?? pathLookup(options.env, options.platform, { log: options.log })
    this.controls = new SurfaceControls({
      changed: (id, state) => {
        const terminal = this.terminals.get(id)
        if (!terminal) return
        if (state.kind === 'you') terminal.sensitive.beginTakeover(this.now())
        else terminal.sensitive.endTakeover(this.now())
        this.options.sink.info(this.view(terminal))
      },
      handedBack: (id, durationMs) => {
        const terminal = this.terminals.get(id)
        const sessionId = terminal ? sessionOf(terminal) : null
        if (sessionId) this.options.handedBack?.(sessionId, durationMs)
      },
      now: options.now,
    })
  }

  /** Loads node-pty ahead of the first terminal; resolves to why it cannot load, or null. */
  async warmUp(): Promise<string | null> {
    try {
      await this.loadPty()
      return null
    } catch (error) {
      return error instanceof TerminalError ? error.log : (error as Error).message
    }
  }

  setShellPath(shellPath: string | null): void {
    if (this.shellPath === shellPath) return
    this.shellPath = shellPath
    this.resolvedShell = null
  }

  /** 解析并缓存当前配置对应的默认 Shell，避免每次开新终端重复探测 PATH。 */
  private resolveShellSpec(): Promise<ShellSpec> {
    if (!this.resolvedShell) {
      const pending = resolveShell(
        this.options.platform,
        this.options.env,
        this.shellPath,
        this.findOnPath,
        this.options.log,
        this.options.resolveShellOptions,
      ).catch((error: unknown) => {
        if (this.resolvedShell === pending) this.resolvedShell = null
        if (error instanceof TerminalError) throw error
        const params = {
          shell: this.shellPath ?? 'shell',
          reason: (error as Error).message,
        }
        throw new TerminalError(
          'internal',
          t('terminal.startFailed', params),
          tEnglish('terminal.startFailed', params),
        )
      })
      this.resolvedShell = pending
    }
    return this.resolvedShell
  }

  setAuthCommands(commands: string[]): void {
    this.authCommands = new Set(commands)
  }

  /** 更新 Kettu 代理设置，供后续创建的 Agent 登录终端透传环境变量。 */
  setProxy(proxy: ProxySettings): void {
    this.proxy = proxy
  }

  create(port: string, params: TerminalParams<'terminals.create'>): Promise<TerminalInfo> {
    return this.open(params, port, null)
  }

  /** Runs one of the agent host's own sign-in commands in the home folder, with no project. */
  async signIn(port: string, params: TerminalParams<'terminals.signIn'>): Promise<TerminalInfo> {
    if (!this.authCommands.has(params.command)) {
      throw new TerminalError('restricted', t('terminal.notSignIn'))
    }
    const home = await this.options.projects.home()
    if (!home) throw new TerminalError('internal', t('terminal.noHome'))
    const { command, cols, rows } = params
    return this.open(
      { projectPath: home.projectPath, cols, rows, command: { text: command, run: true } },
      port,
      null,
      { home },
    )
  }

  /**
   * Starts a terminal for a window's or device's port, or for an agent when `owner` is set, with
   * the name the agent gave it and the command it runs as its first title.
   */
  private async open(
    params: TerminalParams<'terminals.create'>,
    port: string | null,
    owner: TerminalInfo['owner'],
    naming: {
      name?: string | null
      namedBy?: 'user' | 'agent' | null
      title?: string
      autoRun?: boolean
      /** The home folder a sign-in runs in, in place of a project. */
      home?: ProjectMatch
    } = {},
  ): Promise<TerminalInfo> {
    let pending: PendingCreate | null = null
    let openingTerminal: Terminal | null = null
    if (port !== null) {
      pending = {
        detached: this.options.isPortOpen ? !this.options.isPortOpen(port) : false,
        terminal: null,
      }
      if (!pending.detached) {
        let set = this.pendingCreates.get(port)
        if (!set) {
          set = new Set()
          this.pendingCreates.set(port, set)
        }
        set.add(pending)
      }
    }
    try {
      const project = naming.home ?? (await this.options.projects.match(params.projectPath))
      if (!project) {
        throw new TerminalError('restricted', t('terminal.unknownProject'))
      }
      const cwd =
        params.folder === undefined
          ? project.cwd
          : await this.options.projects.folderIn(project, params.folder)
      if (cwd === null) {
        throw new TerminalError('restricted', t('terminal.outsideProject'))
      }
      const shell = await this.resolveShellSpec()
      const authCommand =
        owner === null && Boolean(params.command?.run && this.authCommands.has(params.command.text))
      const now = this.now()
      const subscribeInitialPort = port !== null && this.isPortAlive(port, pending)
      const terminal: Terminal = {
        info: {
          id: randomUUID(),
          projectPath: project.projectPath,
          sessionId: params.sessionId ?? null,
          shell: shell.name,
          title: naming.title || shell.name,
          name: naming.name ?? null,
          namedBy: naming.name ? (naming.namedBy ?? 'agent') : null,
          busy: false,
          exitCode: null,
          createdAt: Date.now(),
          owner,
          agentAllowed: false,
          control: { kind: 'idle' },
          waiting: null,
          waitingSource: null,
          localUrl: null,
          ...(naming.home ? { signIn: true as const } : {}),
        },
        cwd,
        shell,
        cols: params.cols,
        rows: params.rows,
        pty: null,
        generation: 0,
        closed: false,
        restartChain: Promise.resolve(),
        replay: new ReplayBuffer(),
        agentReplay: new ReplayBuffer(),
        sensitive: new SensitiveOutputGuard(),
        flow: new FlowControl(),
        devices: new DeviceFlow(),
        scanner: new OutputScanner(),
        dsr: new TerminalDsrResponder(),
        ports: new Set(subscribeInitialPort ? [port] : []),
        pending: '',
        batchTimer: null,
        titleTimer: null,
        shellProcess: null,
        program: null,
        command: params.command ?? null,
        agentCommand: owner !== null && params.command !== undefined,
        commandSource: owner !== null && !owner.fromReply ? 'agent' : 'user',
        autoRun: (owner !== null || naming.autoRun === true) && params.command !== undefined,
        authCommand,
        orphanTimer: null,
        watchWindowsBusy: false,
        windowsBusyStartedAt: 0,
        windowsCommand: null,
        windowsPrompt: null,
        windowsBackground: new Set(),
        readyTimer: null,
        readyLimit: null,
        shellStartedAt: now,
        heldLine: null,
        typed: null,
        tail: '',
        lastOutputAt: now,
        lastUsedAt: now,
        commandTypedAt: null,
        commandCompleted: false,
        waiters: 0,
        lastFlushAt: 0,
        lastResizeAt: null,
        lastPasswordCheckKey: null,
        quietTimer: null,
        quietSeq: 0,
        seenByClient: false,
        headlessReplied: false,
        lineInput: new lineInput.UnsubmittedInputTracker(),
        ttyModeProbe: null,
      }
      if (pending) pending.terminal = terminal
      openingTerminal = terminal
      this.opening.add(terminal)
      const { command } = terminal
      if (terminal.autoRun && command?.text.includes('\n')) {
        const text = await this.blockFiles.prepare(terminal.info.id, shell.name, command.text)
        terminal.command = { ...command, text }
      }
      await this.spawn(terminal).catch(async (error: unknown) => {
        await this.blockFiles.remove(terminal.info.id)
        throw error
      })
      if (this.disposed || terminal.closed) {
        this.stopPty(terminal)
        throw new TerminalError('not_found', t('terminal.terminalGone', { id: terminal.info.id }))
      }
      if (port !== null && !this.isPortAlive(port, pending)) {
        this.removePortFromTerminal(terminal, port)
      }
      this.opening.delete(terminal)
      this.terminals.set(terminal.info.id, terminal)
      this.options.onCountChange?.(this.terminals.size)
      this.watchOrphan(terminal)
      this.options.sink.info(this.view(terminal))
      return this.view(terminal)
    } finally {
      if (openingTerminal) this.opening.delete(openingTerminal)
      if (port !== null && pending !== null) {
        const set = this.pendingCreates.get(port)
        if (set) {
          set.delete(pending)
          if (set.size === 0) this.pendingCreates.delete(port)
        }
      }
    }
  }

  async list(projectPath?: string): Promise<TerminalInfo[]> {
    const all = [...this.terminals.values()].map((terminal) => this.view(terminal))
    if (projectPath === undefined) return all
    const project = await this.options.projects.match(projectPath)
    return project
      ? all.filter((info) => !info.signIn && info.projectPath === project.projectPath)
      : []
  }

  /** Hands the project's terminals that belong to no session yet to `sessionId`. */
  async assign(projectPath: string, sessionId: string): Promise<void> {
    const project = await this.options.projects.match(projectPath)
    if (!project) return
    for (const terminal of this.terminals.values()) {
      if (
        terminal.info.signIn ||
        terminal.info.projectPath !== project.projectPath ||
        terminal.info.sessionId !== null
      ) {
        continue
      }
      terminal.info.sessionId = sessionId
      this.options.sink.info(this.view(terminal))
    }
  }

  /** Ends the terminals of sessions that were archived or deleted. */
  endSessions(sessionIds: readonly string[]): void {
    const ended = new Set(sessionIds)
    for (const terminal of [...this.terminals.values()]) {
      if (terminal.info.sessionId !== null && ended.has(terminal.info.sessionId)) {
        this.kill(terminal.info.id)
      }
    }
  }

  /** The output so far, current PTY size, and subsequent data events, for `port`. */
  attach(port: string, id: string): TerminalResult<'terminals.attach'> {
    const terminal = this.get(id)
    terminal.lastUsedAt = this.now()
    // Exclude `port` while flushing pending bytes into `replay` so a port already subscribed at
    // `create()` does not receive the same chunk both as `terminal.data` and in `replay`.
    this.flush(terminal, port)
    const replayed = terminal.seenByClient || terminal.headlessReplied
    if (!this.options.isPortOpen || this.options.isPortOpen(port)) {
      terminal.ports.add(port)
      if (this.isDevice(port)) terminal.devices.reset(port)
      this.watchOrphan(terminal)
    }
    terminal.seenByClient = true
    return {
      replay: terminal.replay.snapshot(),
      cols: terminal.cols,
      rows: terminal.rows,
      replayed,
    }
  }

  /** 取消指定端口对单个终端的订阅并释放流控水位，供前端离屏 xterm 回收时调用。 */
  detachTerminal(port: string, id: string): void {
    const terminal = this.terminals.get(id)
    if (!terminal || !terminal.ports.delete(port)) return
    this.watchOrphan(terminal)
    terminal.devices.removePort(port)
    this.applyFlow(terminal, terminal.flow.removePort(port))
  }

  /**
   * A window's or device's keys: while an agent's turn uses the terminal, only Ctrl+C goes in, and
   * a password its program waits for, which only the user can type.
   */
  input(id: string, data: string): void {
    const terminal = this.get(id)
    // Only the user can answer what a shell asks before its first prompt.
    const answers = terminal.info.waiting === 'password' || terminal.info.commandHeld
    if (this.controls.holdsInput(id) && data !== CTRL_C && !answers) return
    const now = this.now()
    terminal.lastUsedAt = now
    if (terminal.pending.length > 0) this.flush(terminal)
    if (this.options.platform !== 'win32') this.refreshInfo(terminal)
    const inTakeover = this.controls.state(id).kind === 'you'
    const isPasswordPrompt =
      terminal.info.waiting === 'password' || this.endsWithPasswordPrompt(terminal)
    if (inTakeover || isPasswordPrompt) {
      terminal.sensitive.recordUserInput(data, { inTakeover, isPasswordPrompt, now })
    }
    if (!isPasswordPrompt && data !== CTRL_C && stripTerminalReports(data).length > 0) {
      terminal.commandSource = 'user'
    }
    lineInput.recordUserTerminalInput(terminal, data, isPasswordPrompt, this.options)
    // User input may trigger a fresh password prompt with identical text (e.g. wrong password retry).
    terminal.lastPasswordCheckKey = null
    if (PASSWORD_END_INPUT.test(data)) {
      this.clearPasswordWaiting(terminal, true)
    }
    this.noteWindowsInput(terminal, data)
    terminal.pty?.write(data)
  }

  /** The user's Take over; false when no agent's turn uses the terminal. */
  takeOver(id: string): boolean {
    const terminal = this.get(id)
    this.flush(terminal)
    return this.controls.takeOver(id)
  }

  /** The user's Hand back: the agent's waiting calls go on. */
  handBack(id: string): boolean {
    const terminal = this.get(id)
    this.flush(terminal)
    return this.controls.handBack(id)
  }

  /** The turn of `sessionId` ended, or every turn when null: its terminals are nobody's now. */
  turnEnded(sessionId: string | null): void {
    for (const id of this.controls.keys()) {
      const terminal = this.terminals.get(id)
      if (sessionId === null || !terminal || sessionOf(terminal) === sessionId) {
        this.controls.turnEnded(id)
      }
    }
  }

  /**
   * An agent's tool call. It reaches the terminals its own session started and those of its session
   * the user allowed it, and comes only over main's control channel, never from a window's or
   * device's port. A terminal of the user's it may not use yet answers `ask`.
   */
  async agentCall(call: TerminalCall): Promise<TerminalCallAnswer> {
    try {
      switch (call.kind) {
        case 'run':
          return await this.agentRun(call)
        case 'reply':
          return await this.replyRun(call)
        case 'script':
          return await this.scriptRun(call)
        case 'wait':
          return await this.agentWait(call)
        case 'list':
          return { result: { kind: 'list', terminals: this.sessionTerminals(call.sessionId) } }
        case 'running':
          return { result: { kind: 'running', terminals: this.running() } }
        case 'allow':
          return { result: { kind: 'terminal', terminal: this.allow(call) } }
        case 'asking':
          return { result: { kind: 'terminal', terminal: this.asking(call) } }
        case 'rename':
          return { result: this.agentRename(call) }
        case 'read': {
          const terminal = this.owned(call.sessionId, call.terminalId)
          if (this.controls.state(terminal.info.id).kind === 'you') {
            return {
              result: {
                kind: 'held',
                ...(terminal.info.waiting === 'password' ? { waiting: 'password' as const } : {}),
              },
            }
          }
          terminal.lastUsedAt = this.now()
          const output = this.agentOutput(terminal, call.lines)
          return { result: { kind: 'output', terminal: agentView(terminal), output } }
        }
        case 'input': {
          if (AGENT_CONTROL.test(call.text)) {
            return failure('failed', 'The text must not contain control characters')
          }
          const data = call.enter ? `${call.text}\r` : call.text
          return await this.agentAct(call, async (terminal) => {
            const verified = await lineInput.prepareAndVerifyAgentInput(
              terminal,
              {
                passwords: call.passwords,
                refresh: () => this.refreshInfo(terminal),
                isLive: () => this.terminals.get(call.terminalId) === terminal,
                owned: () => this.owned(call.sessionId, call.terminalId),
                controlKind: () => this.controls.state(call.terminalId).kind,
              },
              this.options,
            )
            if (verified.kind === 'held' || verified.kind === 'password') return verified
            if (verified.kind === 'stopped') throw new ControlWait('stopped')
            if (verified.kind !== 'ok') throw this.failVerified(call.terminalId, verified.kind)
            terminal.lastUsedAt = this.now()
            terminal.commandSource = 'agent'
            terminal.lastPasswordCheckKey = null
            if (call.enter) {
              terminal.commandTypedAt = this.now()
              terminal.commandCompleted = false
            }
            if (call.enter || PASSWORD_END_INPUT.test(data)) {
              this.clearPasswordWaiting(terminal, true)
            }
            this.noteWindowsInput(terminal, data)
            lineInput.recordAgentTerminalInput(terminal, call.text, call.enter)
            verified.pty.write(data)
            return { kind: 'terminal', terminal: agentView(terminal) }
          })
        }
        case 'stop':
          return await this.agentAct(call, (terminal) => {
            terminal.lastUsedAt = this.now()
            if (call.close) {
              this.kill(terminal.info.id)
              return { kind: 'closed' }
            }
            this.clearPasswordWaiting(terminal, true)
            if (interruptWindowsCommand(terminal, this.now())) this.scheduleWindowsCommands()
            lineInput.recordTerminalInput(terminal, CTRL_C)
            terminal.pty?.write(CTRL_C)
            return { kind: 'terminal', terminal: agentView(terminal) }
          })
      }
    } catch (error) {
      if (error instanceof AskFirst) {
        return { result: { kind: 'ask', terminal: agentView(error.terminal) } }
      }
      const code = error instanceof TerminalError ? error.code : null
      return failure(
        code === 'restricted' || code === 'not_found' ? code : 'failed',
        (error as Error).message,
      )
    }
  }

  /** The terminals of `sessionId`, oldest first, as its agent sees them. */
  private running(): {
    id: string
    title: string
    projectPath: string
    sessionId: string | null
  }[] {
    return [...this.terminals.values()]
      .map((terminal) => this.view(terminal))
      .filter((info) => info.busy && info.exitCode === null && !info.signIn)
      .map(({ id, title, name, projectPath, sessionId }) => ({
        id,
        title: name ?? title,
        projectPath,
        sessionId,
      }))
  }

  /**
   * A project got another folder: its terminals stay its own, whatever folder they are in. Each move
   * is made once, and only for terminals from before it, as the old folder may be another's since.
   */
  projectsMoved(moves: readonly ProjectFolderMove[]): void {
    const fresh = newMoves(moves, this.moves)
    this.moves.push(...fresh.map(({ id }) => id))
    for (const terminal of this.terminals.values()) {
      if (terminal.info.signIn) continue
      for (const { from, to, at } of fresh) {
        if (terminal.info.createdAt > at) continue
        const moved = movePath(terminal.info.projectPath, {
          from,
          to,
          platform: this.options.platform,
        })
        if (moved === null || moved === terminal.info.projectPath) continue
        terminal.info.projectPath = moved
        this.options.sink.info(this.view(terminal))
      }
    }
  }

  private sessionTerminals(sessionId: string): AgentTerminal[] {
    return [...this.terminals.values()]
      .filter((terminal) => sessionOf(terminal) === sessionId)
      .sort((a, b) => a.info.createdAt - b.info.createdAt)
      .map(agentView)
  }

  /**
   * Gives or takes back the agent the use of one of its session's terminals the user opened. An
   * agent's own terminal needs no allow, so it is left as it is.
   */
  private allow(call: Extract<TerminalCall, { kind: 'allow' }>): AgentTerminal {
    const terminal = this.terminals.get(call.terminalId)
    if (!terminal || sessionOf(terminal) !== call.sessionId) {
      throw new TerminalError('not_found', t('terminal.noSuchTerminal', { id: call.terminalId }))
    }
    const { info } = terminal
    if (info.owner === null && (info.agentAllowed !== call.allowed || info.agentAsks)) {
      info.agentAllowed = call.allowed
      delete info.agentAsks
      // Taken back while the agent's turn uses it: the user has it again at once.
      if (!call.allowed) {
        terminal.commandSource = 'user'
        if (info.waiting === 'password') info.waitingSource = 'user'
        this.controls.turnEnded(info.id)
      }
      this.options.sink.info(this.view(terminal))
    }
    return agentView(terminal)
  }

  /**
   * An agent names a tab of its session. A name the user gave, or a terminal of theirs the agent may
   * not use yet, is theirs to change: that answers `ask` unless the call says they agreed.
   */
  private agentRename(
    call: Extract<TerminalCall, { kind: 'rename' }>,
  ): Extract<TerminalCallAnswer, { result: unknown }>['result'] {
    const terminal = this.terminals.get(call.terminalId)
    if (!terminal || sessionOf(terminal) !== call.sessionId) {
      throw new TerminalError('not_found', t('terminal.noSuchTerminal', { id: call.terminalId }))
    }
    const { info } = terminal
    const theirs = info.namedBy === 'user' || (info.owner === null && !info.agentAllowed)
    if (theirs && !call.asked) return { kind: 'ask', terminal: agentView(terminal) }
    this.setName(terminal, call.name, 'agent')
    return { kind: 'terminal', terminal: agentView(terminal) }
  }

  /** The user names a tab from any window or device; an empty name goes back to its title. */
  rename(id: string, name: string): TerminalInfo {
    const terminal = this.get(id)
    this.setName(terminal, name, 'user')
    return this.view(terminal)
  }

  private setName(terminal: Terminal, given: string, by: 'user' | 'agent'): void {
    const named = terminalName(given)
    if ('problem' in named) throw new TerminalError('invalid_params', named.problem)
    const { info } = terminal
    const namedBy = named.name === null ? null : by
    if (info.name === named.name && info.namedBy === namedBy) return
    info.name = named.name
    info.namedBy = namedBy
    this.options.sink.info(this.view(terminal))
  }

  /** Marks a terminal of the user's while a card asks whether the agent may use it. */
  private asking(call: Extract<TerminalCall, { kind: 'asking' }>): AgentTerminal {
    const terminal = this.terminals.get(call.terminalId)
    if (!terminal || sessionOf(terminal) !== call.sessionId) {
      throw new TerminalError('not_found', t('terminal.noSuchTerminal', { id: call.terminalId }))
    }
    const { info } = terminal
    if (info.owner === null && !!info.agentAsks !== call.asking) {
      if (call.asking) info.agentAsks = true
      else delete info.agentAsks
      this.options.sink.info(this.view(terminal))
    }
    return agentView(terminal)
  }

  /** 串行调度会创建新终端的 terminal_run，防止并发调用同时绕过会话/全局上限；显式复用已有终端不阻塞队列。 */
  private agentRun(call: Extract<TerminalCall, { kind: 'run' }>): Promise<TerminalCallAnswer> {
    if (call.command.length === 0 || AGENT_CONTROL.test(call.command)) {
      return Promise.resolve(
        failure('failed', 'The command must be one line without control characters'),
      )
    }
    const named = terminalName(call.name ?? '')
    if ('problem' in named) return Promise.resolve(failure('failed', named.problem))
    if (call.terminalId) {
      return this.agentRunInExisting(call, call.terminalId, named.name)
    }
    const run = this.agentRunTail.then(() => this.runAgentCommand(call, named.name))
    this.agentRunTail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async runAgentCommand(
    call: Extract<TerminalCall, { kind: 'run' }>,
    name: string | null,
  ): Promise<TerminalCallAnswer> {
    const project = await this.options.projects.match(call.folder)
    if (!project) {
      throw new TerminalError('restricted', t('terminal.unknownProject'))
    }

    const maxSession = this.options.maxSessionAgentTerminals ?? MAX_SESSION_AGENT_TERMINALS
    const maxTotal = this.options.maxTotalAgentTerminals ?? MAX_TOTAL_AGENT_TERMINALS
    const sessionAgents = this.agentTerminals(call.sessionId)
    const allAgents = this.agentTerminals()

    // 仅在会话已有 Agent 终端或全局达到上限时按需采样 Windows 进程表，平时零额外开销。
    let winProcesses =
      this.options.platform === 'win32' &&
      this.options.windowsProcesses &&
      (sessionAgents.length > 0 || allAgents.length >= maxTotal)
        ? await Promise.resolve(this.options.windowsProcesses()).catch(() => null)
        : undefined

    // 顺手释放同会话内已经跑完命令回到提示符的旧 Agent 终端接管态，避免整排挂着运行动效。
    for (const candidate of sessionAgents) {
      if (this.isTerminalIdle(candidate, winProcesses, { forReuse: false })) {
        this.releaseIdleAgentControl(candidate)
      }
    }

    // 1. Prefer reusing an idle, non-user-named agent terminal in the same session and cwd:
    //    tier 1 = exact name match (most recently used first);
    //    tier 2 = any other idle agent terminal in the same cwd (most recently used first).
    const idleCandidates = sessionAgents
      .filter(
        (candidate) =>
          candidate.cwd === project.cwd &&
          candidate.info.namedBy !== 'user' &&
          this.isTerminalIdle(candidate, winProcesses, { forReuse: true }),
      )
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    const exactMatch = idleCandidates.find((candidate) =>
      name === null ? candidate.info.name === null : candidate.info.name === name,
    )
    const reusable = exactMatch ?? idleCandidates[0]
    if (reusable) {
      const reused = await this.runInTerminal(reusable, call.command, name, {
        clearAgentNameWhenUnnamed: true,
      })
      if (reused.answer) return reused.answer
      if (reused.processes !== undefined) winProcesses = reused.processes
    }

    // 2. 新建前检查单会话 Agent 终端上限：优先按 LRU 回收已退出或空闲的 Agent 终端。
    const liveSessionAgents = this.agentTerminals(call.sessionId)
    if (liveSessionAgents.length >= maxSession) {
      const evicted = this.evictIdleAgentTerminals(
        liveSessionAgents,
        liveSessionAgents.length - maxSession + 1,
        winProcesses,
        call.sessionId,
      )
      if (liveSessionAgents.length - evicted >= maxSession) {
        return failure(
          'failed',
          `This session already has ${maxSession} active agent terminals. Reuse an existing terminal with terminalId or close an unneeded one with terminal_stop (close: true) first.`,
        )
      }
    }

    // 3. 检查全局 Agent 终端上限：优先回收其他会话的空闲/已退出 Agent 终端，再考虑当前会话。
    const liveAllAgents = this.agentTerminals()
    if (liveAllAgents.length >= maxTotal) {
      const evicted = this.evictIdleAgentTerminals(
        liveAllAgents,
        liveAllAgents.length - maxTotal + 1,
        winProcesses,
        call.sessionId,
      )
      if (liveAllAgents.length - evicted >= maxTotal) {
        return failure(
          'failed',
          `Kettu already has ${maxTotal} active agent terminals across sessions. Close an unneeded terminal with terminal_stop (close: true) before opening another.`,
        )
      }
    }

    const info = await this.open(
      {
        projectPath: call.folder,
        sessionId: call.sessionId,
        cols: 100,
        rows: 24,
        command: { text: call.command, run: true },
      },
      null,
      { agentId: call.agentId, sessionId: call.sessionId },
      { name, title: typedTitle(call.command) },
    )
    // A new terminal is the turn's from the start, so the user's first keys are held back too.
    const end = await this.controls.begin(info.id, { deadline: this.now() + CONTROL_WAIT_MS })
    end()
    return { result: { kind: 'terminal', terminal: agentView(this.get(info.id)) } }
  }

  private failVerified(id: string, kind: lineInput.VerifiedErrorKind, msg?: string): TerminalError {
    if (kind === 'gone') return new TerminalError('not_found', t('terminal.noSuchTerminal', { id }))
    const text = msg ?? t(kind === 'restarted' ? 'terminal.restarted' : 'terminal.shellExited')
    return new TerminalError('internal', text)
  }

  /** 在调用方显式指定的已有空闲终端中执行命令，保持权限与接管等待语义一致。 */
  private agentRunInExisting(
    call: Extract<TerminalCall, { kind: 'run' }>,
    terminalId: string,
    name: string | null,
  ): Promise<TerminalCallAnswer> {
    return lineInput.runAgentInExisting(call, terminalId, {
      ...this.options,
      owned: () => this.owned(call.sessionId, terminalId),
      isLive: (live) => this.terminals.get(terminalId) === live,
      refreshInfo: (live) => this.refreshInfo(live),
      controlKind: () => this.controls.state(terminalId).kind,
      fail: (kind, message) => this.failVerified(terminalId, kind, message),
      failure,
      agentAct: (act) => this.agentAct({ ...call, terminalId }, act),
      execute: (live) => this.executeInExistingTerminal(live, call.command, name),
    })
  }

  /** Runs a new command in an idle agent terminal and re-enters turn control. */
  private runInTerminal(
    terminal: Terminal,
    command: string,
    name: string | null,
    options: { clearAgentNameWhenUnnamed?: boolean } = {},
  ): Promise<{ answer: TerminalCallAnswer | null; processes?: readonly WindowsProcess[] | null }> {
    const id = terminal.info.id
    return lineInput.runReusedTerminal(id, {
      ...this.options,
      begin: () => this.controls.begin(id, { deadline: this.now() + CONTROL_WAIT_MS }),
      getTarget: () => (this.terminals.get(id) === terminal ? terminal : null),
      refreshInfo: (live) => this.refreshInfo(live),
      controlKind: () => this.controls.state(id).kind,
      failure,
      execute: (live) => this.executeInExistingTerminal(live, command, name, options),
    })
  }

  private executeInExistingTerminal(
    terminal: Terminal,
    command: string,
    name: string | null,
    options: { clearAgentNameWhenUnnamed?: boolean } = {},
  ): Extract<TerminalCallAnswer, { result: unknown }>['result'] {
    if (!terminal.pty || terminal.info.exitCode !== null) {
      throw new TerminalError('internal', t('terminal.shellExited'))
    }
    if (terminal.lineInput.hasUnsubmitted) {
      throw new TerminalError('internal', lineInput.unsubmittedInputMessage(terminal.info.id))
    }
    const now = this.now()
    terminal.lastUsedAt = now
    terminal.commandSource = 'agent'
    terminal.commandTypedAt = now
    terminal.commandCompleted = false
    terminal.lastPasswordCheckKey = null
    terminal.info.title = typedTitle(command)
    if (terminal.info.namedBy !== 'user') {
      if (name !== null) {
        terminal.info.name = name
        terminal.info.namedBy = 'agent'
      } else if (options.clearAgentNameWhenUnnamed) {
        terminal.info.name = null
        terminal.info.namedBy = null
      }
    }
    this.noteWindowsInput(terminal, `${command}\r`, false)
    terminal.pty!.write(`${command}\r`)
    this.options.sink.info(this.view(terminal))
    return { kind: 'terminal', terminal: agentView(terminal), reused: true }
  }

  /** 是否是由 Agent 工具直接打开的终端（不含用户自开终端及回复代码块运行终端）。 */
  private isAgentOwned(terminal: Terminal): boolean {
    return terminal.info.owner !== null && !terminal.info.owner.fromReply
  }

  /** 返回指定会话或全局范围内所有由 Agent 工具打开的终端。 */
  private agentTerminals(sessionId?: string): Terminal[] {
    const out: Terminal[] = []
    for (const terminal of this.terminals.values()) {
      if (!this.isAgentOwned(terminal)) continue
      if (sessionId !== undefined && sessionOf(terminal) !== sessionId) continue
      out.push(terminal)
    }
    return out
  }

  /** 判断终端是否处于空闲（可安全自动复用或超限回收），绝不干扰运行中、等待中或用户接管的终端。 */
  private isTerminalIdle(
    terminal: Terminal,
    winProcesses: readonly WindowsProcess[] | null | undefined,
    options: { forReuse: boolean },
  ): boolean {
    if (terminal.command !== null || terminal.info.waiting !== null || terminal.waiters > 0) {
      return false
    }
    const control = this.controls.state(terminal.info.id)
    if (
      control.kind === 'you' ||
      control.kind === 'asks' ||
      (control.kind === 'agent' && control.acting)
    ) {
      return false
    }
    if (terminal.info.exitCode !== null || !terminal.pty) {
      return !options.forReuse
    }
    const now = this.now()
    const quietLongEnough =
      terminal.commandTypedAt !== null &&
      now - terminal.commandTypedAt >= IDLE_AFTER_MS &&
      now - terminal.lastOutputAt >= IDLE_AFTER_MS

    if (this.options.platform !== 'win32') {
      this.refreshInfo(terminal)
      if (terminal.info.busy || terminal.lineInput.hasUnsubmitted) return false
      return terminal.commandCompleted || quietLongEnough
    }
    if (winProcesses) {
      // Closing the terminal ends what runs behind its prompt too, so only a reuse ignores that.
      const background = options.forReuse ? terminal.windowsBackground : undefined
      if (hasRunningChildProcess(terminal.pty.pid, winProcesses, background)) return false
      if (terminal.info.busy) terminal.lineInput.noteIdle()
      if (terminal.lineInput.hasUnsubmitted) return false
      return (
        terminal.commandCompleted ||
        (terminal.commandTypedAt !== null && now - terminal.commandTypedAt >= IDLE_AFTER_MS)
      )
    }
    if (terminal.lineInput.hasUnsubmitted) return false
    // Windows 下缺少进程快照时严禁盲目自动复用，仅在超限回收且已持续静默时保守放行。
    if (options.forReuse) return false
    return !terminal.info.busy && quietLongEnough
  }

  /** 按“非当前会话 > 已退出 > 已确认空闲 > 最久未使用”优先级回收至多 `needed` 个空闲 Agent 终端。 */
  private evictIdleAgentTerminals(
    candidates: readonly Terminal[],
    needed: number,
    winProcesses: readonly WindowsProcess[] | null | undefined,
    preferKeepSessionId: string,
  ): number {
    if (needed <= 0) return 0
    const victims = candidates
      .filter((terminal) => this.isTerminalIdle(terminal, winProcesses, { forReuse: false }))
      .sort((a, b) => {
        const aOther = sessionOf(a) !== preferKeepSessionId ? 0 : 1
        const bOther = sessionOf(b) !== preferKeepSessionId ? 0 : 1
        if (aOther !== bOther) return aOther - bOther
        const aExited = a.info.exitCode !== null ? 0 : 1
        const bExited = b.info.exitCode !== null ? 0 : 1
        if (aExited !== bExited) return aExited - bExited
        const aDone = a.commandCompleted ? 0 : 1
        const bDone = b.commandCompleted ? 0 : 1
        if (aDone !== bDone) return aDone - bDone
        return a.lastUsedAt - b.lastUsedAt
      })
    let evicted = 0
    for (const victim of victims) {
      if (evicted >= needed) break
      if (!this.terminals.has(victim.info.id)) continue
      this.kill(victim.info.id)
      evicted += 1
    }
    return evicted
  }

  /** 当 Agent 终端命令已结束且当前无用户接管/无进行中工具调用时，释放其橙色接管态。 */
  private releaseIdleAgentControl(terminal: Terminal): boolean {
    if (!this.isAgentOwned(terminal)) return false
    if (terminal.info.waiting !== null || terminal.command !== null) return false
    const control = this.controls.state(terminal.info.id)
    if (control.kind !== 'agent' || control.acting) return false
    this.controls.turnEnded(terminal.info.id)
    return true
  }

  /**
   * The user's Run on a code block of the agent's reply: the terminal is the agent's, for its tools
   * to follow, but no turn uses it, so the user's keys go in. A block of several lines goes in as
   * one, so a prompt on the way cannot read the lines after it as its answer.
   */
  private async replyRun(
    call: Extract<TerminalCall, { kind: 'reply' }>,
  ): Promise<TerminalCallAnswer> {
    const problem = replyCommandProblem(call.command)
    if (problem) {
      const why = t(`terminal.blockProblem.${problem}`)
      return failure('failed', t('terminal.blockCannotRun', { problem: why }))
    }
    const command = call.command.replace(/\r?\n$/, '')
    const info = await this.open(
      {
        projectPath: call.folder,
        sessionId: call.sessionId,
        cols: 100,
        rows: 24,
        command: { text: command, run: true },
      },
      null,
      { agentId: call.agentId, sessionId: call.sessionId, fromReply: true },
      { title: typedTitle(command) },
    )
    return this.blockTyped(info.id)
  }

  /**
   * 用户一键执行已持久化的项目脚本：打开属于用户自身的普通终端标签（`owner: null`），
   * 不附带 Agent 接管态，标签显示脚本名，多行命令作为一个整体执行。
   */
  private async scriptRun(
    call: Extract<TerminalCall, { kind: 'script' }>,
  ): Promise<TerminalCallAnswer> {
    const problem = projectScriptCommandProblem(call.command)
    if (problem) {
      const why = t(`terminal.blockProblem.${problem}`)
      return failure('failed', t('terminal.blockCannotRun', { problem: why }))
    }
    const command = call.command.replace(/\r?\n$/, '')
    const rawName = call.name.trim().slice(0, MAX_TERMINAL_NAME)
    const checkedName = terminalName(rawName)
    const tabName = 'problem' in checkedName ? null : checkedName.name
    const info = await this.open(
      {
        projectPath: call.folder,
        sessionId: call.sessionId,
        cols: 100,
        rows: 24,
        command: { text: command, run: true },
      },
      null,
      null,
      {
        name: tabName,
        namedBy: tabName ? 'user' : null,
        title: typedTitle(command),
        autoRun: true,
      },
    )
    return this.blockTyped(info.id)
  }

  /** Answers a run once its command is typed, or held back because the shell asks something. */
  private async blockTyped(id: string): Promise<TerminalCallAnswer> {
    const terminal = this.get(id)
    const typed = terminal.command
      ? await new Promise<boolean | 'superseded'>((resolve) => (terminal.typed = resolve))
      : terminal.pty !== null
    if (typed === 'superseded') return failure('stopped', t('terminal.restarted'))
    if (!typed) {
      this.kill(id)
      const { shell, exitCode } = terminal.info
      const why = exitCode === null ? 'terminal.noMultiline' : 'terminal.shellExited'
      return failure('failed', t(why, { shell }))
    }
    return { result: { kind: 'terminal', terminal: agentView(this.get(id)) } }
  }

  /**
   * Waits on a terminal the session reaches until its command ends, it waits for a password or its
   * output stays quiet, at most TERMINAL_WAIT_MS, and answers its output then and why.
   */
  private async agentWait(
    call: Extract<TerminalCall, { kind: 'wait' }>,
  ): Promise<TerminalCallAnswer> {
    let started = this.now()
    const deadline = started + TERMINAL_WAIT_MS
    let sawBusy = false
    let wasHeld = false
    let reason: TerminalWaitReason
    let tracked: Terminal | null = null
    try {
      for (;;) {
        const terminal = this.owned(call.sessionId, call.terminalId)
        if (tracked !== terminal) {
          if (tracked) tracked.waiters = Math.max(0, tracked.waiters - 1)
          tracked = terminal
          tracked.waiters += 1
          this.scheduleWindowsCommands()
        }
        const now = this.now()
        terminal.lastUsedAt = now
        const { info } = terminal
        // Without Windows' process table, a command's end shows there only as quiet.
        const knowsBusy = this.options.platform !== 'win32' || !!this.options.windowsProcesses
        const busy = runsCommand(terminal)
        sawBusy ||= busy
        if (this.controls.state(terminal.info.id).kind === 'you') {
          wasHeld = true
          if (now >= deadline) {
            return {
              result: {
                kind: 'held',
                ...(info.waiting === 'password' ? { waiting: 'password' as const } : {}),
              },
            }
          }
          await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS))
          continue
        }
        if (wasHeld) {
          wasHeld = false
          started = now
        }
        if (info.exitCode !== null) reason = 'exited'
        else if (info.waiting === 'password') reason = 'password'
        else if (knowsBusy && sawBusy && !busy) reason = 'ended'
        else if (
          knowsBusy &&
          !sawBusy &&
          !terminal.command &&
          now - started >= IDLE_AFTER_MS &&
          now - terminal.lastOutputAt >= IDLE_AFTER_MS
        ) {
          reason = 'idle'
        } else if (
          now - started >= TERMINAL_QUIET_MS &&
          now - terminal.lastOutputAt >= TERMINAL_QUIET_MS
        ) {
          reason = 'quiet'
        } else if (now >= deadline) reason = 'timeout'
        else {
          await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS))
          continue
        }
        if (reason === 'password') {
          terminal.commandSource = 'agent'
          if (info.waiting === 'password' && info.waitingSource !== 'agent') {
            info.waitingSource = 'agent'
            this.options.sink.info(this.view(terminal))
          }
        }
        if (reason === 'ended' || reason === 'idle') {
          terminal.commandCompleted = true
          this.releaseIdleAgentControl(terminal)
        }
        const output = this.agentOutput(terminal, call.lines)
        return { result: { kind: 'output', terminal: agentView(terminal), output, reason } }
      }
    } finally {
      if (tracked) tracked.waiters = Math.max(0, tracked.waiters - 1)
    }
  }

  private endsWithPasswordPrompt(terminal: Terminal): boolean {
    const line = plainTail(terminal.tail.slice(terminal.tail.lastIndexOf('\n') + 1), 1)
    return line.length > 0 && looksLikePasswordPrompt(line)
  }

  /** Plain text returned to `terminal_read` / `terminal_wait`, scrubbed of takeover/password secrets. */
  private agentOutput(terminal: Terminal, lines: number): string {
    this.flush(terminal)
    const { append, preview } = terminal.sensitive.drainOrPreviewStaged(this.now())
    if (append.length > 0) terminal.agentReplay.append(append)
    const snapshot = terminal.agentReplay.snapshot()
    const raw = preview.length > 0 ? snapshot + preview : snapshot
    return terminal.sensitive.sanitizePlainOutput(plainTail(raw, lines))
  }

  /**
   * Acts on an agent's own terminal once the user does not hold it, or answers `held`; while its
   * program waits for a password the user types, the call waits too, or answers `password`, unless
   * the user lets agents type passwords.
   */
  private async agentAct(
    call: {
      kind: 'input' | 'stop' | 'run'
      sessionId: string
      terminalId: string
      readOnly?: boolean
      passwords?: boolean
    },
    act: (
      terminal: Terminal,
    ) =>
      | Extract<TerminalCallAnswer, { result: unknown }>['result']
      | Promise<Extract<TerminalCallAnswer, { result: unknown }>['result']>,
  ): Promise<TerminalCallAnswer> {
    const { sessionId, terminalId: id } = call
    if (call.readOnly && this.owned(sessionId, id).info.owner === null) {
      return failure(
        'not_allowed',
        "The session plans, so it may only read the user's terminal, not type into or stop it",
      )
    }
    const deadline = this.now() + CONTROL_WAIT_MS
    while (!call.passwords && this.terminals.get(id)?.info.waiting === 'password') {
      if (this.now() >= deadline) return { result: { kind: 'password' } }
      await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS))
    }
    this.owned(sessionId, id)
    let end: (() => void) | undefined
    try {
      end = await this.controls.begin(id, { deadline })
      return { result: await act(this.owned(sessionId, id)) }
    } catch (error) {
      if (!(error instanceof ControlWait)) throw error
      if (error.reason === 'held' || error.reason === 'asking') {
        return {
          result: {
            kind: 'held',
            ...(this.terminals.get(id)?.info.waiting === 'password'
              ? { waiting: 'password' as const }
              : {}),
          },
        }
      }
      return failure('stopped', 'The turn ended before the user handed the terminal back')
    } finally {
      end?.()
    }
  }

  /**
   * A terminal `sessionId`'s agent may use: one it started, or one of its session the user allowed
   * it. One of its session's the user has not allowed yet throws AskFirst; any other reads as
   * missing.
   */
  private owned(sessionId: string, id: string): Terminal {
    const terminal = this.terminals.get(id)
    if (!terminal || sessionOf(terminal) !== sessionId) {
      throw new TerminalError('not_found', t('terminal.noSuchTerminal', { id }))
    }
    if (terminal.info.owner === null && !terminal.info.agentAllowed) throw new AskFirst(terminal)
    return terminal
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private get tracksWindowsCommands(): boolean {
    return this.options.platform === 'win32' && !!this.options.windowsProcesses
  }

  /** The terminal's info as clients see it, with who uses it now. */
  private view(terminal: Terminal): TerminalInfo {
    const info: TerminalInfo = {
      ...terminal.info,
      control: this.controls.state(terminal.info.id),
    }
    if (isWindowsCommandPending(terminal, this.tracksWindowsCommands)) info.commandPending = true
    if (terminal.commandCompleted && terminal.command === null && !terminal.info.busy) {
      info.commandCompleted = true
    }
    return info
  }

  resize(id: string, cols: number, rows: number): void {
    const terminal = this.get(id)
    if (terminal.cols === cols && terminal.rows === rows) return
    terminal.cols = cols
    terminal.rows = rows
    if (this.options.platform === 'win32') {
      terminal.lastResizeAt = this.now()
    }
    terminal.pty?.resize(cols, rows)
  }

  ack(port: string, id: string, chars: number): void {
    const terminal = this.get(id)
    if (!this.isDevice(port)) {
      this.applyFlow(terminal, terminal.flow.ack(port, chars))
      return
    }
    // Output still batched is not in the replay; it reaches the port as data once flushed.
    if (terminal.devices.ack(port, chars) && terminal.ports.has(port)) {
      this.options.sink.replay(id, port, terminal.replay.snapshot())
    }
  }

  kill(id: string): void {
    const terminal = this.get(id)
    terminal.closed = true
    if (terminal.orphanTimer) clearTimeout(terminal.orphanTimer)
    terminal.command = null
    this.stopWindowsBusyWatch(terminal)
    this.stopPty(terminal)
    terminal.sensitive.reset()
    this.terminals.delete(id)
    this.options.onCountChange?.(this.terminals.size)
    this.controls.forget(id)
    this.options.sink.removed(id)
  }

  async restart(id: string): Promise<TerminalInfo> {
    const terminal = this.get(id)
    const run = async (): Promise<TerminalInfo> => {
      this.ensureOpen(terminal)
      terminal.command = null
      this.stopTyping(terminal, true)
      const shell = await this.resolveShellSpec()
      this.ensureOpen(terminal)
      const spawnPty = await this.loadPty()
      this.ensureOpen(terminal)
      const previousExitCode = terminal.info.exitCode
      this.stopWindowsBusyWatch(terminal)
      this.stopPty(terminal)
      let pty: PtyProcess
      try {
        pty = this.spawnPtyProcess(terminal, spawnPty, shell, false)
      } catch (error) {
        if (previousExitCode === null) {
          terminal.command = null
          terminal.info.exitCode = 1
          terminal.info.busy = false
          terminal.info.waiting = null
          terminal.info.waitingSource = null
          terminal.commandSource = 'user'
          terminal.info.title = terminal.shell.name
          terminal.lastResizeAt = null
          terminal.commandCompleted = true
          if (this.controls.state(id).kind !== 'idle') {
            this.controls.turnEnded(id)
          } else {
            this.options.sink.info(this.view(terminal))
          }
        }
        throw error
      }
      if (this.disposed || terminal.closed || this.terminals.get(id) !== terminal) {
        this.teardownPty(pty)
        throw new TerminalError('not_found', t('terminal.terminalGone', { id }))
      }
      terminal.shell = shell
      // The name the user or the agent gave the tab stays; the new shell has run nothing yet.
      Object.assign(terminal.info, {
        shell: shell.name,
        title: shell.name,
        busy: false,
        exitCode: null,
        owner: null,
        agentAllowed: false,
        waiting: null,
        waitingSource: null,
        localUrl: null,
      })
      delete terminal.info.agentAsks
      delete terminal.info.commandHeld
      // The new shell is the user's: no agent started it, and the user allowed none to use it yet.
      this.controls.forget(id)
      terminal.command = null
      terminal.agentCommand = false
      terminal.commandSource = 'user'
      terminal.autoRun = false
      terminal.authCommand = false
      terminal.shellProcess = null
      terminal.program = null
      terminal.commandTypedAt = null
      terminal.commandCompleted = false
      terminal.lastUsedAt = this.now()
      terminal.lastFlushAt = 0
      terminal.lastResizeAt = null
      terminal.lastPasswordCheckKey = null
      terminal.scanner.reset()
      terminal.dsr.reset()
      terminal.headlessReplied = false
      terminal.lineInput.reset()
      terminal.ttyModeProbe = null
      terminal.sensitive.reset()
      terminal.agentReplay = new ReplayBuffer()
      terminal.flow = new FlowControl()
      terminal.devices = new DeviceFlow()
      this.attachPty(terminal, pty)
      this.options.sink.info(this.view(terminal))
      return this.view(terminal)
    }
    const next = terminal.restartChain.then(run, run)
    terminal.restartChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** A port went away: it no longer receives data or holds back a paused pty. */
  detach(port: string): void {
    const pending = this.pendingCreates.get(port)
    if (pending) {
      for (const entry of pending) {
        entry.detached = true
        if (entry.terminal) this.removePortFromTerminal(entry.terminal, port)
      }
      this.pendingCreates.delete(port)
    }
    for (const terminal of this.terminals.values()) {
      this.removePortFromTerminal(terminal, port)
    }
  }

  /** Terminals with a command or background child process running, for quit/restart confirmation. */
  async busy(options?: { excludePids?: readonly number[] }): Promise<BusyTerminal[]> {
    const live = [...this.terminals.values()].filter((terminal) => terminal.pty)
    if (live.length === 0) return []
    if (this.options.platform !== 'win32') {
      for (const terminal of live) this.refreshInfo(terminal)
      const processes = this.options.unixProcesses
        ? await Promise.resolve(this.options.unixProcesses()).catch(() => null)
        : null
      return collectUnixBusyTerminals(
        live
          .filter((terminal) => terminal.pty && this.terminals.has(terminal.info.id))
          .map((terminal) => ({
            id: terminal.info.id,
            projectPath: terminal.info.projectPath,
            title: terminal.info.title,
            busy: terminal.info.busy,
            shellPid: terminal.pty!.pid,
          })),
        processes,
        options?.excludePids,
      )
    }
    const processes = await Promise.resolve(this.options.windowsProcesses?.()).catch(() => null)
    return live
      .filter((terminal) => {
        if (!terminal.pty || !this.terminals.has(terminal.info.id)) return false
        // If enumeration fails, fall back to known busy state rather than falsely treating an
        // idle shell at its prompt as busy (matching macOS and Linux semantics).
        return processes ? hasRunningChildProcess(terminal.pty.pid, processes) : terminal.info.busy
      })
      .map(({ info }) => ({ id: info.id, projectPath: info.projectPath, title: info.title }))
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    if (this.windowsBusyTimer) {
      clearTimeout(this.windowsBusyTimer)
      this.windowsBusyTimer = null
    }
    if (this.windowsCommandTimer) clearTimeout(this.windowsCommandTimer)
    this.windowsCommandTimer = null
    for (const entries of this.pendingCreates.values()) {
      for (const entry of entries) entry.detached = true
    }
    this.pendingCreates.clear()
    for (const terminal of this.opening) {
      terminal.closed = true
      terminal.watchWindowsBusy = false
      terminal.sensitive.reset()
      this.stopPty(terminal)
    }
    this.opening.clear()
    for (const terminal of this.terminals.values()) {
      terminal.closed = true
      terminal.watchWindowsBusy = false
      terminal.sensitive.reset()
      this.stopPty(terminal)
    }
    this.terminals.clear()
    this.options.onCountChange?.(0)
    this.disposePromise = Promise.all([
      this.awaitPendingTeardowns(),
      this.blockFiles.removeAll(),
    ]).then(() => undefined)
    return this.disposePromise
  }

  private isPortAlive(port: string, pending: PendingCreate | null): boolean {
    if (pending?.detached) return false
    return this.options.isPortOpen ? this.options.isPortOpen(port) : true
  }

  private removePortFromTerminal(terminal: Terminal, port: string): void {
    if (!terminal.ports.delete(port)) return
    this.watchOrphan(terminal)
    terminal.devices.removePort(port)
    this.applyFlow(terminal, terminal.flow.removePort(port))
  }

  /** Counts down to ending a home folder sign-in while no port shows it. */
  private watchOrphan(terminal: Terminal): void {
    if (terminal.orphanTimer) clearTimeout(terminal.orphanTimer)
    terminal.orphanTimer = null
    if (!terminal.info.signIn || terminal.closed || terminal.ports.size > 0) return
    terminal.orphanTimer = setTimeout(() => {
      if (this.terminals.get(terminal.info.id) === terminal) this.kill(terminal.info.id)
    }, SIGN_IN_ORPHAN_MS)
    terminal.orphanTimer.unref?.()
  }

  private isDevice(port: string): boolean {
    return this.options.isDevicePort?.(port) ?? false
  }

  private get(id: string): Terminal {
    const terminal = this.terminals.get(id)
    if (!terminal) throw new TerminalError('not_found', t('terminal.terminalGone', { id }))
    return terminal
  }

  private loadPty(): Promise<PtySpawn> {
    this.spawnPty ??= this.options.loadPty().catch((error: unknown) => {
      this.spawnPty = null
      const reason = (error as Error).message
      throw new TerminalError(
        'internal',
        t('terminal.unavailable', { reason }),
        tEnglish('terminal.unavailable', { reason }),
      )
    })
    return this.spawnPty
  }

  private ensureOpen(terminal: Terminal): void {
    if (this.disposed || terminal.closed || this.terminals.get(terminal.info.id) !== terminal) {
      throw new TerminalError('not_found', t('terminal.terminalGone', { id: terminal.info.id }))
    }
  }

  private spawnPtyProcess(
    terminal: Terminal,
    spawnPty: PtySpawn,
    shell: ShellSpec,
    authCommand: boolean,
  ): PtyProcess {
    try {
      const baseEnv = shellEnvironment(
        this.options.env,
        this.options.platform,
        this.options.appVersion,
      )
      if (shell.env) {
        for (const [key, value] of Object.entries(shell.env)) {
          if (readEnv(baseEnv, key, this.options.platform) === undefined) {
            baseEnv[key] = value
          }
        }
      }
      const shellEnv = terminal.command ? { ...NO_UPDATE_QUESTION, ...baseEnv } : baseEnv
      const env = authCommand
        ? applyTerminalProxy(shellEnv, this.proxy, this.options.platform)
        : shellEnv
      return spawnPty(shell.file, shell.args, {
        name: 'xterm-256color',
        cols: terminal.cols,
        rows: terminal.rows,
        cwd: terminal.cwd,
        env,
      })
    } catch (error) {
      const params = { shell: shell.file, reason: (error as Error).message }
      throw new TerminalError(
        'internal',
        t('terminal.startFailed', params),
        tEnglish('terminal.startFailed', params),
      )
    }
  }

  private attachPty(terminal: Terminal, pty: PtyProcess): void {
    if (terminal.pty) this.stopPty(terminal)
    const generation = ++terminal.generation
    terminal.pty = pty
    pty.onData((data) => {
      if (terminal.generation === generation) this.receive(terminal, data)
    })
    pty.onExit(({ exitCode, signal }) => {
      if (terminal.generation === generation) this.exited(terminal, exitCode, signal)
    })
    if (terminal.command) {
      terminal.shellStartedAt = this.now()
      terminal.heldLine = null
      terminal.readyLimit = setTimeout(() => {
        terminal.readyLimit = null
        void this.typeWhenReady(terminal)
      }, READY_LIMIT_MS)
    }
  }

  private async spawn(terminal: Terminal): Promise<void> {
    const spawnPty = await this.loadPty()
    if (this.disposed || terminal.closed) {
      throw new TerminalError('not_found', t('terminal.terminalGone', { id: terminal.info.id }))
    }
    const pty = this.spawnPtyProcess(terminal, spawnPty, terminal.shell, terminal.authCommand)
    if (this.disposed || terminal.closed) {
      this.teardownPty(pty)
      throw new TerminalError('not_found', t('terminal.terminalGone', { id: terminal.info.id }))
    }
    this.attachPty(terminal, pty)
  }

  private receive(terminal: Terminal, data: string): void {
    // The first output comes from the shell once it runs, before anything typed can start a
    // command; the name in the foreground then is the shell's own (bash when /bin/sh is bash).
    if (terminal.shellProcess === null && this.options.platform !== 'win32') {
      terminal.shellProcess = lineInput.foregroundName(terminal.pty) ?? ''
    }
    terminal.pending += data
    if (terminal.batchTimer !== null) return
    const elapsed = this.now() - terminal.lastFlushAt
    if (elapsed >= TERMINAL_FLOW.batchMs) {
      // Flush immediately after an idle gap so keystroke echo has zero batching latency;
      // continuous bursts arriving within the window coalesce into a single flush.
      this.flush(terminal)
    } else {
      terminal.batchTimer = setTimeout(
        () => this.flush(terminal),
        Math.max(1, TERMINAL_FLOW.batchMs - elapsed),
      )
    }
  }

  private flush(terminal: Terminal, excludePort?: string): void {
    if (terminal.batchTimer) clearTimeout(terminal.batchTimer)
    terminal.batchTimer = null
    const data = terminal.pending
    if (data.length === 0) return
    terminal.pending = ''
    terminal.lastFlushAt = this.now()
    terminal.replay.append(data)
    const safeForAgent = terminal.sensitive.ingestOutput(data, terminal.lastFlushAt)
    if (safeForAgent.length > 0) terminal.agentReplay.append(safeForAgent)
    const prevUrl = terminal.scanner.localUrl
    lineInput.scanTerminalOutput(terminal, data)
    if (terminal.scanner.localUrl !== prevUrl) {
      terminal.info.localUrl = terminal.scanner.localUrl
      this.options.sink.info(this.view(terminal))
    }
    const dsrReplies = terminal.dsr.scan(data, terminal.rows, terminal.cols)
    if (
      dsrReplies.length > 0 &&
      terminal.ports.size === 0 &&
      terminal.pty &&
      terminal.info.exitCode === null
    ) {
      // 无前端 xterm 附着（headless 或已分离）时由 terminal-host 拦截并应答 DSR，防止交互式 CLI 永久阻塞。
      try {
        terminal.pty.write(dsrReplies.join(''))
        terminal.headlessReplied = true
      } catch {
        // PTY 并发关闭时安全忽略。
      }
    }
    this.outputArrived(terminal, data)
    if (terminal.ports.size > 0) {
      const windows: string[] = []
      const devices: string[] = []
      for (const port of terminal.ports) {
        if (port === excludePort) continue
        ;(this.isDevice(port) ? devices : windows).push(port)
      }
      const receiving = [...windows, ...terminal.devices.sent(devices, data.length)]
      if (receiving.length > 0) this.options.sink.data(terminal.info.id, data, receiving)
      this.applyFlow(terminal, terminal.flow.sent(windows, data.length))
    }
    terminal.titleTimer ??= setTimeout(() => {
      terminal.titleTimer = null
      this.refreshInfo(terminal)
    }, TITLE_CHECK_MS)
    if (terminal.command) {
      if (terminal.readyTimer) clearTimeout(terminal.readyTimer)
      terminal.readyTimer = setTimeout(() => void this.typeWhenReady(terminal), READY_QUIET_MS)
    }
  }

  private isInWindowsResizeWindow(terminal: Terminal): boolean {
    return (
      this.options.platform === 'win32' &&
      terminal.lastResizeAt !== null &&
      this.now() - terminal.lastResizeAt < WINDOWS_RESIZE_REDRAW_MS
    )
  }

  private clearPasswordWaiting(terminal: Terminal, resetResizeGuard = false): void {
    if (resetResizeGuard) terminal.lastResizeAt = null
    if (terminal.info.waiting !== 'password') return
    if (terminal.quietTimer) {
      clearTimeout(terminal.quietTimer)
      terminal.quietTimer = null
    }
    terminal.quietSeq++
    terminal.info.waiting = null
    terminal.info.waitingSource = null
    this.options.sink.info(this.view(terminal))
  }

  /** New output answers any password prompt; once it stops, asks whether another waits. */
  private outputArrived(terminal: Terminal, data: string): void {
    const inResizeRedraw = this.isInWindowsResizeWindow(terminal)
    // Pure-blank or escape-only ConPTY resize padding should not push the active prompt out of tail.
    if (!inResizeRedraw || plainTail(data, 1) !== '') {
      terminal.tail = (terminal.tail + data).slice(-TAIL_CHARS)
    }
    terminal.lastOutputAt = this.now()
    if (terminal.windowsCommand) {
      terminal.windowsCommand.output(data)
      this.scheduleWindowsCommands()
    }
    terminal.quietSeq++
    if (terminal.scanner.alternateScreen) {
      this.clearPasswordWaiting(terminal, true)
    } else if (terminal.info.waiting !== null) {
      // During a Windows ConPTY post-resize redraw burst, defer clearing until output settles and
      // checkPassword can verify whether the screen still ends on a password prompt.
      if (!(terminal.info.waiting === 'password' && inResizeRedraw)) {
        terminal.info.waiting = null
        terminal.info.waitingSource = null
        this.options.sink.info(this.view(terminal))
      }
    }
    if (terminal.quietTimer) clearTimeout(terminal.quietTimer)
    terminal.quietTimer = setTimeout(() => {
      terminal.quietTimer = null
      void this.checkPassword(terminal)
    }, PASSWORD_CHECK_MS)
  }

  private async checkPassword(terminal: Terminal): Promise<void> {
    const { pty } = terminal
    const seq = terminal.quietSeq
    if (!pty || terminal.info.exitCode !== null) return
    const rechecking = terminal.info.waiting === 'password'
    if (rechecking && this.options.platform !== 'win32') return
    // Full-screen TUI apps (vim, htop, less, interactive CLIs) never read canonical passwords.
    if (terminal.scanner.alternateScreen) {
      if (rechecking) this.clearPasswordWaiting(terminal, true)
      return
    }
    // A prompt leaves the cursor after its words; a program that printed whole lines asks nothing.
    // On Windows during/after a ConPTY resize repaint, trailing blank lines can follow the prompt,
    // so inspect the last non-empty settled line instead.
    const rawLine = plainTail(terminal.tail.slice(terminal.tail.lastIndexOf('\n') + 1), 1)
    const line =
      rawLine ||
      (this.options.platform === 'win32' && (rechecking || this.isInWindowsResizeWindow(terminal))
        ? plainTail(terminal.tail, 1)
        : '')
    if (!line) {
      if (rechecking) this.clearPasswordWaiting(terminal, true)
      return
    }
    let waits: boolean
    if (this.options.platform === 'win32') {
      waits = looksLikePasswordPrompt(line)
    } else {
      this.refreshInfo(terminal)
      if (!terminal.info.busy || !this.options.ttyModes) return
      const key = `${terminal.program ?? ''}\0${line}`
      if (terminal.lastPasswordCheckKey === key) return
      terminal.lastPasswordCheckKey = key
      const probeKey = terminal.lineInput.currentProbeKey
      const program = terminal.program
      const modes = await this.options.ttyModes(pty)
      lineInput.recordCheckedTtyMode(terminal, pty, program, probeKey, modes)
      // Local prompts disable echo with canonical input on; remote TTY forwarders (`ssh -t`,
      // `docker exec -it`, Python PTY wrappers) put the local PTY into raw mode (`!echo && !icanon`),
      // so fall back to matching the settled prompt line when echo is off.
      waits =
        modes !== null && (readsPassword(modes) || (!modes.echo && looksLikePasswordPrompt(line)))
    }
    if (terminal.quietSeq !== seq || terminal.pty !== pty) return
    if (rechecking) {
      if (!waits) this.clearPasswordWaiting(terminal, true)
      return
    }
    if (!waits) return
    const control = this.controls.state(terminal.info.id)
    const waitingSource: TerminalWaitingSource =
      control.kind === 'you'
        ? 'user'
        : terminal.commandSource === 'agent' || terminal.waiters > 0
          ? 'agent'
          : 'user'
    terminal.info.waiting = 'password'
    terminal.info.waitingSource = waitingSource
    this.options.sink.info(this.view(terminal))
  }

  private applyFlow(terminal: Terminal, change: 'pause' | 'resume' | null): void {
    if (change === 'pause') terminal.pty?.pause()
    else if (change === 'resume') terminal.pty?.resume()
  }

  private refreshInfo(terminal: Terminal): void {
    const { pty, info } = terminal
    if (!pty || info.exitCode !== null) return
    let title: string
    let busy = info.busy
    const prevProgram = terminal.program
    if (this.options.platform === 'win32') {
      const shellTitle = terminal.scanner.title
      title = shellTitle ? programTitle(shellTitle) : terminal.shell.name
    } else {
      const foreground = lineInput.foregroundName(pty)
      if (foreground === null) return
      busy =
        foreground.length > 0 &&
        foreground !== terminal.shell.name &&
        foreground !== terminal.shellProcess
      // A program names the tab while it runs and after it ends, until the next one.
      title = info.title
      if (!busy) terminal.program = null
      else if (terminal.program !== foreground) {
        terminal.program = foreground
        title = foreground
        void this.readProgram(terminal, pty, foreground)
      }
    }
    if (busy && terminal.program !== prevProgram) terminal.lineInput.noteBusy(terminal.program)
    if (title === info.title && busy === info.busy) return
    const wasBusy = info.busy
    info.title = title
    lineInput.setTerminalBusy(terminal, busy)
    if (busy) {
      terminal.commandCompleted = false
      this.options.sink.info(this.view(terminal))
      return
    }
    if (wasBusy) {
      if (terminal.command === null) terminal.commandCompleted = true
      if (this.releaseIdleAgentControl(terminal)) return
    }
    this.options.sink.info(this.view(terminal))
  }

  /** Titles the tab with the foreground program's command line, once it is read. */
  private async readProgram(terminal: Terminal, pty: PtyProcess, program: string): Promise<void> {
    const argv = await this.options.commandLine?.(pty)
    const title = argv ? commandTitle(argv) : null
    if (!title || terminal.pty !== pty || terminal.program !== program) return
    if (title === terminal.info.title) return
    terminal.info.title = title
    this.options.sink.info(this.view(terminal))
  }

  /**
   * Types the terminal's command once its shell waits for one. Until then it is held back: past
   * READY_LIMIT_MS the user is told, and it goes in at the prompt that follows their answer.
   */
  private async typeWhenReady(terminal: Terminal): Promise<void> {
    if (terminal.readyTimer) clearTimeout(terminal.readyTimer)
    terminal.readyTimer = null
    const { command, pty, quietSeq } = terminal
    if (!command || !pty) return
    let modes: TtyModes | null = null
    if (!terminal.scanner.bracketedPaste && this.options.platform !== 'win32') {
      this.refreshInfo(terminal)
      modes = (await this.options.ttyModes?.(pty)) ?? null
      if (terminal.command !== command || terminal.pty !== pty) return
      // Output meanwhile is looked at once it stops, by the timer it set.
      if (terminal.quietSeq !== quietSeq) return
    }
    // Once held back, only what follows the user's answer counts.
    const { heldLine } = terminal
    const since = heldLine === null ? terminal.shellStartedAt : terminal.lastOutputAt
    const elapsedMs = this.now() - since
    const ready = shellReadiness({
      shell: terminal.shell.name,
      paste: terminal.scanner.bracketedPaste,
      modes,
      busy: terminal.info.busy,
      tail: terminal.tail,
      heldLine,
      elapsedMs,
    })
    // A prompt that is only likely may still turn bracketed paste on, which several lines need.
    const awaitsPaste = command.text.includes('\n') && !terminal.scanner.bracketedPaste
    if (ready === 'prompt' || (ready === 'likely' && (!terminal.readyLimit || !awaitsPaste))) {
      // Lines that cannot go in after all stay marked as not started.
      if (terminal.info.commandHeld && !awaitsPaste) {
        delete terminal.info.commandHeld
        this.options.sink.info(this.view(terminal))
      }
      this.typeCommand(terminal, command, pty)
      return
    }
    if (terminal.readyLimit) return
    if (modes === null && elapsedMs < EMPTY_LINE_LIMIT_MS) {
      const again = (): void => void this.typeWhenReady(terminal)
      terminal.readyTimer ??= setTimeout(again, EMPTY_LINE_LIMIT_MS - elapsedMs)
    }
    if (terminal.info.commandHeld) return
    terminal.heldLine = lastLine(terminal.tail)
    terminal.info.commandHeld = true
    this.options.sink.info(this.view(terminal))
    terminal.typed?.(true)
    terminal.typed = null
  }

  private typeCommand(terminal: Terminal, command: TerminalCommand, pty: PtyProcess): void {
    const isAuthRun = !terminal.autoRun && command.run && this.authCommands.has(command.text)
    const wasPending = isWindowsCommandPending(terminal, this.tracksWindowsCommands)
    const wasCompleted = terminal.commandCompleted
    if (terminal.readyLimit) clearTimeout(terminal.readyLimit)
    terminal.readyLimit = null
    const { typed } = terminal
    terminal.command = null
    terminal.typed = null
    if (terminal.autoRun && command.text.includes('\n')) {
      const ok = terminal.scanner.bracketedPaste
      if (ok) {
        terminal.commandTypedAt = this.now()
        terminal.commandCompleted = false
        const typedText = `${asPaste(command.text)}\r`
        this.noteWindowsInput(terminal, typedText, !wasPending || wasCompleted)
        pty.write(typedText)
      }
      typed?.(ok)
      return
    }
    if (terminal.autoRun || isAuthRun) {
      terminal.commandTypedAt = this.now()
      terminal.commandCompleted = false
      const followsLogin =
        isAuthRun && this.options.platform === 'win32' && !!this.options.windowsProcesses
      if (!followsLogin) {
        this.noteWindowsInput(terminal, `${command.text}\r`, !wasPending || wasCompleted)
      }
      pty.write(`${command.text}\r`)
      typed?.(true)
      if (followsLogin) {
        terminal.watchWindowsBusy = true
        terminal.windowsBusyStartedAt = this.now()
        this.scheduleWindowsBusyPoll(true)
      }
      return
    }
    if (!command.text.includes('\n')) {
      this.noteWindowsInput(terminal, command.text)
      terminal.lineInput.markDirty()
      pty.write(command.text)
      return
    }
    // Without bracketed paste each newline would run a line; the user must press Enter.
    if (!terminal.scanner.bracketedPaste) {
      this.options.warn?.('Not typing a multi-line command: the shell has no bracketed paste')
      return
    }
    const pasted = asPaste(command.text)
    this.noteWindowsInput(terminal, pasted)
    terminal.lineInput.markDirty()
    pty.write(pasted)
  }

  private exited(terminal: Terminal, exitCode: number, signal: number | undefined): void {
    this.flush(terminal)
    terminal.command = null
    delete terminal.info.commandHeld
    void this.blockFiles.remove(terminal.info.id)
    this.stopWindowsBusyWatch(terminal)
    this.clearTimers(terminal)
    terminal.pty = null
    // A shell reports death by signal N as 128 + N.
    terminal.info.exitCode = signal ? 128 + signal : exitCode
    terminal.info.busy = false
    terminal.info.waiting = null
    terminal.info.waitingSource = null
    terminal.commandSource = 'user'
    terminal.lastResizeAt = null
    terminal.info.title = terminal.shell.name
    terminal.commandCompleted = true
    if (this.controls.state(terminal.info.id).kind !== 'idle') {
      // controls.turnEnded 会同步触发 changed -> sink.info 广播，避免重复推送。
      this.controls.turnEnded(terminal.info.id)
      return
    }
    this.options.sink.info(this.view(terminal))
  }

  /** 停止追踪指定终端的 Windows 子进程状态，并在已无追踪目标时释放轮询定时器。 */
  private stopWindowsBusyWatch(terminal: Terminal): void {
    terminal.watchWindowsBusy = false
    terminal.windowsCommand = null
    terminal.windowsPrompt = null
    terminal.windowsBackground = new Set()
    if (!this.windowsBusyTimer) return
    for (const candidate of this.terminals.values()) {
      if (candidate.watchWindowsBusy) return
    }
    clearTimeout(this.windowsBusyTimer)
    this.windowsBusyTimer = null
  }

  /** 按需调度 Windows 登录终端子进程快照轮询（仅在存在被追踪的登录终端时触发）。 */
  private scheduleWindowsBusyPoll(immediate: boolean): void {
    if (this.windowsBusyTimer || this.windowsBusyInFlight || !this.options.windowsProcesses) return
    let hasWatched = false
    for (const terminal of this.terminals.values()) {
      if (terminal.watchWindowsBusy && terminal.pty && terminal.info.exitCode === null) {
        hasWatched = true
        break
      }
    }
    if (!hasWatched) return
    const pollMs = Math.max(10, this.options.windowsBusyPollMs ?? WINDOWS_BUSY_POLL_MS)
    const delay = immediate ? Math.min(WINDOWS_BUSY_INITIAL_DELAY_MS, pollMs) : pollMs
    this.windowsBusyTimer = setTimeout(() => {
      this.windowsBusyTimer = null
      void this.pollWindowsBusy()
    }, delay)
  }

  /** 合并检测所有被追踪的 Windows 登录终端，将前台子进程起停同步到 `info.busy`。 */
  private async pollWindowsBusy(): Promise<void> {
    if (this.windowsBusyInFlight || !this.options.windowsProcesses) return
    const watched = [...this.terminals.values()].filter(
      (terminal) => terminal.watchWindowsBusy && terminal.pty && terminal.info.exitCode === null,
    )
    if (watched.length === 0) return
    this.windowsBusyInFlight = true
    try {
      const processes = await Promise.resolve(this.options.windowsProcesses()).catch(() => null)
      const now = this.now()
      const startTimeoutMs = this.options.windowsBusyStartTimeoutMs ?? WINDOWS_BUSY_START_TIMEOUT_MS
      for (const terminal of watched) {
        if (
          !terminal.watchWindowsBusy ||
          !terminal.pty ||
          terminal.info.exitCode !== null ||
          !this.terminals.has(terminal.info.id)
        ) {
          continue
        }
        if (!processes) {
          if (!terminal.info.busy && now - terminal.windowsBusyStartedAt >= startTimeoutMs) {
            terminal.watchWindowsBusy = false
          }
          continue
        }
        const running = hasRunningChildProcess(terminal.pty.pid, processes)
        if (running) {
          if (!terminal.info.busy) {
            lineInput.setTerminalBusy(terminal, true)
            this.options.sink.info(this.view(terminal))
          }
        } else if (terminal.info.busy) {
          terminal.watchWindowsBusy = false
          lineInput.setTerminalBusy(terminal, false)
          this.options.sink.info(this.view(terminal))
        } else if (now - terminal.windowsBusyStartedAt >= startTimeoutMs) {
          terminal.watchWindowsBusy = false
        }
      }
    } finally {
      this.windowsBusyInFlight = false
      this.scheduleWindowsBusyPoll(false)
    }
  }

  /** Before `data` is typed: an Enter at the prompt of a Windows shell starts a command. */
  private noteWindowsInput(terminal: Terminal, data: string, broadcast = true): void {
    if (!this.tracksWindowsCommands) return
    this.flush(terminal)
    const result = noteWindowsCommandInput(terminal, data, this.now(), true)
    if (result.schedule) this.scheduleWindowsCommands()
    if (broadcast && result.changed) this.options.sink.info(this.view(terminal))
  }

  private windowsCommandDueAt(terminal: Terminal): number {
    if (!terminal.windowsCommand || !terminal.pty) return Infinity
    const { tail, lastOutputAt, waiters } = terminal
    const due = terminal.windowsCommand.dueAt({ tail, lastOutputAt, waited: waiters > 0 })
    return Math.max(due, this.windowsCommandCheckedAt + MIN_CHECK_GAP_MS)
  }

  /** Sets the one timer for the next check of the commands in Windows shells. */
  private scheduleWindowsCommands(): void {
    if (this.windowsCommandInFlight || this.disposed) return
    if (this.windowsCommandTimer) clearTimeout(this.windowsCommandTimer)
    this.windowsCommandTimer = null
    let due = Infinity
    for (const terminal of this.terminals.values()) {
      due = Math.min(due, this.windowsCommandDueAt(terminal))
    }
    if (due === Infinity) return
    this.windowsCommandTimer = setTimeout(
      () => {
        this.windowsCommandTimer = null
        void this.checkWindowsCommands()
      },
      Math.max(0, due - this.now()),
    )
  }

  /** Reads the process table once for every command that is due, and settles their state. */
  private async checkWindowsCommands(): Promise<void> {
    const at = this.now()
    const due = [...this.terminals.values()]
      .filter((terminal) => this.windowsCommandDueAt(terminal) <= at)
      .map((terminal) => ({ terminal, command: terminal.windowsCommand! }))
    if (due.length === 0) return this.scheduleWindowsCommands()
    this.windowsCommandInFlight = true
    this.windowsCommandCheckedAt = at
    try {
      const processes = due.some(({ terminal }) => hasNativeChildren(terminal.shell.name))
        ? await Promise.resolve(
            this.options.windowsProcesses?.(WINDOWS_COMMAND_LIST_TIMEOUT_MS) ?? null,
          ).catch(() => null)
        : null
      for (const { terminal, command } of due) {
        if (terminal.windowsCommand !== command || !terminal.pty) continue
        this.flush(terminal)
        const { verdict, runs } = evaluateWindowsCommandCheck(terminal, command, at, processes)
        if (verdict === 'idle') {
          this.windowsCommandEnded(terminal, command)
          continue
        }
        if (verdict === 'running') terminal.lineInput.noteBusy()
        if (runs && !terminal.info.busy) {
          terminal.info.busy = true
          this.options.sink.info(this.view(terminal))
        }
      }
    } finally {
      this.windowsCommandInFlight = false
      this.scheduleWindowsCommands()
    }
  }

  private windowsCommandEnded(terminal: Terminal, command: WindowsCommandWatch): void {
    const { wasBusy, changed } = finishWindowsCommand(terminal, command, this.tracksWindowsCommands)
    if (wasBusy) lineInput.setTerminalBusy(terminal, false)
    if (this.releaseIdleAgentControl(terminal)) return
    if (changed) this.options.sink.info(this.view(terminal))
  }

  private clearTimers(terminal: Terminal): void {
    for (const timer of [terminal.batchTimer, terminal.titleTimer, terminal.quietTimer]) {
      if (timer) clearTimeout(timer)
    }
    terminal.batchTimer = terminal.titleTimer = terminal.quietTimer = null
    this.stopTyping(terminal)
  }

  private stopTyping(terminal: Terminal, superseded = false): void {
    if (terminal.readyTimer) clearTimeout(terminal.readyTimer)
    if (terminal.readyLimit) clearTimeout(terminal.readyLimit)
    terminal.readyTimer = terminal.readyLimit = null
    terminal.typed?.(superseded ? 'superseded' : false)
    terminal.typed = null
  }

  private stopPty(terminal: Terminal): void {
    terminal.generation++
    void this.blockFiles.remove(terminal.info.id)
    this.clearTimers(terminal)
    terminal.pending = ''
    const { pty } = terminal
    terminal.pty = null
    if (!pty) return
    this.teardownPty(pty)
  }

  private teardownPty(pty: PtyProcess): void {
    let killed = false
    const killPty = (): void => {
      if (killed) return
      killed = true
      try {
        pty.kill()
      } catch (error) {
        this.options.warn?.(`Could not kill a shell: ${(error as Error).message}`)
      }
    }
    if (this.options.platform === 'win32' && this.options.killWindowsTree && pty.pid > 0) {
      let pending: Promise<void>
      try {
        pending = Promise.resolve(this.options.killWindowsTree(pty.pid))
      } catch (error) {
        pending = Promise.reject(error)
      }
      const treeKill = pending.catch((error: unknown) => {
        this.options.warn?.(
          `Could not kill a Windows terminal process tree: ${(error as Error).message}`,
        )
      })
      const teardown: PendingPtyTeardown = {
        done: Promise.resolve(),
        forceKillPty: killPty,
      }
      teardown.done = treeKill.finally(() => {
        killPty()
        this.pendingTeardowns.delete(teardown)
      })
      this.pendingTeardowns.add(teardown)
      return
    }
    killPty()
  }

  private async awaitPendingTeardowns(): Promise<void> {
    if (this.pendingTeardowns.size === 0) return
    const timeoutMs = Math.max(
      0,
      this.options.windowsDisposeTimeoutMs ?? WINDOWS_DISPOSE_TIMEOUT_MS,
    )
    let timedOut = false
    let timer: NodeJS.Timeout | null = null
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve()
      }, timeoutMs)
      timer.unref?.()
    })
    try {
      while (!timedOut && this.pendingTeardowns.size > 0) {
        const snapshot = [...this.pendingTeardowns]
        const allDone = Promise.all(snapshot.map((entry) => entry.done)).then(() => undefined)
        await Promise.race([allDone, timeoutPromise])
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (timedOut && this.pendingTeardowns.size > 0) {
      const remaining = [...this.pendingTeardowns]
      this.pendingTeardowns.clear()
      this.options.warn?.(
        `Timed out waiting ${timeoutMs} ms for ${remaining.length} Windows process tree teardown(s); forcing pty.kill()`,
      )
      for (const entry of remaining) {
        entry.forceKillPty()
      }
    }
  }
}

/** Whether a command runs in it, or may: one whose end is not confirmed counts as running. */
function runsCommand(terminal: Terminal): boolean {
  return terminal.info.busy || terminal.windowsCommand !== null || terminal.watchWindowsBusy
}

function agentView(terminal: Terminal): AgentTerminal {
  const { id, shell, title, name, namedBy, exitCode, waiting, owner, agentAllowed } = terminal.info
  return {
    id,
    shell,
    title,
    name,
    namedBy,
    busy: runsCommand(terminal),
    ...(terminal.info.commandHeld ? { held: true as const } : {}),
    exitCode,
    password: waiting === 'password',
    opener: owner === null ? 'user' : owner.fromReply ? 'reply' : 'agent',
    usable: owner !== null || agentAllowed,
  }
}

function failure(code: TerminalCallErrorCode, message: string): TerminalCallAnswer {
  return { error: { code, message } }
}
