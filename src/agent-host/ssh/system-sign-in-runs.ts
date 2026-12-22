// Commands over the system's own ssh whose server wants the user: when to ask them, one sign-in for
// all commands of an entry that wait for it, and the master connection those commands then share.

import type { ChildProcess } from 'node:child_process'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { sshServerDisplayName, type ManagedSshServer } from '@shared/ssh-vault'
import { defaultSshConfigFile, type ResolvedSshConfig } from '../../main/ssh-config'
import { formatUserKnownHostsOption } from '../../main/ssh-known-hosts'
import { OPTIONS as SSH_BASE_OPTIONS, type SshProgram } from '../../remote-host/ssh'
import { SshSignInError, type SshSignIn } from './sign-in'
import {
  asksForUser,
  hopConfig,
  namesQuestions,
  openMaster,
  proxyEnded,
  SshMasterFailedError,
  withPrivateDir,
  type SshMaster,
} from './system-sign-in'
import { SshExecAbortedError } from './transport'

export const PROBE_TIMEOUT_MS = 20_000
const SYSTEM_SSH_CONFIG = '/etc/ssh/ssh_config'

export interface SystemControlEntry {
  key: string
  sessionId: string
  serverId: string
  alias: string
  controlPath: string | null
  activeChildren: Set<ChildProcess>
  inFlight: number
  forwardHolds: number
  execHolds: number
  /** The connection the user signed in to, which this entry's commands share. */
  master: SshMaster | null
  signingIn: SigningIn | null
  /** The last sign-in that failed; commands that were already on their way share it. */
  signInFailure: { at: number; error: Error } | null
  onTeardown: Set<() => void>
  idleTimer: NodeJS.Timeout | null
  tornDown: boolean
}

interface SigningIn {
  promise: Promise<void>
  waiters: number
  abort: AbortController
}

/** What a sign-in needs to know of the server and the command line it stands in for. */
interface SignInTarget {
  server: ManagedSshServer
  resolved: ResolvedSshConfig | null
  /** Host key options and the like, which stay as strict as without a sign-in. */
  hostArgs: string[]
}

export interface RawRunResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: string
  truncated: boolean
  timedOut: boolean
  spawned: boolean
  aborted: boolean
  killedByTeardown: boolean
  spawnError?: NodeJS.ErrnoException
}

export interface RunOptions {
  entry: SystemControlEntry | null
  timeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes: number
  signal?: AbortSignal
}

const isBatchMode = (option: string, next: string | undefined): boolean =>
  option.startsWith('BatchMode=') || (option === '-o' && next?.startsWith('BatchMode=') === true)

export function signInTarget(
  server: ManagedSshServer,
  info: { resolved: ResolvedSshConfig | null },
  kh: { userKnownHostsFiles: string[] },
): SignInTarget {
  return {
    server,
    resolved: info.resolved,
    hostArgs: [
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'UpdateHostKeys=no',
      '-o',
      `UserKnownHostsFile=${formatUserKnownHostsOption(kh.userKnownHostsFiles)}`,
    ],
  }
}

/** What the sign-ins use of the transport whose connections they open. */
export interface SystemSignInHost {
  program: SshProgram
  home: string
  platform: NodeJS.Platform
  supportsControlMaster: boolean
  configArgs(): string[]
  ensureControlDir(): Promise<string>
  controlSocketPath(sessionId: string, serverId: string): Promise<string | null>
  cleanupFallbackDir(controlPath: string | null): Promise<void>
  isEntryActive(entry: SystemControlEntry): boolean
  teardown(entry: SystemControlEntry): void
  run(args: string[], options: RunOptions): Promise<RawRunResult>
}

export class SystemSignIns {
  private sshVersion: Promise<string> | null = null
  /** Servers behind a jump host that asks the user, by id. */
  private readonly askingJumps = new Set<string>()

  constructor(private readonly host: SystemSignInHost) {}

