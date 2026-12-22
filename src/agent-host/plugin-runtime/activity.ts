// What a plugin did, as its calls report it: facts for the user to read on the plugin's page, never
// the contents of a file, a request or a message, and never a secret. The gate in `client.ts` hands
// each call a `record` that goes here, so a call says what it reached once it knows.

export const PLUGIN_ACTIVITY_KINDS = [
  'network', // a host it connected to
  'listen', // a request its own listener answered
  'command', // a program it started
  'file-read',
  'file-write',
  'git', // a change it made with Git
  'session', // a session it started, messaged or changed
  'approval', // a request it answered or decided
  'tool', // one of Kettu's own tools it used
  'model', // a model it asked
  'setting', // a setting or an extension it changed
  'plugin', // another plugin it called
  'system', // a notification, the clipboard, a link it opened
] as const
export type PluginActivityKind = (typeof PLUGIN_ACTIVITY_KINDS)[number]

export interface PluginActivityFact {
  kind: PluginActivityKind
  /** What it was done to, as the user knows it: a host name, a path, a command line, a title. */
  target: string
  /** Bytes, for what moves data. */
  sent?: number
  received?: number
  /** Tokens, for a model it asked. */
  tokens?: number
}

export interface PluginActivitySink {
  record(pluginId: string, fact: PluginActivityFact): void
}

export const PLUGIN_ACTIVITY_TARGET_CHARS = 500

/** What one plugin did to one target since the host started, all its calls counted together. */
export interface PluginActivityEntry extends PluginActivityFact {
  count: number
  lastAt: number
}

/** Counts what plugins did: one entry for each kind and target, however often it is reached. */
export class PluginActivity implements PluginActivitySink {
  private readonly plugins = new Map<string, Map<string, PluginActivityEntry>>()

  constructor(private readonly now: () => number = Date.now) {}

  record(pluginId: string, fact: PluginActivityFact): void {
    const target = fact.target.slice(0, PLUGIN_ACTIVITY_TARGET_CHARS)
    const key = `${fact.kind}\n${target}`
    let entries = this.plugins.get(pluginId)
    if (!entries) {
      entries = new Map()
      this.plugins.set(pluginId, entries)
    }
    const kept = entries.get(key)
    const add = (was: number | undefined, more: number | undefined): number | undefined =>
      more === undefined ? was : (was ?? 0) + more
    const entry: PluginActivityEntry = {
      kind: fact.kind,
      target,
      count: (kept?.count ?? 0) + 1,
      lastAt: this.now(),
    }
    for (const total of ['sent', 'received', 'tokens'] as const) {
      const sum = add(kept?.[total], fact[total])
      if (sum !== undefined) entry[total] = sum
    }
    entries.set(key, entry)
  }

  /** What a plugin did, the latest first. */
  list(pluginId: string): PluginActivityEntry[] {
    return [...(this.plugins.get(pluginId)?.values() ?? [])].sort((a, b) => b.lastAt - a.lastAt)
  }

  clear(pluginId: string): void {
    this.plugins.delete(pluginId)
  }
}
