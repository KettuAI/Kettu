// Calls between plugins. A plugin offers the functions its manifest names under `provides`, and
// another one calls them by the plugin's name. The called plugin works with its own permissions
// and is told who calls. A call that would come back to a plugin still waiting for an answer is
// refused, since both would wait for each other, and so is a chain of too many plugins.

import { PROVIDES_TRIGGER, parsePluginAddress, pluginAddress } from '@shared/plugin-names'
import { PluginRequestError } from '@shared/plugin-host'
import type { PluginHostParts } from '../../host/plugin-domains'
import { addressOf, pluginNamed } from '../../plugins/requirements'
import type { PluginRecord } from '../../plugins/store'
import type { PluginCallContext, PluginDomain } from '../call'
import { checkToolArguments } from '../tools'

/** The most plugins that wait for one another in a row. */
const MAX_DEPTH = 4

/** Who waits for whom right now, by plugin id. */
export class WaitingCalls {
  private readonly calls = new Set<{ from: string; to: string }>()

  /** Whether `from` waits for `to`, on its own or through others. */
  waits(from: string, to: string, seen: Set<string> = new Set()): boolean {
    if (from === to) return true
    if (seen.has(from)) return false
    seen.add(from)
    return [...this.calls].some((call) => call.from === from && this.waits(call.to, to, seen))
  }

  /** How many plugins in a row wait for this one. */
  depth(pluginId: string): number {
    const callers = [...this.calls].filter((call) => call.to === pluginId)
    return callers.length === 0 ? 0 : 1 + Math.max(...callers.map((call) => this.depth(call.from)))
  }

  async during<T>(from: string, to: string, run: () => Promise<T>): Promise<T> {
    const call = { from, to }
    this.calls.add(call)
    try {
      return await run()
    } finally {
      this.calls.delete(call)
    }
  }
}

/** What a called function is told of the plugin that calls it. */
export function callerOf(record: PluginRecord): {
  publisher: string | null
  name: string
  plugin: string
} {
  const address = addressOf(record)
  const parts = parsePluginAddress(address)
  return parts?.kind === 'kettu'
    ? { publisher: parts.publisher, name: parts.name, plugin: pluginAddress(parts) }
    : {
        publisher: null,
        name: record.contents.name,
        plugin: address ?? `local:${record.contents.name}`,
      }
}

function reasonOf(error: unknown): string {
  if (!(error instanceof PluginRequestError)) return (error as Error).message
  switch (error.code) {
    case 'failed':
      return error.message.replace(/^Error: /, '')
    case 'timeout':
      return 'it did not answer in time'
    case 'crashed':
      return 'it was stopped for using too much time or memory'
    case 'disabled':
      return 'it was turned off after it crashed too often'
    case 'unavailable':
    case 'not_active':
      return 'it could not be started'
    default:
      return error.message
  }
}

export function pluginCallsDomain(parts: () => PluginHostParts): PluginDomain {
  const waiting = new WaitingCalls()

  const call = async (
    context: PluginCallContext,
    plugin: unknown,
    fn: unknown,
    input: unknown,
  ): Promise<unknown> => {
    const { plugins, pluginHost, activity } = parts()
    const address = parsePluginAddress(plugin)
    if (!address) {
      throw new Error(
        'Name the plugin as "<publisher>/<name>", "github:<owner>/<repo>" or "local:<name>"',
      )
    }
    const name = pluginAddress(address)
    const records = plugins.records()
    const own = records.find((record) => record.id === context.pluginId)
    const called = pluginNamed(records, name)
    if (!own) throw new Error('The plugin is not installed')
    if (!called) {
      throw new Error(`${name} is not installed; list it under requires to have it installed`)
    }
    if (!called.enabled) throw new Error(`${name} is turned off`)
    const provides = called.contents.provides ?? []
    const offered = provides.find((item) => item.name === fn)
    if (!offered) {
      const names = provides.map((item) => item.name).join(', ')
      throw new Error(
        `${name} offers no function ${JSON.stringify(fn)?.slice(0, 100)}; ` +
          (names === '' ? 'it offers none' : `it offers ${names}`),
      )
    }
    let argument = input ?? null
    if (offered.inputSchema) {
      const checked = checkToolArguments(offered.inputSchema, input)
      if ('error' in checked) throw new Error(`${name} ${offered.name}: ${checked.error}`)
      argument = checked.value
    }
    if (called.id === own.id) throw new Error('A plugin calls its own functions in its script')
    if (waiting.waits(called.id, own.id)) {
      throw new Error(
        `${name} is waiting for this plugin, so both would wait for each other; answer it first`,
      )
    }
    if (waiting.depth(own.id) >= MAX_DEPTH) {
      throw new Error(`Too many plugins wait for one another; at most ${MAX_DEPTH} may in a row`)
    }
    context.record?.({ kind: 'plugin', target: called.contents.title })
    activity.record(called.id, { kind: 'called', target: own.contents.title })
    return waiting.during(own.id, called.id, async () => {
      try {
        await parts().wake(called.id, PROVIDES_TRIGGER)
        return await pluginHost.call(called.id, offered.name, [argument, { from: callerOf(own) }])
      } catch (error) {
        throw new Error(`${name} ${offered.name} failed: ${reasonOf(error)}`, { cause: error })
      }
    })
  }

  return {
    calls: {
      'plugins.call': {
        permission: 'plugins.call',
        run: (context, [plugin, fn, input]) => call(context, plugin, fn, input),
      },
    },
  }
}