  /**
   * Runs ssh with `args`, first without the user as always. When a server on the way only takes
   * them, they sign in once for the entry, and the command runs over that connection.
   */
  async runSignedIn(
    args: string[],
    signIn: SshSignIn | undefined,
    target: SignInTarget,
    options: RunOptions & { entry: SystemControlEntry },
  ): Promise<RawRunResult> {
    const { entry } = options
    if (entry.signingIn) {
      await this.joinSignIn(entry, entry.signingIn, options.signal).catch((error: unknown) => {
        if (!(error instanceof SshMasterFailedError)) throw error
      })
    }
    const hadMaster = entry.master !== null
    const startedAt = Date.now()
    const run = await this.firstRun(args, target, options)
    if (!signIn || hadMaster || !(await this.needsUser(run, target))) return run
    if (!this.host.isEntryActive(entry) || options.signal?.aborted) return run
    if (!entry.master) {
      try {
        if (!entry.signingIn && entry.signInFailure && entry.signInFailure.at >= startedAt) {
          throw entry.signInFailure.error
        }
        entry.signingIn ??= this.startSignIn(entry, target, signIn)
        await this.joinSignIn(entry, entry.signingIn, options.signal)
      } catch (error) {
        // ssh ended before it asked the user anything: its first failure says why.
        if (error instanceof SshMasterFailedError) return run
        throw error
      }
    }
    // Without a question the server took this computer at once, so the command itself printed what
    // looked like a refusal, and must not run twice.
    const master = entry.master as SshMaster | null
    return master?.answered ? this.host.run(args, options) : run
  }

  /** Behind a jump host known to ask the user, no hop may answer it with nothing. */
  private async firstRun(
    args: string[],
    target: SignInTarget,
    options: RunOptions & { entry: SystemControlEntry },
  ): Promise<RawRunResult> {
    if (!this.askingJumps.has(target.server.id) || options.entry.master) {
      return this.host.run(args, options)
    }
    return withPrivateDir(await this.host.ensureControlDir(), async (dir) => {
      const at = args.indexOf('--')
      const hops = await this.hopArgs(dir, false)
      return this.host.run([...args.slice(0, at), ...hops, ...args.slice(at)], options)
    })
  }

  /** Whether `run` never reached the server's shell because a server on the way asks the user. */
  async needsUser(run: RawRunResult, target: SignInTarget): Promise<boolean> {
    if (run.code !== 255 || run.stdout.length > 0 || run.killedByTeardown) return false
    const { resolved } = target
    if (asksForUser(run.stderr, resolved ? `${resolved.user}@${resolved.hostname}` : undefined)) {
      return true
    }
    if (!proxyEnded(run.stderr) || !this.host.supportsControlMaster) return false
    // A jump host's own message is lost, so ask once more with every hop saying why it stopped.
    const dir = await this.host.ensureControlDir()
    const again = await withPrivateDir(dir, async (askDir) =>
      this.host.run(
        [
          ...this.host.program.args,
          ...(await this.hopArgs(askDir, false)),
          ...SSH_BASE_OPTIONS,
          '-n',
          '-o',
          'ControlMaster=no',
          '-o',
          'ControlPath=none',
          ...target.hostArgs,
          '--',
          target.server.alias,
          'true',
        ],
        {
          entry: null,
          timeoutMs: PROBE_TIMEOUT_MS,
          maxStdoutBytes: 4096,
          maxStderrBytes: 16 * 1024,
        },
      ),
    )
    const asks = again.code === 255 && asksForUser(again.stderr)
    if (asks) this.askingJumps.add(target.server.id)
    return asks
  }

  private async hopArgs(dir: string, ask: boolean): Promise<string[]> {
    const file = path.join(dir, 'config')
    const custom = this.host.configArgs()
    const includes =
      custom.length > 0
        ? [custom[1]!]
        : [defaultSshConfigFile(this.host.home, this.host.platform), SYSTEM_SSH_CONFIG]
    await writeFile(file, hopConfig(ask, includes), { mode: 0o600 })
    return ['-F', file]
  }

  /** Why the user cannot sign in through this computer's ssh, or null when they can. */
  private async signInLimit(alias: string): Promise<SshSignInError | null> {
    const saveInstead =
      'The connection was stopped. Tell the user they can save the login of this server in ' +
      'Settings › SSH Servers instead of taking it from the SSH config.'
    if (!this.host.supportsControlMaster) {
      return new SshSignInError(
        alias,
        'unsupported',
        `"${alias}" asks the user to sign in, and the ssh of Windows cannot keep that connection ` +
          `open for the next command. ${saveInstead}`,
      )
    }
    this.sshVersion ??= this.host
      .run([...this.host.program.args, '-V'], {
        entry: null,
        timeoutMs: PROBE_TIMEOUT_MS,
        maxStdoutBytes: 4096,
        maxStderrBytes: 4096,
      })
      .then((run) => run.stderr)
    if (namesQuestions(await this.sshVersion)) return null
    return new SshSignInError(
      alias,
      'unsupported',
      `"${alias}" asks the user to sign in, which needs OpenSSH 8.5 or later on this computer. ` +
        saveInstead,
    )
  }

