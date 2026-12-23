// What the user decides about a plugin on its page, beyond turning it on: how many sessions it may
// start, how freely those may work, and whether its rules may approve for the user. A plugin reads
// the first two and changes none of them, and they never travel to another computer.

import {
  WORKFLOW_PERMISSION_MODES,
  workflowPermissionRank,
  type ModeRank,
} from './permission-modes'

/**
 * `default` follows the mode the user's own new sessions start in, whatever it is.
 * `default-to-auto` does too and stops at Auto: what the user agreed to for a plugin installed
 * before there was a choice, which keeps it until they choose.
 */
export const PLUGIN_WIDEST_MODES = [
  'default',
  'default-to-auto',
  ...WORKFLOW_PERMISSION_MODES,
] as const
export type PluginWidestMode = (typeof PLUGIN_WIDEST_MODES)[number]

export interface PluginControls {
  /** How many sessions it started may work at once; null for no limit. */
  sessionsAtOnce: number | null
  /** How many sessions it may start in 24 hours; null for no limit. */
  sessionsPerDay: number | null
  /** The widest permission mode a session may have because of it. */
  widestMode: PluginWidestMode
  /** "Approve for me by its rules": an approval it gives answers the request. */
  approves: boolean
}

export const PLUGIN_CONTROLS_DEFAULT: Readonly<PluginControls> = {
  sessionsAtOnce: null,
  sessionsPerDay: null,
  widestMode: 'default',
  approves: false,
}

/** What a plugin has whose record holds no choice of the user's, as from before there was one. */
export const PLUGIN_CONTROLS_BEFORE: Readonly<PluginControls> = {
  ...PLUGIN_CONTROLS_DEFAULT,
  widestMode: 'default-to-auto',
}

/** The largest limit the user can type, so a number stays a number. */
export const PLUGIN_LIMIT_MAX = 1000

export function isPluginLimit(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= PLUGIN_LIMIT_MAX)
  )
}

export function isPluginWidestMode(value: unknown): value is PluginWidestMode {
  return typeof value === 'string' && (PLUGIN_WIDEST_MODES as readonly string[]).includes(value)
}

/** The controls of a stored record: what does not read allows no more than a record without any. */
export function parsePluginControls(value: unknown): PluginControls {
  const raw =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Partial<Record<keyof PluginControls, unknown>>)
      : {}
  return {
    sessionsAtOnce: isPluginLimit(raw.sessionsAtOnce) ? raw.sessionsAtOnce : null,
    sessionsPerDay: isPluginLimit(raw.sessionsPerDay) ? raw.sessionsPerDay : null,
    widestMode: isPluginWidestMode(raw.widestMode)
      ? raw.widestMode
      : PLUGIN_CONTROLS_BEFORE.widestMode,
    approves: raw.approves === true,
  }
}

/** The rank of the widest mode the user chose; null while it follows the user's own default. */
export function widestModeRank(mode: PluginWidestMode): ModeRank | null {
  if (mode === 'default' || mode === 'default-to-auto') return null
  return workflowPermissionRank(mode)
}

/** The widest modes the page offers: the one from before only while it is the one that is set. */
export function widestModesOffered(set: PluginWidestMode): PluginWidestMode[] {
  return PLUGIN_WIDEST_MODES.filter((mode) => mode !== 'default-to-auto' || mode === set)
}

/** The permissions with which a plugin sets how freely something works, up to its widest mode. */
export const WIDEST_MODE_PERMISSIONS = [
  'sessions.start',
  'sessions.control',
  'automation',
  'bots.manage',
  'settings.write',
] as const

/** Which controls a plugin's page shows, from what the installed version may do. */
export function controlsOffered(permissions: readonly string[]): {
  limits: boolean
  widestMode: boolean
  approves: boolean
} {
  return {
    limits: permissions.includes('sessions.start'),
    widestMode: WIDEST_MODE_PERMISSIONS.some((permission) => permissions.includes(permission)),
    approves: permissions.includes('requests.decide'),
  }
}

/** Whether two versions of a plugin ask for the same, in any order. */
export function samePermissions(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a)
  const right = new Set(b)
  return left.size === right.size && [...left].every((permission) => right.has(permission))
}

/**
 * The agents that wait for Kettu before they run a tool, whatever its permission, so a plugin's
 * `session.beforeTool` can stop it there. Every other agent tells Kettu of a tool only when it
 * asks for a permission or has started it.
 */
export const TOOL_STOP_AGENTS = ['claude-code', 'pi'] as const
