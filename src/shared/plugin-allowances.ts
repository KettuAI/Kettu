// What the skills and commands of a plugin's package let an agent do without asking the user.

/** One such thing, of one skill or command. */
export interface PluginAllowance {
  /** Which kind of item has it, and its name. */
  item: 'skill' | 'command'
  name: string
  /**
   * `tool` for one its `allowed-tools` names, `field` for another field of its header, `runs` for a
   * command that runs as the text is read, and `unknown` for a text Kettu cannot look through.
   */
  kind: 'tool' | 'field' | 'runs' | 'unknown'
  /** The tool as it is named, the field with what it says, or the command; empty for `unknown`. */
  what: string
  /** It lets an agent run commands or write files, or may. */
  high: boolean
  /** The SHA-256 of all it says; absent for a tool, whose `what` is all of it. */
  digest?: string
}

/** What a version allows, one after another, each once with the items that have it. */
export interface AllowanceRow {
  kind: PluginAllowance['kind']
  what: string
  high: boolean
  /** The skills by name, and the commands as they are typed. */
  items: string[]
}

/** The allowances as a card lists them, those that let an agent run commands or write files first. */
export function allowanceRows(allowances: readonly PluginAllowance[] | undefined): AllowanceRow[] {
  const rows = new Map<string, AllowanceRow>()
  for (const { item, name, kind, what, high } of allowances ?? []) {
    const key = `${kind}:${what}`
    const row = rows.get(key) ?? { kind, what, high, items: [] }
    rows.set(key, row)
    row.high ||= high
    const shown = item === 'command' ? `/${name}` : name
    if (!row.items.includes(shown)) row.items.push(shown)
  }
  return [...rows.values()].sort((a, b) => Number(b.high) - Number(a.high))
}

/** A row in a few words, for a list in one line. */
export function allowanceText({ what, items }: AllowanceRow): string {
  return what || `${items.join(', ')} (?)`
}

/** One allowance as text, which two of the same item and meaning share. */
export function allowanceKey(allowance: PluginAllowance): string {
  const { item, name, kind, what, digest } = allowance
  return JSON.stringify([item, name, kind, what, digest ?? null])
}
