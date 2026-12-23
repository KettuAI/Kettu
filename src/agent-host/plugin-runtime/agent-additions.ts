// `agents.register`: agents a plugin adds. One is a program on this computer that speaks the Agent
// Client Protocol, which Kettu starts as it starts any other agent. What a plugin registered is
// kept in its folder, so its agents are there before its script runs, and they go when the plugin
// is turned off, removed or no longer has the permission.

import path from 'node:path'
import { pluginAgent, pluginAgentId, PLUGIN_AGENT_NAME } from '@shared/plugin-additions'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import { presetIconSvgDataUrl, PRESET_ICON_SVG_MAX_LENGTH } from '@shared/providers'
import type { AgentDefinition } from '../catalog'
import type { PluginHostParts } from '../host/plugin-domains'
import { options, text, type Args } from './args'
import { PluginQueue } from './plugin-queue'
import type { PluginStorage } from './storage'

const NAME_CHARS = 60
const COMMAND_CHARS = 1000
const ARG_CHARS = 4000
const LIST_MAX = 100
const ENV_CHARS = 32_000
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** An environment variable's text, or the plugin's own secret it is read from. */
type EnvValue = string | { secret: string }

/** What a plugin registered, as its folder keeps it. */
interface AgentAddition {
  name: string
  command: string
  args: string[]
  env: Record<string, EnvValue>
  icon: string | null
}

export interface RegisteredAgent {
  /** The id sessions and `agents.list` know it by. */
  agent: string
  /** Whether its command was found on this computer. */
  available: boolean
}

function argsOf(value: unknown): string[] {
  if (value === undefined) return []
  if (
    !Array.isArray(value) ||
    value.length > LIST_MAX ||
    !value.every(
      (item) => typeof item === 'string' && item.length <= ARG_CHARS && !item.includes('\0'),
    )
  ) {
    throw new Error(
      `args must be a list of at most ${LIST_MAX} texts of at most ${ARG_CHARS} characters`,
    )
  }
  return value as string[]
}

function commandOf(o: Readonly<Args>): string {
  const command = text(o, 'command', COMMAND_CHARS).trim()
  const inPath = !/[\s/\\]/.test(command)
  if (
    command.includes('\0') ||
    !(inPath || path.posix.isAbsolute(command) || path.win32.isAbsolute(command))
  ) {
    throw new Error(
      'command must be the name of a program, as "my-agent" is, or its whole path; what follows it goes into args',
    )
  }
  return command
}

export class PluginAgents {
  private readonly queue = new PluginQueue()

  constructor(
    private readonly parts: () => PluginHostParts,
    private readonly kept: PluginStorage,
  ) {}

  /** Adds an agent, or puts what the plugin says now in place of what it said before. */
  register(pluginId: string, input: unknown): Promise<RegisteredAgent> {
    const o = options(input, ['id', 'name', 'command', 'args', 'env', 'icon'], 'The agent')
    const id = this.idOf(o.id)
    const addition: AgentAddition = {
      name: text(o, 'name', NAME_CHARS).trim(),
      command: commandOf(o),
      args: argsOf(o.args),
      env: this.envOf(pluginId, o.env),
      icon: this.iconOf(o.icon),
    }
    return this.queue
      .run(pluginId, async () => {
        if (!this.allowed(pluginId)) throw new Error('The plugin has stopped')
        await this.kept.set(pluginId, id, addition)
        return this.add(pluginId, id, addition)
      })
      .then(async ({ found }) => {
        const status = await found
        return { agent: status.id, available: status.state !== 'not-installed' }
      })
  }

  unregister(pluginId: string, input: unknown): Promise<null> {
    const id = this.idOf(input)
    return this.queue.run(pluginId, async () => {
      await this.kept.delete(pluginId, id)
      await this.parts().agentRemoved(pluginAgentId(pluginId, id))
      return null
    })
  }

  /** The user changed a secret, which one of the plugin's agents may be started with. */
  changed(pluginId: string): Promise<void> {
    return this.settle(pluginId)
  }

