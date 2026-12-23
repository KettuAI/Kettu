// Programs run on the user's computer.

import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { PLUGIN_RUN_TIMEOUT_MAX_MS, PLUGIN_RUN_TIMEOUT_MS } from '@shared/plugin-host'
import type { PluginHostParts } from '../../host/plugin-domains'
import { isAbsolutePath } from '../../paths'
import { flag, oneOf, options, optionalText, text, whole, type Args } from '../args'
import type { PluginApiCall, PluginCallContext, PluginDomain } from '../call'
import { commandLine } from '../command-line'
import { placeEngine, type PlaceEngine } from '../place-engine'
import { PATH_CHARS, PLACE_KEYS, segments } from '../places'
import { PluginPrograms, type ProgramRequest } from '../programs'
import { PluginStops } from '../stops'

const RUN = 'process.run'
const COMMAND_CHARS = 32_768
const ARGS_MAX = 10_000
const ENV_MAX = 1_000
const PROGRAM_KEYS = [...PLACE_KEYS, 'command', 'args', 'cwd', 'env', 'shell'] as const
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGKILL'] as const

export type ProcessDomainParts = Pick<
  PluginHostParts,
  | 'platform'
  | 'homeDir'
  | 'userDataPath'
  | 'projects'
  | 'sessions'
  | 'agents'
  | 'env'
  | 'pluginHost'
  | 'plugins'
  | 'processes'
  | 'redact'
  | 'tell'
  | 'log'
>

interface ProgramTimings {
  graceMs?: number
  firstNoteMs?: number
}

/** Runs programs for plugins with the host's environment and its record of what it started. */
export function pluginPrograms(
  parts: () => Pick<
    PluginHostParts,
    'platform' | 'userDataPath' | 'processes' | 'env' | 'pluginHost' | 'tell' | 'log'
  >,
  timings: ProgramTimings = {},
): PluginPrograms {
  const { platform, processes, userDataPath } = parts()
  return new PluginPrograms({
    platform,
    control: processes.control,
    trees: processes,
    env: async () => {
      await parts().env.ready()
      return parts().env.agentEnv()
    },
    tell: (pluginId, name, payload) => parts().tell(pluginId, name, payload),
    loaded: (pluginId) => parts().pluginHost.loaded(pluginId),
    log: (level, message) => parts().log(level, message),
    marks: path.join(userDataPath, 'state', 'plugin-programs'),
    ...timings,
  })
}

