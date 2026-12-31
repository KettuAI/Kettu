// Kettu's own tools for a plugin: the ones agents get from Kettu's MCP service, run through the
// same code, by a caller of the plugin's own. `@shared/plugin-tools` says which permission each
// tool needs. That permission, which the user agreed to when they installed the plugin, stands in
// for the card an agent's session would show; every other check of a tool holds as it does there.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpToolGroup } from '@shared/agent-host'
import { redactLogText } from '@shared/log/process-log'
import { pluginCallerId } from '@shared/plugin-caller'
import { TOOL_CLOSED, pluginToolRule, type ToolRule } from '@shared/plugin-tools'
import { isPluginToolName, pluginStarter } from '@shared/plugins'
import { proxyTarget } from '@shared/proxy-text'
import { CATALOG, parseToolId } from '@shared/settings-catalog'
import { TOOL_GROUPS } from '../artifacts/tool-groups'
import type { Caller } from '../artifacts/tools'
import type { PluginActivityFact } from './activity'
import type { PluginCallContext } from './call'
import { HeldParts, type HeldPart, type ReadPart } from './held-parts'
import type { SessionStarts } from './session-starts'
import { checkArguments, type ToolArgumentsDeps } from './tool-arguments'
import type { CallPlace } from './tool-files'
import { entries, need, type ToolInput as Input } from './tool-input'

/** A tool as `tools.list` describes it. */
export interface PluginKettuTool {
  name: string
  title: string
  description: string
  inputSchema: Tool['inputSchema']
  group: McpToolGroup
  permission: string
  /** It changes nothing. */
  readOnly: boolean
  /** It runs only in a call that names the session it is for. */
  needsSession: boolean
}

/** What a tool answered: its text and data as an agent gets them, larger things to read in parts. */
export interface PluginKettuToolResult {
  text: string
  /** The answer as data, for a tool that gives it; null when it does not, or is held in `parts`. */
  data: unknown
  /** The tool ran and says it could not do what it was asked; `text` says why. */
  failed: boolean
  parts: HeldPart[]
}

export interface PluginToolCallOptions {
  /** A project's folder or key; null for none. */
  project?: string | null
  /** A session the plugin works for now. */
  session?: string
  asChild?: boolean
}

export interface KettuToolsDeps {
  service: {
    toolsForPlugins(): Tool[]
    callForPlugin(
      caller: Caller,
      name: string,
      input: unknown,
      signal: AbortSignal,
    ): Promise<CallToolResult>
    releasePlugin(callerId: string): void
  }
  titleOf(pluginId: string): string | null
  /** The folder of the project a plugin names; throws when there is none. */
  project(ref: string): Promise<string>
  canParent?: (pluginId: string, sessionId: string, hasControl: boolean) => boolean
  /** Whether the plugin works for the session now. */
  worksFor(pluginId: string, sessionId: string): boolean
  /** The project and the folder of a session. */
  session(sessionId: string): { project: string; folder: string | null }
  /** What the user calls the project of a session; null for a session that is not here. */
  sessionName(sessionId: string): string | null
  /** What the user calls the project at a folder. */
  projectName(folder: string): string
  /** What a call's arguments are checked against. */
  arguments: ToolArgumentsDeps
  /** The sessions plugins started, against the limits the user set. */
  starts: Pick<SessionStarts, 'reserve'>
  /** The name of the plugin that keeps memories under this id; null when none does. */
  memoryBackend(id: string): string | null
}

/** One load of a plugin's script, whose calls share a caller until the script is unloaded. */
interface Load {
  callerId: string
  stop: AbortController
  running: Set<Promise<unknown>>
}

/** What an answer may hold itself, in characters of JSON; the rest waits to be read. */
const INLINE_CHARS = 300_000
const COMMAND_CHARS = 400
const STOPPED = 'The plugin was turned off'
const SUBJECT_CHARS = 200