  /**
   * Adds what a plugin registered, or takes it away from one that is off, gone or may not add
   * agents any more. An agent that is there and unchanged is left alone.
   */
  settle(pluginId: string): Promise<void> {
    return this.queue.run(pluginId, async () => {
      if (!this.allowed(pluginId)) {
        for (const id of this.of(pluginId)) await this.parts().agentRemoved(id)
        this.kept.forget(pluginId)
        return
      }
      for (const id of await this.kept.keys(pluginId)) {
        const addition = (await this.kept.get(pluginId, id)) as AgentAddition | null
        if (!addition || !PLUGIN_AGENT_NAME.test(id)) continue
        // Whether its program is there shows later: at the start the environment is not known yet.
        const { found } = await this.add(pluginId, id, addition)
        found.catch((error: unknown) =>
          this.parts().log(
            'warn',
            `Could not look for ${addition.name}: ${(error as Error).message}`,
          ),
        )
      }
    })
  }

  private async add(
    pluginId: string,
    id: string,
    addition: AgentAddition,
  ): Promise<{ found: Promise<AgentStatus> }> {
    const { agents, agentRemoved, plugins, secret, settings } = this.parts()
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries(addition.env)) {
      if (typeof value === 'string') env[name] = value
      else if (plugins.declaresSecret(pluginId, value.secret)) {
        const held = secret(pluginId, value.secret)
        if (held !== null) env[name] = held
      }
    }
    const def: AgentDefinition = {
      id: 'plugin',
      name: addition.name,
      registryId: '',
      plugin: {
        id: pluginId,
        name: plugins.titleOf(pluginId, settings.locale) ?? pluginId,
        icon: addition.icon,
      },
      launch: { kind: 'binary', command: addition.command, args: addition.args },
      launchEnv: env,
      install: { hint: 'detect.hint.pluginAgent', url: '' },
    }
    const agentId = pluginAgentId(pluginId, id)
    if (!agents.startsAs(agentId, def)) await agentRemoved(agentId)
    return { found: agents.addPluginAgent(agentId, def) }
  }

  private of(pluginId: string): AgentId[] {
    return this.parts()
      .agents.pluginAgents()
      .filter((id) => pluginAgent(id)?.pluginId === pluginId)
  }

  private allowed(pluginId: string): boolean {
    return this.parts().plugins.permissionsOf(pluginId).includes('agents.register')
  }

  private idOf(value: unknown): string {
    if (typeof value !== 'string' || !PLUGIN_AGENT_NAME.test(value)) {
      throw new Error(
        'id must be at most 24 lowercase letters, digits and "-", as "my-agent" is, and stay the same',
      )
    }
    return value
  }

  private iconOf(value: unknown): string | null {
    if (value === undefined || value === null) return null
    const url = presetIconSvgDataUrl(value)
    if (url === null) {
      throw new Error(
        `icon must be an SVG image as text, of at most ${PRESET_ICON_SVG_MAX_LENGTH} characters, that draws shapes only`,
      )
    }
    return url
  }

  private envOf(pluginId: string, value: unknown): Record<string, EnvValue> {
    if (value === undefined) return {}
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('env must be an object of variables')
    }
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > LIST_MAX) throw new Error(`env holds at most ${LIST_MAX} variables`)
    const env: Record<string, EnvValue> = {}
    for (const [name, item] of entries) {
      if (!ENV_NAME.test(name))
        throw new Error(`"${name.slice(0, 100)}" is not the name of a variable`)
      env[name] = this.envValue(pluginId, name, item)
    }
    return env
  }

  private envValue(pluginId: string, name: string, item: unknown): EnvValue {
    if (typeof item === 'string' && item.length <= ENV_CHARS && !item.includes('\0')) return item
    const key =
      typeof item === 'object' && item !== null && Object.keys(item).join() === 'secret'
        ? (item as { secret: unknown }).secret
        : null
    if (typeof key !== 'string') {
      throw new Error(
        `env.${name} must be text, or { secret: <key> } for one of the plugin's secrets`,
      )
    }
    if (!this.parts().plugins.declaresSecret(pluginId, key)) {
      throw new Error(
        `env.${name} names "${key.slice(0, 100)}", which is not a setting of type "secret" in the plugin's manifest`,
      )
    }
    return { secret: key }
  }
}
