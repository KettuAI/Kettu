// What a plugin did, as the host counts it and the user reads it on the plugin's page, and the
// shortened form of it a report may carry. Facts only: never the contents of a file, a request or
// a message, and never a secret.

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
  'called', // another plugin that called it
  'system', // a notification, the clipboard, a link it opened
] as const
export type PluginActivityKind = (typeof PLUGIN_ACTIVITY_KINDS)[number]

export function isPluginActivityKind(value: unknown): value is PluginActivityKind {
  return PLUGIN_ACTIVITY_KINDS.includes(value as PluginActivityKind)
}

export interface PluginActivityFact {
  kind: PluginActivityKind
  /** What it was done to, as the user knows it: a host name, a path, a command line, a title. */
  target: string
  /** How often; once by default. Zero adds bytes or tokens to what was counted already. */
  count?: number
  /** Bytes, for what moves data. */
  sent?: number
  received?: number
  /** Tokens, for a model it asked. */
  tokens?: number
}

export const PLUGIN_ACTIVITY_TARGET_CHARS = 500

/** What one plugin did to one target, all its calls counted together. */
export interface PluginActivityEntry extends PluginActivityFact {
  count: number
  firstAt: number
  lastAt: number
}

/**
 * The target of the one entry of a kind that counts everything past the entries kept apart, so a
 * plugin that reaches a new target every second still has a list that opens.
 */
export const PLUGIN_ACTIVITY_OTHERS = '*'

/** Most entries a report carries: what reads as a whole, the most used kept. */
export const PLUGIN_REPORT_ENTRIES = 200
const REPORT_TARGET_CHARS = 200

/** What other plugins did to a plugin says nothing of what it did, so a report leaves it out. */
type PluginReportKind = Exclude<PluginActivityKind, 'called'>

/** One line of the activity in a report: a shortened target, and no title of a session. */
export interface PluginReportEntry {
  kind: PluginReportKind
  /** Absent where the target is private: a session, a request. */
  target?: string
  count: number
  sent?: number
  received?: number
  tokens?: number
  firstAt: number
  lastAt: number
}

/** The host of an address, or the text up to its path when it does not read as one. */
function hostOf(target: string): string {
  const rest = target.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^/@\s]*@/, '')
  return rest.split(/[/?#\s]/, 1)[0] ?? ''
}

/** The program a command line starts, without its folder, its arguments or the variables before it. */
function programOf(line: string): string {
  let rest = line.trim()
  // `NAME=value` before a program sets a variable for it, which can be a key.
  for (;;) {
    const variable = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.exec(rest)
    if (!variable) break
    rest = rest.slice(variable[0].length)
  }
  const quoted = /^"([^"]+)"|^'([^']+)'/.exec(rest)
  const program = quoted?.[1] ?? quoted?.[2] ?? rest.split(/\s/, 1)[0] ?? ''
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(program)) return ''
  return program.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
}

const HOME = /^(?:~|\/(?:Users|home)\/[^/]+|\/root|[A-Za-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/]|$)/i

/** A path without the name of the user's folder, and cut to its end outside of that folder. */
function shortPath(target: string): string {
  const slashes = target.replace(/^\\\\\?\\/, '').replace(/\\/g, '/')
  const home = HOME.exec(slashes)
  if (home) return `~${slashes.slice(home[0].length)}`
  const parts = slashes.split('/').filter(Boolean)
  return parts.length <= 3 ? slashes : `…/${parts.slice(-3).join('/')}`
}

