// Programs run on the user's computer.

import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { PluginHostParts } from '../../host/plugin-domains'
import { isAbsolutePath } from '../../paths'
import { programs as checks } from '../args'
import type { PluginApiCall, PluginCallContext, PluginDomain } from '../call'
import { commandLine } from '../command-line'
import { placeEngine, type PlaceEngine } from '../place-engine'
import { segments } from '../places'
import { PluginPrograms, type ProgramRequest } from '../programs'
import { PluginStops } from '../stops'

const RUN = 'process.run'

/** What a call that runs a program asked for. */
type AskedProgram = ReturnType<typeof checks.start>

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
  const folderOf = async (pluginId: string, { o, cwd }: AskedProgram): Promise<string> => {
    const { platform, plugins } = parts()
    const p = platform === 'win32' ? path.win32 : path.posix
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
    asked: AskedProgram,
  ): Promise<ProgramRequest> => {
    const { command, args, shell, env } = asked
    return {
      command,
      args,
      shell,
      env,
      cwd: await folderOf(context.pluginId, asked),
      line: commandLine(command, args, shell, (line) => parts().redact(line)),
    }
  }

  const calls: Record<string, PluginApiCall> = {
    'process.run': {
      permission: RUN,
      run: async (context, args) => {
        const still = stops.guard(context.pluginId)
        const asked = checks.run(args[0])
        const { input, timeoutMs } = asked
        const request = await requestOf(context, asked)
        context.record?.({ kind: 'command', target: request.line })
        const bytes = input === undefined ? null : Buffer.from(input, 'utf8')
        return engine().programs.run(context.pluginId, request, { input: bytes, timeoutMs }, still)
      },
    },
    'process.start': {
      permission: RUN,
      run: async (context, args) => {
        const still = stops.guard(context.pluginId)
        const request = await requestOf(context, checks.start(args[0]))
        context.record?.({ kind: 'command', target: request.line })
        return engine().programs.start(context.pluginId, request, still)
      },
    },
    'process.write': {
      permission: RUN,
      run: (context, args) => {
        const { id, bytes, end } = checks.write(args[0])
        engine().programs.write(context.pluginId, id, bytes, end)
      },
    },
    'process.kill': {
      permission: RUN,
      run: async (context, args) => {
        const { id, signal } = checks.kill(args[0])
        await engine().programs.kill(context.pluginId, id, signal)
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
