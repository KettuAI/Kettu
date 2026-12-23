// What a plugin's script may call on the agent host, and the one check every call goes through.

import type { GitStatus } from '@shared/git'
import { networkDomain, type InstalledKettuPlugin } from '@shared/plugins'
import type { PluginActivityFact } from './activity'

/**
 * The permission a call needs: null for none, `network` for any `network:<domain>` permission
 * (the call checks the domain itself), exactly the one named, or any one of a list, where the call
 * itself holds each to what it allows.
 */
export type CallPermission = string | readonly string[] | null

export interface PluginCallContext {
  pluginId: string
  /** What the installed version of the plugin declares, which the user agreed to. */
  permissions: readonly string[]
  /** Whether the installed plugin declares `syncBackend`. */
  syncBackend?: boolean
  /** Keeps what the call reached, for the plugin's page. */
  record?: (fact: PluginActivityFact) => void
}

export interface PluginApiCall {
  permission: CallPermission
  /** `args` come from the plugin's script: validate each one. */
  run(context: PluginCallContext, args: unknown[]): unknown
}

/** The permission a plugin lacks for a call, as the error names it; null when it has it. */
export function missingPermission(
  permission: CallPermission,
  granted: readonly string[],
): string | null {
  if (permission === null) return null
  if (typeof permission !== 'string') {
    return permission.some((item) => granted.includes(item)) ? null : permission.join('" or "')
  }
  if (permission === 'network') {
    return granted.some(
      (item) => item === 'network.custom' || item === 'network:*' || networkDomain(item) !== null,
    )
      ? null
      : 'network:<domain>'
  }
  return granted.includes(permission) ? null : permission
}

/** The domains the plugin's network permissions name, as written. */
export function grantedDomains(granted: readonly string[]): string[] {
  return granted.flatMap((item) => {
    const domain = networkDomain(item)
    return domain === null ? [] : [domain]
  })
}

/** What a part of Kettu adds to a plugin's page, beside what the plugin's record says. */
export type PluginPageParts = Pick<InstalledKettuPlugin, 'listeners' | 'background' | 'shortcuts'>

/**
 * The calls of one part of Kettu, with what it must clean up. A part lives in a module of its own
 * under `domains/`, and `host/plugin-domains.ts` lists them all.
 */
export interface PluginDomain {
  calls: Readonly<Record<string, PluginApiCall>>
  /**
   * The host has loaded what it keeps, before any script runs or session starts. `ready` is when
   * the rest of its start-up is done too, from which on plugins may work by themselves.
   */
  start?(ready: Promise<void>): Promise<void>
  /**
   * Which plugins are installed or on, or the version of one, may have changed, and the scripts
   * that may run are listed again. Never before `start` is done.
   */
  listed?(): Promise<void>
  /** The user changed a setting or secret of a plugin, or opened its listeners to the network. */
  changed?(pluginId: string, what: 'settings' | 'lan'): Promise<void>
  page?(pluginId: string): PluginPageParts
  /** The plugin's script is loaded; also called again while it stays so. */
  loaded?(pluginId: string): void
  /** The plugin's script is no longer loaded: what it opened, started or listens on ends here. */
  stopped?(pluginId: string): void
  /** The host is going away; it waits a short while for what a promise stands for. */
  dispose?(): void | Promise<void>
  /** The Git service saw a repository it watches change. */
  gitChanged?(status: GitStatus): void | Promise<void>
}
