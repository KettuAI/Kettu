// How the agent manager starts an agent through its protocol. A process driver speaks over the
// stdio of the one process Kettu spawns for the agent. A hosted driver runs inside the agent host
// and spawns what it needs, such as a CLI per session, through `spawn`, which records each process
// in the agent's process trees so that an idle stop, a restart, a quit or a crash stops it too.

import type { ChildProcess } from 'node:child_process'
import type { NodeRuntime } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentDefinition, LaunchSpec } from './catalog'
import type { AgentConnection, ConnectionHooks } from './connection'
import type { Env } from './find-command'
import type { ProcessId } from './process-tree'

/** A launched agent's process stdio, which the driver frames as its protocol does. */
export interface StdioTransport {
  readonly kind: 'stdio'
  readonly stdin: NodeJS.WritableStream
  readonly stdout: NodeJS.ReadableStream
}

/** Messages to and from an agent that runs in this process, as tests and development run one. */
export interface MessageTransport {
  readonly kind: 'messages'
  readonly stream: { readable: ReadableStream<unknown>; writable: WritableStream<unknown> }
  close(): void
}

export type AgentTransport = StdioTransport | MessageTransport

/** What its connections answer directly, so the host offers it before the agent ever started. */
export interface DirectReads {
  /** Its connections have `readLimits`. */
  limits?: boolean
  /** Its connections have `readContext`. */
  context?: boolean
  contextEstimates?: boolean
}

export interface DriverContext {
  def: AgentDefinition
  hooks: ConnectionHooks
  /** What detection found to run for the agent; a test that connects directly may leave it out. */
  spec?: LaunchSpec
  /** The agent's environment, as its process gets it. */
  env?: Env
  /**
   * The agent's own folder, for a harness that takes it with a flag of its launch: its commands
   * without the flag read it as their home folder, and Kettu reads the harness's files there.
   */
  home?: string
  /** 宿主操作系统平台，便于驱动执行与平台相关的进程控制。 */
  platform?: Platform
  /** 启动该智能体主进程时的 PID 与启动时间戳，用于定向终止其后台子进程。 */
  process?: ProcessId
  /** Opt-in hard abort cap for consecutive identical tool-call loops, or null when off. */
  toolLoopAbortCap?: () => number | null
}

export interface StoredConfig {
  /** Upgrades stored options without starting the agent. */
  restoreConfig?(
    config: readonly ConfigOption[],
    legacy?: unknown,
    agentId?: AgentId,
  ): ConfigOption[]
}

export interface ProcessDriver extends StoredConfig {
  readonly kind: 'process'
  readonly reads?: DirectReads
  /** The connection over the process the launcher spawned for the agent. */
  connect(transport: AgentTransport, context: DriverContext): AgentConnection
}

export interface HostedSpawnOptions {
  command: string
  args: string[]
  /** The home directory when not given, as for an agent's process. */
  cwd?: string
  /** The whole environment the process gets. */
  env: Env
  /** Stops the process, as a stop of the agent does, once it aborts. */
  signal?: AbortSignal
}

/**
 * Spawns a process for an agent that runs in the host, with stdin, stdout and stderr piped; its
 * stderr also goes to the agent's diagnostics. It is stopped as an agent's process is: EOF, then
 * its whole tree. Throws once the agent is stopping.
 */
export type HostedSpawn = (options: HostedSpawnOptions) => ChildProcess

export interface HostedContext extends DriverContext {
  spec: LaunchSpec
  env: Env
  spawn: HostedSpawn
  /** Host OS platform for path canonicalization; defaults to `process.platform`. */
  platform?: Platform
  /**
   * The user's CLI to start a process with: `started` while it is still there, else the one
   * detection finds again. Rejects with why none can run. A test may leave it out.
   */
  currentCli?(started: string): Promise<string>
  /** The version the user's CLI printed when it was detected; null when it printed none. */
  cliVersion?: string | null
  /** Kettu's own folder for the files a driver writes for the agent, such as an extension. */
  kettuDir?: string
  /** The program that runs a script of Kettu's own as Node.js; a test may leave it out. */
  nodeRuntime?: NodeRuntime
  /** The bundle of the process that runs Cline's SDK; null or absent without one. */
  clineHostPath?: string | null
  /** Where Claude Code's flag settings are written for its processes; a test may leave it out. */
  claudeSettingsDir?: string
  /** Kettu's folder for the files a session on a model provider reads, one folder per run. */
  providerRuns?: string
  /** Waits (bounded) for post-ready leftover provider-run recovery before creating a new run. */
  waitForProviderRunsReady?(): Promise<void>
  /** The environment that turns a folder's own config off, for an `acp-folders` agent. */
  folderConfigOff?: Readonly<Record<string, string>>
  /** The launch arguments that turn it off along with `folderConfigOff`. */
  folderConfigOffArgs?: readonly string[]
  /**
   * Whether Kettu injects its managed permission modes and tool-call gate into interactive Pi
   * sessions (opt-in; off by default so Pi stays native). A test may leave it out.
   */
  piPermissionModes?: () => boolean
  /** Whether a plugin looks at every tool before it runs, so a session that starts now shows them. */
  toolPlugins?: () => boolean
}

export interface HostedDriver extends StoredConfig {
  readonly kind: 'hosted'
  readonly reads?: DirectReads
  /**
   * The connection to an agent that runs in the host. Nothing runs until its `initialize`; once
   * it closes by itself the agent counts as exited.
   */
  connect(context: HostedContext): AgentConnection
}

export type AgentDriver = ProcessDriver | HostedDriver
