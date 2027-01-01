// The app's side of the terminals in `kettu-core` (native/core), for main and the daemon. The
// program takes the messages of the host in start.ts, and asks here for what it has no part in: the
// shell to start, its environment, the texts in the user's language and the log.

import type { MainToTerminalHost, TerminalHostToMain } from '@shared/host-control'
import { rawTexts } from '@shared/hosts-text'
import { writeLog } from '@shared/log/process-log'
import { logRequest } from '@shared/log/requests'
import type { Platform } from '@shared/platform'
import type { ProxySettings } from '@shared/settings'
import {
  applyTerminalProxy,
  type Environment,
  pathLookup,
  resolveShell,
  shellEnvironment,
  type ShellLog,
} from './shell'

/** What the program says beyond the host's own messages. */
type CoreTerminalMessage =
  | TerminalHostToMain
  | { type: 'terminal-host:resolve-shell'; requestId: number }
  | { type: 'terminal-host:log'; level: 'info' | 'warn'; message: string }
  | { type: 'terminal-host:request'; method: string; params: unknown; device: string | null }

const logShell: ShellLog = (level, message, data) => writeLog(level, 'shell', message, data)

export class CoreTerminalApp {
  private shellPath: string | null = null
  private proxy: ProxySettings | undefined
  private usable = true

  constructor(
    private readonly file: string,
    private readonly platform: Platform,
    private readonly appVersion: string,
    private readonly env: Environment,
  ) {}

  /** The program to run; null once it failed, for the host in start.ts to run in its place. */
  get program(): string | null {
    return this.usable ? this.file : null
  }

  failed(): void {
    if (this.usable) {
      writeLog('warn', 'host', 'The terminals run without kettu-core from now on, since it failed')
    }
    this.usable = false
  }

  /** A message for the host as the program takes it. */
  toProgram(message: MainToTerminalHost): object {
    switch (message.type) {
      case 'terminal-host:init':
        this.shellPath = message.settings.shellPath
        this.proxy = message.proxy
        return {
          ...message,
          texts: rawTexts(message.locale, 'terminal'),
          environments: this.environments(),
        }
      case 'terminal-host:settings':
        this.shellPath = message.settings.shellPath
        return message
      case 'terminal-host:proxy':
        this.proxy = message.proxy
        return { type: message.type, environments: this.environments() }
      case 'terminal-host:locale':
        return { ...message, texts: rawTexts(message.locale, 'terminal') }
      default:
        return message
    }
  }

  /** Sees to what the program asks of the app itself; false for a message of the host's own. */
  handle(message: unknown, answer: (message: object) => void): boolean {
    const asked = message as CoreTerminalMessage
    switch (asked.type) {
      case 'terminal-host:resolve-shell':
        void this.findShell().then((found) =>
          answer({ type: 'terminal-host:shell', requestId: asked.requestId, ...found }),
        )
        return true
      case 'terminal-host:log':
        writeLog(asked.level, 'terminal', asked.message)
        return true
      case 'terminal-host:request':
        logRequest(asked.method, asked.params, asked.device)
        return true
      default:
        return false
    }
  }

  private environments(): object {
    const plain = shellEnvironment(this.env, this.platform, this.appVersion)
    const signIn = this.proxy ? applyTerminalProxy(plain, this.proxy, this.platform) : plain
    return { plain, signIn }
  }

  private async findShell(): Promise<object> {
    const { platform, env, shellPath } = this
    try {
      const findOnPath = pathLookup(env, platform, { log: logShell })
      return { shell: await resolveShell(platform, env, shellPath, findOnPath, logShell) }
    } catch (error) {
      return { reason: (error as Error).message }
    }
  }
}