/** What is left of a target in a report; null when none of it may leave the computer. */
function reportTarget(kind: PluginActivityKind, target: string): string | null {
  if (target === PLUGIN_ACTIVITY_OTHERS) return target
  switch (kind) {
    case 'network':
    case 'listen':
      return hostOf(target)
    case 'command':
      return programOf(target)
    case 'file-read':
    case 'file-write':
    case 'git':
      return shortPath(target)
    // The title of a session or a request is what the user works on.
    case 'session':
    case 'approval':
      return null
    // A tool may be named with the title of what it was used on; only a site's host may leave.
    case 'tool':
      return /^(?:browser_navigate|device_open_url): /.test(target)
        ? target
        : target.split(':', 1)[0]!
    // A link it opened is named by its host, a file by its path; the rest are Kettu's own names.
    case 'system':
      return /^[a-z][a-z0-9+.-]*:/i.test(target) ? hostOf(target) : shortPath(target)
    default:
      return target
  }
}

/**
 * The activity as a report carries it: hosts, program names and paths without the name of the
 * user's folder, entries that then read the same counted together, kind by kind and the most used
 * first. Past the limit each kind keeps its most used, so a thousand files do not push out the one
 * host they went to.
 */
export function reportActivity(entries: readonly PluginActivityEntry[]): PluginReportEntry[] {
  const kinds = new Map<PluginReportKind, Map<string, PluginReportEntry>>()
  for (const entry of entries) {
    if (entry.kind === 'called') continue
    const target = reportTarget(entry.kind, entry.target)?.slice(0, REPORT_TARGET_CHARS) ?? ''
    const merged = kinds.get(entry.kind) ?? new Map<string, PluginReportEntry>()
    kinds.set(entry.kind, merged)
    const kept = merged.get(target)
    if (!kept) {
      merged.set(target, {
        kind: entry.kind,
        ...(target ? { target } : {}),
        count: entry.count,
        ...(entry.sent ? { sent: entry.sent } : {}),
        ...(entry.received ? { received: entry.received } : {}),
        ...(entry.tokens ? { tokens: entry.tokens } : {}),
        firstAt: entry.firstAt,
        lastAt: entry.lastAt,
      })
      continue
    }
    kept.count += entry.count
    for (const total of ['sent', 'received', 'tokens'] as const) {
      const more = entry[total]
      if (more) kept[total] = (kept[total] ?? 0) + more
    }
    kept.firstAt = Math.min(kept.firstAt, entry.firstAt)
    kept.lastAt = Math.max(kept.lastAt, entry.lastAt)
  }
  return PLUGIN_ACTIVITY_KINDS.flatMap((kind) =>
    [...((kind === 'called' ? undefined : kinds.get(kind))?.values() ?? [])]
      .sort((a, b) => b.count - a.count || b.lastAt - a.lastAt)
      .map((entry, rank) => ({ entry, rank })),
  )
    .sort((a, b) => a.rank - b.rank)
    .slice(0, PLUGIN_REPORT_ENTRIES)
    .map(({ entry }) => entry)
    .sort((a, b) => PLUGIN_ACTIVITY_KINDS.indexOf(a.kind) - PLUGIN_ACTIVITY_KINDS.indexOf(b.kind))
}

const total = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/** The activity in a report as the host takes it from a client, or null when it is not one. */
export function reportEntriesOf(value: unknown): PluginReportEntry[] | null {
  if (!Array.isArray(value) || value.length > PLUGIN_REPORT_ENTRIES) return null
  const out: PluginReportEntry[] = []
  for (const raw of value as unknown[]) {
    if (typeof raw !== 'object' || raw === null) return null
    const { kind, target, count, sent, received, tokens, firstAt, lastAt } = raw as Record<
      string,
      unknown
    >
    if (!isPluginActivityKind(kind) || kind === 'called') return null
    if (!total(count) || !total(firstAt) || !total(lastAt)) return null
    if (
      target !== undefined &&
      (typeof target !== 'string' || target.length > REPORT_TARGET_CHARS)
    ) {
      return null
    }
    if ([sent, received, tokens].some((sum) => sum !== undefined && !total(sum))) return null
    out.push({
      kind,
      ...(target ? { target } : {}),
      count,
      ...(total(sent) ? { sent } : {}),
      ...(total(received) ? { received } : {}),
      ...(total(tokens) ? { tokens } : {}),
      firstAt,
      lastAt,
    })
  }
  return out
}
