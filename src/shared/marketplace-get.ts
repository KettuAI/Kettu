// How something is got from the Marketplace: the one word its button says, and whether getting it
// waits for a confirmation panel or happens at once with Undo. The Marketplace and the tools agents
// install extensions with both read these, so a click and an agent's install ask in the same cases.

/** Where a skill comes from. */
export type GetSkillSource = 'catalog' | 'kettu' | 'github' | 'local'

/** Where a plugin package comes from. */
export type GetPluginSource = 'kettu' | 'github' | 'local'

/** Who stands behind an item: Kettu or a verified publisher, the user's own, or anyone. */
export type GetTrust = 'official' | 'verified' | 'private' | 'community'

/** What decides how an item is got. */
export type GetFacts =
  | { kind: 'theme' }
  | { kind: 'avatar-pack' }
  | { kind: 'card' }
  | {
      kind: 'skill'
      source: GetSkillSource
      trust: GetTrust
      /** How many tools its `allowed-tools` lets an agent use without asking. */
      allowedTools: number
    }
  | {
      kind: 'plugin'
      source: GetPluginSource
      /** A Tier 3 plugin that runs outside the sandbox. */
      native: boolean
      script: boolean
      mcp: boolean
      /** How many things its skills and commands let an agent do without asking. */
      allowances: number
    }
  | {
      kind: 'mcp'
      /** It signs in through the browser or a device code. */
      signIn: boolean
      /** It asks for keys or other values before it runs. */
      keys: boolean
    }
  | { kind: 'workflow' }

/**
 * Whether getting the item waits for a confirmation panel. Themes, avatar packs, cards, trusted skills
 * without `allowed-tools`, content-only plugins from the Marketplace that let an agent do nothing
 * without asking and MCP servers that need nothing are got at once with Undo; everything else asks first, every native plugin and every
 * workflow included.
 */
export function asksBeforeGetting(facts: GetFacts): boolean {
  switch (facts.kind) {
    case 'theme':
    case 'avatar-pack':
    case 'card':
      return false
    case 'workflow':
      return true
    case 'mcp':
      return facts.signIn || facts.keys
    case 'skill':
      return (
        facts.source === 'github' ||
        facts.source === 'local' ||
        facts.trust === 'community' ||
        facts.allowedTools > 0
      )
    case 'plugin':
      return (
        facts.native ||
        facts.script ||
        facts.mcp ||
        facts.allowances > 0 ||
        facts.source !== 'kettu'
      )
  }
}

/** The word a get button says. */
export type GetVerb = 'connect' | 'install' | 'view' | 'installAndApprove' | 'use'

/** Where the button is: a list row, card or Installed, or the item's own page. */
export type GetPlace = 'row' | 'page'

/**
 * The one verb for getting an item: Connect for an MCP server that signs in through the browser,
 * Use for a theme, View on a workflow's row and Install and approve on its page, Install for the
 * rest, keys or not.
 */
export function getVerb(
  facts: { kind: GetFacts['kind']; signIn?: boolean },
  place: GetPlace,
): GetVerb {
  switch (facts.kind) {
    case 'theme':
      return 'use'
    case 'workflow':
      return place === 'row' ? 'view' : 'installAndApprove'
    case 'mcp':
      return facts.signIn ? 'connect' : 'install'
    default:
      return 'install'
  }
}

/** The trust a skill's catalog entry or listing gives, from what older hosts may leave out. */
export function skillTrust(entry: {
  trust?: 'official' | 'verified' | 'community' | null
  official?: boolean
  visibility?: string | null
}): GetTrust {
  if (entry.visibility === 'private') return 'private'
  if (entry.trust) return entry.trust
  return entry.official ? 'official' : 'community'
}

/**
 * A queue of confirmation panels: adding several items at once asks for each in turn, and an
 * item added while one is open waits behind it instead of replacing it.
 */
export interface GetQueue<T> {
  entries: readonly T[]
}

export function emptyGetQueue<T>(): GetQueue<T> {
  return { entries: [] }
}

/** Puts items at the end of the queue, each once by `key`. */
export function enqueueGets<T>(
  queue: GetQueue<T>,
  items: readonly T[],
  key: (item: T) => string,
): GetQueue<T> {
  const seen = new Set(queue.entries.map(key))
  const added: T[] = []
  for (const item of items) {
    const k = key(item)
    if (seen.has(k)) continue
    seen.add(k)
    added.push(item)
  }
  return added.length === 0 ? queue : { entries: [...queue.entries, ...added] }
}

/** Takes the item the open panel was for off the queue, whatever the answer was. */
export function settleGet<T>(queue: GetQueue<T>, item: T): GetQueue<T> {
  const at = queue.entries.indexOf(item)
  if (at === -1) return queue
  return { entries: [...queue.entries.slice(0, at), ...queue.entries.slice(at + 1)] }
}