/** Tools whose call is about a session, which the plugin's page names by its project. */
const SESSION_GROUPS: ReadonlySet<McpToolGroup | undefined> = new Set(['sessions', 'genui'])

/** What a call was about, as the user knows it: a site, a title, an id. Never what it said. */
function subjectOf(input: Input): string {
  for (const key of SUBJECTS) {
    const value = input[key]
    if (typeof value !== 'string' || value.trim() === '') continue
    if (key !== 'url') return value
    const url = URL.parse(value)
    return url ? url.host || url.protocol : ''
  }
  return ''
}

const SUBJECTS = [
  'url',
  'title',
  'name',
  'id',
  'bot',
  'routine',
  'workflow_id',
  'server',
  'deviceId',
  'app',
  'terminalId',
]

/** Where a call works: the project it names, or the session it is for unless it names none. */
function callPlace({ project, session }: PluginToolCallOptions): CallPlace {
  if (typeof project === 'string') return { project }
  return session === undefined || project === null ? null : { session }
}

export class KettuTools {
  private readonly loads = new Map<string, Load>()
  private readonly held = new HeldParts()
  private nextLoad = 1

  constructor(private readonly deps: KettuToolsDeps) {}

  /** The tools the plugin's permissions cover, as they are on this computer now. */
  list(context: PluginCallContext): PluginKettuTool[] {
    return this.deps.service.toolsForPlugins().flatMap((tool) => {
      const group = TOOL_GROUPS.get(tool.name)
      const rule = pluginToolRule(tool.name, group)
      if (!group || 'closed' in rule || !context.permissions.includes(rule.permission)) return []
      return [
        {
          name: tool.name,
          title: tool.title ?? tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
          group,
          permission: rule.permission,
          readOnly: tool.annotations?.readOnlyHint === true,
          needsSession: rule.session === true,
        },
      ]
    })
  }

  async call(
    context: PluginCallContext,
    name: string,
    input: Input,
    options: PluginToolCallOptions,
  ): Promise<PluginKettuToolResult> {
    const rule = this.allowed(context, name)
    const { pluginId } = context
    const { session } = options
    if (options.asChild === true) {
      if (name !== 'start_session' || !session?.trim()) {
        throw new Error('asChild applies only to "start_session" and requires { session }')
      }
      const ctrl = context.permissions.includes('sessions.control')
      if (!this.deps.worksFor(pluginId, session) && !this.deps.canParent?.(pluginId, session, ctrl))
        throw new Error('With asChild, session must name a calling, started, or controlled parent')
    } else if (session !== undefined && !this.deps.worksFor(pluginId, session)) {
      throw new Error(
        'session may name only the session whose agent called this plugin’s tool, given as the ' +
          'tool function’s second argument, and only while that call runs',
      )
    }
    if (rule.session && session === undefined) {
      throw new Error(
        `"${name}" shows something in a session. Call it while one of this plugin’s own agent ` +
          'tools runs, with { session } from the tool function’s second argument.',
      )
    }
    // Taken before anything is waited for, so a call never opens something for a script that ended.
    const load = this.loadOf(pluginId)
    const at = rule.session ? { session: session! } : callPlace(options)
    const place = await this.placeOf(at)
    const given = await checkArguments(context, name, input, at, this.deps.arguments)
    if (load.stop.signal.aborted) throw new Error(STOPPED)
    const caller: Caller = {
      sessionId: load.callerId,
      project: place.project,
      ...(place.folder && place.folder !== place.project ? { folder: place.folder } : {}),
      external: {
        starterId: pluginStarter(pluginId),
        label: this.deps.titleOf(pluginId) ?? 'A plugin',
        transport: 'plugin',
        ...(options.asChild && session ? { parentSessionId: session } : {}),
      },
    }
    if (rule.session) {
      caller.sessionId = session!
      delete caller.external
    }
    const slot = name === 'start_session' ? this.deps.starts.reserve(pluginId) : null
    const run = this.deps.service.callForPlugin(caller, name, given, load.stop.signal)
    load.running.add(run)
    let started: string | null = null
    try {
      const result = await run
      const id = slot && result.isError !== true ? result.structuredContent?.id : undefined
      if (typeof id === 'string') {
        started = id
        slot?.commit(id)
      }
      if (load.stop.signal.aborted) throw new Error(STOPPED)
      return this.answer(pluginId, result)
    } catch (error) {
      // The service's own errors carry the code of its protocol in front of what they say.
      throw new Error((error as Error).message.replace(/^MCP error -?\d+: /, ''), { cause: error })
    } finally {
      slot?.release()
      load.running.delete(run)
      const about = { session: started ?? session, project: place.project }
      for (const fact of this.factsOf(name, given, about)) context.record?.(fact)
    }
  }

