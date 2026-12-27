// Auto-compaction settings catalog entries: per-agent threshold auto-compaction and host-level
// idle prompt-cache-expiry auto-compaction.

import {
  AGY_AUTO_COMPACT_SPEC,
  inCompactRange,
  takesAutoCompact,
  takesKettuAutoCompact,
} from './auto-compact'
import {
  DEFAULT_IDLE_COMPACT_LEAD_MINUTES,
  DEFAULT_IDLE_COMPACT_MIN_PERCENT,
  IDLE_COMPACT_LEAD_MINUTES,
  IDLE_COMPACT_MIN_PERCENTS,
  type IdleCompactLeadMinutes,
  type IdleCompactMinPercent,
} from './idle-release'
import { antigravityAutoCompactThreshold } from './settings'
import type { CatalogEntry, SettingOption } from './settings-catalog'

const ON_OFF: readonly SettingOption[] = [
  { value: true, label: { key: 'agentSettings.on' } },
  { value: false, label: { key: 'agentSettings.off' } },
]

export const compactEntries = {
  'agents.auto-compact': {
    section: 'agents',
    row: 'auto-compact',
    name: 'agents.autoCompact.name',
    description: 'agents.autoCompact.catalog',
    part: 'host',
    kind: 'info',
    item: 'agent',
    on: (ctx, item) => ctx.agents.some((a) => a.id === item && takesAutoCompact(a.id)),
  },
  'agents.antigravity-auto-compact': {
    section: 'agents',
    row: 'auto-compact',
    name: 'agents.autoCompact.name',
    description: 'agents.autoCompact.description.kettuThreshold',
    keywords: 'agents.autoCompact.keywords',
    part: 'host',
    access: 'change',
    kind: 'number',
    item: 'agent',
    on: (ctx, item) => ctx.agents.some((a) => a.id === item && takesKettuAutoCompact(a.id)),
    valueLabel: (value) => (value === false ? 'agents.autoCompact.off' : null),
    own: () => ({
      takes: `a whole percent from ${AGY_AUTO_COMPACT_SPEC.min} to ${AGY_AUTO_COMPACT_SPEC.max}, or false to turn off`,
      coerce: (value) => {
        if (value === false || value === 'off' || value === 'false') return { value: false }
        if (typeof value === 'number' && inCompactRange(AGY_AUTO_COMPACT_SPEC, value)) {
          return { value }
        }
        return {
          error: `must be false or a whole percent from ${AGY_AUTO_COMPACT_SPEC.min} to ${AGY_AUTO_COMPACT_SPEC.max}`,
        }
      },
    }),
    get: (file) => antigravityAutoCompactThreshold(file) ?? false,
    patch: (value) => ({
      agents: {
        antigravity: {
          autoCompactThreshold: value === false ? false : Number(value),
        },
      },
    }),
  },
  'agents.idle-compact': {
    section: 'agents',
    row: 'idle-compact',
    group: 'agents.idle.group',
    name: 'agents.idle.compact.name',
    description: 'agents.idle.compact.description',
    keywords: 'agents.idle.compact.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'open',
    warning: 'agentSettings.warning.idleCompact',
    kind: 'switch',
    options: ON_OFF,
    get: (file) => file.idleSessions.compact === true,
    patch: (value) => ({ idleSessions: { compact: value === true } }),
  },
  'agents.idle-compact-min-percent': {
    section: 'agents',
    row: 'idle-compact',
    group: 'agents.idle.group',
    name: 'agents.idle.compact.minPercent.name',
    description: 'agents.idle.compact.minPercent.description',
    keywords: 'agents.idle.compact.keywords',
    part: 'host',
    access: 'change',
    kind: 'choice',
    options: IDLE_COMPACT_MIN_PERCENTS.map((value) => ({
      value,
      label: { text: `${value}%` },
    })),
    get: (file) => file.idleSessions.compactMinPercent ?? DEFAULT_IDLE_COMPACT_MIN_PERCENT,
    patch: (value) => ({
      idleSessions: { compactMinPercent: Number(value) as IdleCompactMinPercent },
    }),
  },
  'agents.idle-compact-lead-minutes': {
    section: 'agents',
    row: 'idle-compact',
    group: 'agents.idle.group',
    name: 'agents.idle.compact.leadMinutes.name',
    description: 'agents.idle.compact.leadMinutes.description',
    keywords: 'agents.idle.compact.keywords',
    part: 'host',
    access: 'change',
    kind: 'choice',
    options: IDLE_COMPACT_LEAD_MINUTES.map((value) => ({
      value,
      label: { key: 'agents.idle.compact.leadMinutes.option', params: { minutes: String(value) } },
    })),
    get: (file) => file.idleSessions.compactLeadMinutes ?? DEFAULT_IDLE_COMPACT_LEAD_MINUTES,
    patch: (value) => ({
      idleSessions: { compactLeadMinutes: Number(value) as IdleCompactLeadMinutes },
    }),
  },
  'agents.idle-compact-short-cache': {
    section: 'agents',
    row: 'idle-compact',
    group: 'agents.idle.group',
    name: 'agents.idle.compact.shortCache.name',
    description: 'agents.idle.compact.shortCache.description',
    keywords: 'agents.idle.compact.keywords',
    part: 'host',
    access: 'change',
    kind: 'switch',
    options: ON_OFF,
    get: (file) => file.idleSessions.compactShortCache === true,
    patch: (value) => ({ idleSessions: { compactShortCache: value === true } }),
  },
} satisfies Record<string, CatalogEntry>