export function processDomain(
  parts: () => ProcessDomainParts,
  timings: ProgramTimings = {},
): PluginDomain {
  const stops = new PluginStops((pluginId) => parts().pluginHost.loaded(pluginId))
  let made: { base: PlaceEngine; programs: PluginPrograms } | null = null
  const engine = (): { base: PlaceEngine; programs: PluginPrograms } =>
    (made ??= { base: placeEngine(parts), programs: pluginPrograms(parts, timings) })

  /** The folder a program runs in: `cwd`, the project's or session's, or the plugin's own. */
  const folderOf = async (pluginId: string, o: Readonly<Args>): Promise<string> => {
    const { platform, plugins } = parts()
    const p = platform === 'win32' ? path.win32 : path.posix
    const cwd = optionalText(o, 'cwd', PATH_CHARS)
    if (cwd?.includes('\0')) throw new Error('cwd must not contain a NUL character')
    const place = await engine().base.places.named(o)
    // Anywhere, as for the program itself, which may go where it likes.
    if (cwd !== undefined && isAbsolutePath(cwd, platform)) return cwd
    if (place) return p.join(place.root, ...segments(cwd ?? '', platform))
    if (cwd !== undefined) {
      throw new Error('A relative cwd needs the project or the session it is in')
    }
    const own = plugins.dataDir(pluginId)
    await mkdir(own, { recursive: true })
    return own
  }

  const requestOf = async (
    context: PluginCallContext,
    o: Readonly<Args>,
  ): Promise<ProgramRequest> => {
    const command = text(o, 'command', COMMAND_CHARS)
    if (command.includes('\0')) throw new Error('command must not contain a NUL character')
    const shell = flag(o, 'shell')
    const args = argsOf(o)
    if (shell && args.length > 0) {
      throw new Error('With shell: true the whole line goes in command, without args')
    }
    const env = envOf(o)
    return {
      command,
      args,
      shell,
      env,
      cwd: await folderOf(context.pluginId, o),
      line: commandLine(command, args, shell, (line) => parts().redact(line)),
    }
  }

  const calls: Record<string, PluginApiCall> = {
    'process.run': {
      permission: RUN,
      run: async (context, args) => {
        const still = stops.guard(context.pluginId)
        const o = options(args[0], [...PROGRAM_KEYS, 'input', 'timeoutMs'])
        const timeoutMs = whole(o, 'timeoutMs', 1, PLUGIN_RUN_TIMEOUT_MAX_MS, PLUGIN_RUN_TIMEOUT_MS)
        const input = o.input
        if (input !== undefined && typeof input !== 'string') throw new Error('input must be text')
        const request = await requestOf(context, o)
        context.record?.({ kind: 'command', target: request.line })
        const bytes = input === undefined ? null : Buffer.from(input, 'utf8')
        return engine().programs.run(context.pluginId, request, { input: bytes, timeoutMs }, still)
      },
    },
    'process.start': {
      permission: RUN,
      run: async (context, args) => {
        const still = stops.guard(context.pluginId)
        const request = await requestOf(context, options(args[0], PROGRAM_KEYS))
        context.record?.({ kind: 'command', target: request.line })
        return engine().programs.start(context.pluginId, request, still)
      },
    },
    'process.write': {
      permission: RUN,
      run: (context, args) => {
        const o = options(args[0], ['id', 'text', 'base64', 'end'])
        const end = flag(o, 'end')
        engine().programs.write(context.pluginId, text(o, 'id', 100), inputOf(o, end), end)
      },
    },
    'process.kill': {
      permission: RUN,
      run: async (context, args) => {
        const o = options(args[0], ['id', 'signal'])
        const signal = oneOf(o, 'signal', SIGNALS) ?? 'SIGTERM'
        await engine().programs.kill(context.pluginId, text(o, 'id', 100), signal)
      },
    },
    'process.list': {
      permission: RUN,
      run: (context) => engine().programs.list(context.pluginId),
    },
  }

  return {
    calls,
    start: async () => {
      void engine().programs.endLeft()
    },
    stopped: (pluginId) => {
      stops.stopped(pluginId)
      void made?.programs.stopped(pluginId)
    },
    dispose: () => made?.programs.dispose(),
  }
}

function argsOf(o: Readonly<Args>): string[] {
  const { args } = o
  if (args === undefined) return []
  if (
    !Array.isArray(args) ||
    args.length > ARGS_MAX ||
    args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))
  ) {
    throw new Error(`args must be a list of at most ${ARGS_MAX} texts, one for each argument`)
  }
  return args as string[]
}

function envOf(o: Readonly<Args>): Record<string, string> {
  const { env } = o
  if (env === undefined) return {}
  if (typeof env !== 'object' || env === null || Array.isArray(env)) {
    throw new Error('env must be an object of names and texts')
  }
  const entries = Object.entries(env)
  if (entries.length > ENV_MAX) throw new Error(`env must have at most ${ENV_MAX} names`)
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][\w.()-]*$/.test(name)) {
      throw new Error(`env has a name no program takes: ${name.slice(0, 100)}`)
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error(`env.${name.slice(0, 100)} must be text`)
    }
  }
  return Object.fromEntries(entries) as Record<string, string>
}

function inputOf(o: Readonly<Args>, end: boolean): Buffer | null {
  if (o.text !== undefined && o.base64 !== undefined) {
    throw new Error('Give the input as text or as base64, one of the two')
  }
  const value = o.text ?? o.base64
  if (value === undefined) {
    if (!end) throw new Error('Give the input as text or as base64, or end: true')
    return null
  }
  if (typeof value !== 'string') throw new Error('The input must be text')
  return Buffer.from(value, o.text === undefined ? 'base64' : 'utf8')
}