  /** A part of something a call's answer held back. */
  read(context: PluginCallContext, id: string, offset: number, length?: number): ReadPart {
    return this.held.read(context.pluginId, id, offset, length)
  }

  /**
   * The plugin's script is no longer loaded: what it opened closes, and what a call that still
   * runs opens closes once that call has ended.
   */
  stopped(pluginId: string): void {
    this.held.clear(pluginId)
    const load = this.loads.get(pluginId)
    if (!load) return
    this.loads.delete(pluginId)
    load.stop.abort(new Error(STOPPED))
    this.deps.service.releasePlugin(load.callerId)
    if (load.running.size === 0) return
    void Promise.allSettled([...load.running]).then(() =>
      this.deps.service.releasePlugin(load.callerId),
    )
  }

  private loadOf(pluginId: string): Load {
    let load = this.loads.get(pluginId)
    if (!load) {
      load = {
        callerId: pluginCallerId(pluginId, this.nextLoad++),
        stop: new AbortController(),
        running: new Set(),
      }
      this.loads.set(pluginId, load)
    }
    return load
  }

  /** The rule of a tool the plugin may call now; throws with what stands in the way. */
  private allowed(
    context: PluginCallContext,
    name: string,
  ): Extract<ToolRule, { permission: unknown }> {
    const group = isPluginToolName(name) ? 'plugins' : TOOL_GROUPS.get(name)
    if (group === undefined) {
      throw new Error(`There is no tool "${name}". tools.list() gives the ones you may call.`)
    }
    const rule = pluginToolRule(name, group)
    if ('closed' in rule) {
      const instead = rule.instead ? ` Use ${rule.instead} instead.` : ''
      throw new Error(`"${name}" is closed to plugins: ${TOOL_CLOSED[rule.closed]}.${instead}`)
    }
    need(context.permissions, rule.permission, `"${name}"`)
    if (!this.deps.service.toolsForPlugins().some((tool) => tool.name === name)) {
      throw new Error(
        `"${name}" is not available: the user turned it off in Kettu, or this computer does not ` +
          'have what it needs. tools.list() gives the tools that are available now.',
      )
    }
    return rule
  }

  private async placeOf(at: CallPlace): Promise<{ project: string; folder: string | null }> {
    if (at === null) return { project: '', folder: null }
    if ('session' in at) return this.deps.session(at.session)
    return { project: await this.deps.project(at.project), folder: null }
  }

  private answer(pluginId: string, result: CallToolResult): PluginKettuToolResult {
    const parts: HeldPart[] = []
    const texts: string[] = []
    for (const item of result.content) {
      if (item.type === 'text') texts.push(item.text)
      else if (item.type === 'image' || item.type === 'audio') {
        const bytes = Buffer.from(item.data, 'base64')
        parts.push(this.held.keep(pluginId, item.type, item.mimeType, bytes))
      }
    }
    let text = texts.join('\n\n')
    if (JSON.stringify(text).length > INLINE_CHARS) {
      parts.push(this.held.keep(pluginId, 'text', 'text/plain', text))
      text = `${text.slice(0, INLINE_CHARS / 6)}\n[Cut here: the whole text is in parts.]`
    }
    let data: unknown = result.structuredContent ?? null
    const json = data === null ? '' : JSON.stringify(data)
    if (json.length > INLINE_CHARS) {
      parts.push(this.held.keep(pluginId, 'data', 'application/json', json))
      data = null
    }
    return { text, data, failed: result.isError === true, parts }
  }

