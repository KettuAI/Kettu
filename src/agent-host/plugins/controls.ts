// What the user decides about a plugin on its page, as its record keeps it, and what an update does
// to it.

import type { PluginNoticeKind } from '@shared/plugin-channels'
import {
  PLUGIN_CONTROLS_BEFORE,
  samePermissions,
  type PluginControls,
} from '@shared/plugin-controls'
import type { AgentId } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { PluginRecord } from './store'

/** A record without any is of a plugin installed before, which keeps what the user agreed to then. */
export function controlsOf(record: PluginRecord | undefined): Readonly<PluginControls> {
  return record?.controls ?? PLUGIN_CONTROLS_BEFORE
}

/** Puts what the user changed in the record; false when that is how it was. */
export function changeControls(record: PluginRecord, change: Partial<PluginControls>): boolean {
  const next = { ...controlsOf(record), ...change }
  // Nothing can be allowed ahead of time for a version that does not ask for it.
  if (!record.contents.permissions.includes('requests.decide')) next.approves = false
  if (JSON.stringify(next) === JSON.stringify(record.controls)) return false
  record.controls = next
  return true
}

/** Puts the agents the plugin's tools go to in the record; false when that is how it was. */
export function changeToolAgents(
  record: PluginRecord,
  agents: 'all' | readonly AgentId[],
): boolean {
  const next = agents === 'all' ? 'all' : [...new Set(agents)]
  if (JSON.stringify(next) === JSON.stringify(record.toolAgents)) return false
  record.toolAgents = next
  return true
}

/** Puts the kinds of notice that go to a channel in the record; false when that is how it was. */
export function changeChannelKinds(
  record: PluginRecord,
  channel: string,
  kinds: readonly PluginNoticeKind[],
): boolean {
  if (!(record.contents.channels ?? []).some((item) => item.id === channel)) {
    throw new HostError('invalid_params', t('plugins.noChannel', { channel }))
  }
  const picked = [...new Set(kinds)]
  const before = record.channelKinds[channel] ?? []
  if (picked.length === before.length && picked.every((kind) => before.includes(kind))) return false
  if (picked.length === 0) delete record.channelKinds[channel]
  else record.channelKinds[channel] = picked
  return true
}

/**
 * The user let the rules of a version approve for them: one that may do something else has to be
 * allowed again.
 */
export function recheckApproval(record: PluginRecord, before: readonly string[]): void {
  if (!record.controls?.approves) return
  if (samePermissions(before, record.contents.permissions)) return
  record.controls = { ...record.controls, approves: false }
}

/** What the plugin runtime reads of the user's choices, for what calls and answers may do. */
export class PluginChoices {
  constructor(private readonly record: (id: string) => PluginRecord | undefined) {}

  of(id: string): Readonly<PluginControls> {
    return controlsOf(this.record(id))
  }

  limits(id: string): { atOnce: number | null; perDay: number | null } {
    const { sessionsAtOnce, sessionsPerDay } = this.of(id)
    return { atOnce: sessionsAtOnce, perDay: sessionsPerDay }
  }

  /** The plugins in the order they were installed. */
  inOrder<T extends { id: string }>(plugins: readonly T[]): T[] {
    const at = (id: string): number => this.record(id)?.installedAt ?? Infinity
    return [...plugins].sort((a, b) => at(a.id) - at(b.id) || a.id.localeCompare(b.id))
  }
}
