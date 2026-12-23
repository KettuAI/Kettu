// What names a plugin to another one, and the functions a plugin offers others.
//
// A Marketplace plugin is `<publisher>/<name>`, as its page in the Marketplace says. One from
// GitHub or a folder has no publisher anybody checked, so its name starts with where it is from
// and a colon, which no publisher's handle has: it can never pass for a Marketplace plugin.

import type { PluginToolSchema } from './plugins'

/** The token that wakes a plugin for a call from another one. */
export const PROVIDES_TRIGGER = 'provides'
export const PLUGIN_FUNCTION_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/

/** A function the plugin's script exports for other plugins. */
export interface PluginProvide {
  name: string
  description: string
  /** What its argument must be; absent when it takes any JSON value. */
  inputSchema?: PluginToolSchema
}

const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const REPO_PART = /^[a-z0-9_.-]{1,100}$/

export type PluginAddressParts =
  | { kind: 'kettu'; publisher: string; name: string }
  | { kind: 'github'; owner: string; repo: string; path: string }
  | { kind: 'local'; name: string }

/** Reads a plugin's name; null for a text that is not one. Capitals make no difference. */
export function parsePluginAddress(value: unknown): PluginAddressParts | null {
  if (typeof value !== 'string' || value.length > 500) return null
  const text = value.trim().toLowerCase()
  if (text.startsWith('local:')) {
    const name = text.slice('local:'.length)
    return REPO_PART.test(name) ? { kind: 'local', name } : null
  }
  if (text.startsWith('github:')) {
    const [owner = '', repo = '', ...rest] = text.slice('github:'.length).split('/')
    const parts = [owner, repo, ...rest]
    return parts.every((part) => REPO_PART.test(part) && !/^\.+$/.test(part))
      ? { kind: 'github', owner, repo, path: rest.join('/') }
      : null
  }
  const [publisher = '', name = '', ...rest] = text.replace(/^@/, '').split('/')
  return rest.length === 0 && HANDLE.test(publisher) && HANDLE.test(name)
    ? { kind: 'kettu', publisher, name }
    : null
}

export function pluginAddress(parts: PluginAddressParts): string {
  switch (parts.kind) {
    case 'kettu':
      return `${parts.publisher}/${parts.name}`
    case 'github':
      return `github:${[parts.owner, parts.repo, parts.path].filter((part) => part !== '').join('/')}`
    case 'local':
      return `local:${parts.name}`
  }
}

/** A plugin this one needs, as the consent and the plugin's page show it. */
export interface PluginRequirement {
  /** What names it. */
  plugin: string
  /** `unavailable` when it is not installed and could not be read to be installed. */
  state: 'installed' | 'off' | 'missing' | 'unavailable'
  title: string | null
  /** The installed plugin's id. */
  pluginId: string | null
}