  /** What the plugin's page says of a call: what it reached, never what it said or got. */
  private factsOf(
    name: string,
    input: Input,
    about: { session: string | undefined; project: string },
  ): PluginActivityFact[] {
    const mask = (value: string, max: number): string =>
      redactLogText(value.replace(/\s+/g, ' ').trim()).slice(0, max)
    const subject = mask(
      SESSION_GROUPS.has(TOOL_GROUPS.get(name))
        ? this.sessionOf(input, about)
        : subjectOf(name === 'handoff_to_bot' ? { bot: input.bot } : input),
      SUBJECT_CHARS,
    )
    const tool: PluginActivityFact = {
      kind: 'tool',
      target: subject === '' ? name : `${name}: ${subject}`,
    }
    const command = name === 'terminal_input' && input.enter === true ? input.text : input.command
    if (typeof command === 'string') {
      const where = name === 'ssh_exec' && subject !== '' ? `${subject}: ` : ''
      return [{ kind: 'command', target: `${where}${mask(command, COMMAND_CHARS)}` }]
    }
    switch (name) {
      case 'start_session':
        return [{ kind: 'session', target: subject === '' ? 'A new session' : subject }]
      case 'send_message':
      case 'stop_session':
      case 'rename_session':
      case 'archive_session':
      case 'unarchive_session':
      case 'switch_session_agent':
        return [{ kind: 'session', target: subject }]
      case 'change_settings':
      case 'switch_extension':
      case 'switch_mcp_servers':
        return entries(input.changes).map((change) => {
          const goesTo = name === 'change_settings' ? this.goesTo(change) : null
          const what = String(change.id ?? change.server ?? name)
          return {
            kind: 'setting',
            target: mask(goesTo === null ? what : `${what}: ${goesTo}`, SUBJECT_CHARS),
          }
        })
      case 'install_extension':
        return [
          {
            kind: 'setting',
            target: `${name}: ${mask(String(input.id ?? input.source ?? ''), SUBJECT_CHARS)}`,
          },
        ]
      case 'browser_upload_file':
        return [
          tool,
          ...(Array.isArray(input.paths) ? input.paths : []).map((file) => ({
            kind: 'file-read' as const,
            target: mask(String(file), COMMAND_CHARS),
          })),
        ]
      default:
        return [tool]
    }
  }

  /**
   * The session a call was about, by its project: its title says what the user works on. One on
   * another computer goes by its id.
   */
  private sessionOf(input: Input, about: { session: string | undefined; project: string }): string {
    const id = about.session ?? (typeof input.id === 'string' ? input.id : undefined)
    const own = id === undefined ? null : this.deps.sessionName(id)
    if (own !== null) return own
    if (id !== undefined && about.session === undefined) return id
    const asked = typeof input.project === 'string' ? input.project : about.project
    return asked === '' ? '' : this.deps.projectName(asked)
  }

  /** Who gets the user's data by a setting's new value; null for a setting that sends none. */
  private goesTo({ id, value }: Input): string | null {
    const row = typeof id === 'string' ? parseToolId(id) : null
    if (!row || !CATALOG[row.id].sendsData) return null
    if (CATALOG[row.id].store !== 'memory') {
      return typeof value === 'string' ? proxyTarget(value) : null
    }
    if (typeof value !== 'string') return 'as the default'
    return value === 'builtin' ? 'Kettu' : (this.deps.memoryBackend(value) ?? value)
  }
}