  private async signInMaster(
    controlPath: string | null,
    target: SignInTarget,
    signIn: SshSignIn,
    signal: AbortSignal,
  ): Promise<SshMaster> {
    const { server, resolved, hostArgs } = target
    const limit = await this.signInLimit(server.alias)
    if (limit) throw limit
    if (!controlPath) throw new SshMasterFailedError()
    const flow = signIn(server.alias)
    try {
      const master = await withPrivateDir(await this.host.ensureControlDir(), async (askDir) => {
        const hops = await this.hopArgs(askDir, true)
        return openMaster({
          program: this.host.program,
          args: (ready) => [
            ...this.host.program.args,
            ...hops,
            ...SSH_BASE_OPTIONS.filter((option, i, all) => !isBatchMode(option, all[i + 1])),
            '-N',
            '-o',
            'ControlMaster=yes',
            '-o',
            `ControlPath=${controlPath}`,
            // In the background ssh would hide what a jump host asks.
            '-o',
            'ControlPersist=no',
            ...ready,
            ...hostArgs,
            '--',
            server.alias,
          ],
          askDir,
          platform: this.host.platform,
          flow,
          target: {
            name: sshServerDisplayName(server),
            address: `${resolved?.user ?? server.username}@${resolved?.hostname ?? server.host}:${resolved?.port ?? server.port}`,
          },
          signal,
        })
      })
      flow.end('done')
      return master
    } finally {
      flow.end('closed')
    }
  }

  private startSignIn(
    entry: SystemControlEntry,
    target: SignInTarget,
    signIn: SshSignIn,
  ): SigningIn {
    const abort = new AbortController()
    const stop = (): void => abort.abort()
    entry.onTeardown.add(stop)
    const open = async (): Promise<void> => {
      try {
        const master = await this.signInMaster(entry.controlPath, target, signIn, abort.signal)
        if (!this.host.isEntryActive(entry)) {
          master.close()
          throw new SshMasterFailedError()
        }
        entry.master = master
        void master.closed.then(() => this.host.teardown(entry))
      } catch (error) {
        entry.signInFailure = {
          at: Date.now(),
          error: error instanceof Error ? error : new Error(String(error)),
        }
        throw error
      } finally {
        entry.onTeardown.delete(stop)
        entry.signingIn = null
      }
    }
    const promise = open()
    promise.catch(() => {})
    return { promise, waiters: 0, abort }
  }

  /** Waits for the entry's one sign-in, which stops once no command waits for it any more. */
  private async joinSignIn(
    entry: SystemControlEntry,
    signingIn: SigningIn,
    signal?: AbortSignal,
  ): Promise<void> {
    signingIn.waiters++
    const aborted = (): SshExecAbortedError =>
      new SshExecAbortedError({ remoteStarted: false, alias: entry.alias })
    let onAbort: (() => void) | undefined
    try {
      await (signal
        ? Promise.race([
            signingIn.promise,
            new Promise<never>((_, reject) => {
              onAbort = () => reject(aborted())
              if (signal.aborted) onAbort()
              else signal.addEventListener('abort', onAbort, { once: true })
            }),
          ])
        : signingIn.promise)
    } catch (error) {
      if (!this.host.isEntryActive(entry)) throw aborted()
      throw error
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      if (--signingIn.waiters === 0) signingIn.abort.abort()
    }
  }

  /** Repeats a check over a connection of its own that the user signs in to; null when ssh failed. */
  async probeSignedIn(
    args: string[],
    limits: RunOptions,
    target: SignInTarget,
    signIn: SshSignIn,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<{ run: RawRunResult; latencyMs: number } | SshSignInError | null> {
    const controlPath = await this.host.controlSocketPath('probe', target.server.id)
    let master: SshMaster | null = null
    try {
      master = await this.signInMaster(controlPath, target, signIn, signal)
      const startedAt = Date.now()
      const run = await this.host.run(
        args.map((arg) => (arg === 'ControlPath=none' ? `ControlPath=${controlPath}` : arg)),
        limits,
      )
      return { run, latencyMs: Date.now() - startedAt }
    } catch (error) {
      if (error instanceof SshSignInError) return error
      if (error instanceof SshMasterFailedError) return null
      throw error
    } finally {
      if (master) {
        master.close()
        await master.closed
      }
      if (controlPath) await rm(controlPath, { force: true }).catch(() => {})
      await this.host.cleanupFallbackDir(controlPath)
    }
  }
}
