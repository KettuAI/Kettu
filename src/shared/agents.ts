// The harnesses Kettu knows, so every list of them names the ids in one place, and the agents a
// user picks to work with, each a harness with a configuration folder of its own.

export type HarnessId =
  | 'claude-code'
  | 'codex'
  | 'opencode'
  | 'pi'
  | 'auggie'
  | 'codebuddy'
  | 'deepagents'
  | 'dimcode'
  | 'dirac'
  | 'glm'
  | 'nova'
  | 'qoder'
  | 'qoder-cn'
  | 'sigit'
  // Retired from the runtime catalog; kept in HarnessId so persisted history and settings parse cleanly.
  | 'agoragentic'
  | 'autohand'
  | 'gemini'
  | 'copilot'
  | 'qwen'
  | 'grok'
  | 'cline'
  | 'droid'
  | 'bob'
  | 'minimax'
  | 'cursor'
  | 'kimi'
  | 'amp'
  | 'goose'
  | 'kilo'
  | 'omp'
  | 'hermes'
  | 'muse'
  | 'codewhale'
  | 'deepseek'
  // Retired from the runtime catalog until upstream provides a chat entry point; kept in HarnessId so persisted history and settings parse cleanly.
  | 'harn'
  | 'kimchi'
  | 'antigravity'
  | 'devin'
  | 'cortex-code'
  | 'corust-agent'
  | 'crow-cli'
  | 'junie'
  | 'mistral-vibe'
  | 'poolside'
  | 'stakpak'
  | 'vtcode'
  | 'fast-agent'
  | 'minion'
  | 'zcode'
  | 'kiro'
  | 'trae'
  | 'deveco'
  | 'doubao'
  | 'gitlab-duo'
  // What an agent a plugin adds runs on: each has a program of its own, so this id alone names no
  // harness that starts. A plugin's questions to a model provider are recorded under it too.
  | 'plugin'
  // What an external Bot talks to: the user's own assistant in another service, which starts no
  // program and is offered nowhere but in that Bot.
  | 'external'
  | 'fake-agent'

export const HARNESS_IDS: readonly HarnessId[] = [
  'claude-code',
  'codex',
  'opencode',
  'pi',
  'auggie',
  'codebuddy',
  'deepagents',
  'dimcode',
  'dirac',
  'glm',
  'nova',
  'qoder',
  'qoder-cn',
  'sigit',
  'agoragentic',
  'autohand',
  'antigravity',
  'gemini',
  'copilot',
  'qwen',
  'grok',
  'cline',
  'droid',
  'bob',
  'minimax',
  'cursor',
  'kimi',
  'amp',
  'goose',
  'kilo',
  'omp',
  'hermes',
  'muse',
  'codewhale',
  'deepseek',
  'harn',
  'kimchi',
  'devin',
  'cortex-code',
  'corust-agent',
  'crow-cli',
  'junie',
  'mistral-vibe',
  'poolside',
  'stakpak',
  'vtcode',
  'fast-agent',
  'minion',
  'zcode',
  'kiro',
  'trae',
  'deveco',
  'doubao',
  'gitlab-duo',
  'plugin',
  'external',
  'fake-agent',
]

/**
 * Harnesses tied to a single model vendor (or their own built-in models). Every other harness lets
 * a session pick models across vendors (such as Pi or OpenCode).
 */
export const SINGLE_VENDOR_HARNESSES: readonly HarnessId[] = [
  'claude-code',
  'codex',
  'antigravity',
  'gemini',
  'deepseek',
  'kimi',
  'glm',
  'grok',
  'minimax',
  'qwen',
  'mistral-vibe',
  'muse',
  'poolside',
  'external',
  'fake-agent',
]

/** Whether the agent can pick models across multiple vendors. */
export function isMultiVendorAgent(id: AgentId): boolean {
  return !SINGLE_VENDOR_HARNESSES.includes(harnessOf(id))
}

/**
 * The harnesses that carry agents besides their default one: a variable moves their folder, or
 * for Google Antigravity a flag of its launch.
 */
export const MULTI_AGENT_HARNESSES: readonly HarnessId[] = [
  'claude-code',
  'codex',
  'deepseek',
  'codebuddy',
  'antigravity',
  'grok',
  'zcode',
  'kiro',
  'trae',
]

/**
 * The harnesses whose added agents sign in only with an API key: their other sign-ins are kept for
 * the whole computer, outside the agent's folder, so a second agent would share them.
 */
export const KEY_ONLY_ADDED_HARNESSES: readonly HarnessId[] = ['codebuddy']

/**
 * Harnesses whose default agent is registered without being added. Only the fake agent, which
 * exists in development builds, so the tools that drive the app have an agent to use.
 */
export const AUTO_AGENT_HARNESSES: readonly HarnessId[] = ['fake-agent']

/**
 * Harnesses retired from the active catalog whose ids remain recognized so historical sessions,
 * threads and saved settings load without quarantine or crashes.
 */
export const RETIRED_HARNESS_IDS: readonly HarnessId[] = ['agoragentic', 'harn']

export function isRetiredHarness(id: AgentId): boolean {
  return RETIRED_HARNESS_IDS.includes(harnessOf(id))
}

/**
 * An agent: the default one is its harness's own id, so sessions and settings from before agents
 * keep theirs; an added one is `<harness>~<slug>`.
 */
export type AgentId = HarnessId | `${HarnessId}~${string}`

const ADDED_AGENT = /^([a-z][a-z0-9-]*)~([a-z0-9][a-z0-9-]{0,39})$/
/** An agent a plugin adds: the plugin's id, then what the plugin calls it. */
const PLUGIN_AGENT = /^plugin~(p[0-9a-f]{12})-([a-z0-9][a-z0-9-]{0,23})$/

/** The services whose assistant an external Bot can be. */
export const EXTERNAL_PROVIDERS = ['muse', 'cue', 'dots'] as const
export type ExternalProvider = (typeof EXTERNAL_PROVIDERS)[number]

/** One connected account: the service, then an id made at random, so none is ever used again. */
const EXTERNAL_AGENT = /^external~(muse|cue|dots)-([0-9a-f]{12})$/

export function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === 'string' && (HARNESS_IDS as readonly string[]).includes(value)
}

export function isAgentId(value: unknown): value is AgentId {
  if (isHarnessId(value)) return true
  if (typeof value !== 'string') return false
  if (PLUGIN_AGENT.test(value) || EXTERNAL_AGENT.test(value)) return true
  const harness = ADDED_AGENT.exec(value)?.[1]
  return harness !== undefined && (MULTI_AGENT_HARNESSES as readonly string[]).includes(harness)
}

/** The plugin an agent came with, and what the plugin calls it; null for one of the user's. */
export function pluginAgent(id: string): { pluginId: string; name: string } | null {
  const match = PLUGIN_AGENT.exec(id)
  return match ? { pluginId: match[1]!, name: match[2]! } : null
}

/** The service an external Bot's agent id stands for; null for any other agent. */
export function externalProvider(id: string): ExternalProvider | null {
  return (EXTERNAL_AGENT.exec(id)?.[1] as ExternalProvider | undefined) ?? null
}

export function isExternalAgent(id: string): boolean {
  return EXTERNAL_AGENT.test(id)
}

export function harnessOf(id: AgentId): HarnessId {
  const tilde = id.indexOf('~')
  return (tilde < 0 ? id : id.slice(0, tilde)) as HarnessId
}

export function isDefaultAgent(id: AgentId): id is HarnessId {
  return !id.includes('~')
}

/**
 * Whether an `agents.list` or `agent.status` payload carries a usable non-empty agent ID.
 * Unknown harness IDs from newer remote hosts stay allowed so clients degrade gracefully.
 */
export function hasValidAgentId<T extends { id: AgentId }>(value: unknown): value is T {
  if (typeof value !== 'object' || value === null) return false
  const { id } = value as { id?: unknown }
  return typeof id === 'string' && id.trim().length > 0
}

/** Filters malformed or empty-ID entries out of an `agents.list` response. */
export function filterValidAgentStatuses<T extends { id: AgentId }>(value: unknown): T[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is T => hasValidAgentId<T>(item))
}

/** The id an added agent gets from its name, unique among `taken`. */
export function addedAgentId(harness: HarnessId, name: string, taken: readonly string[]): AgentId {
  const base =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'agent'
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base}-${n}`
    const id = `${harness}~${slug}` as const
    if (!taken.includes(id)) return id
  }
}

/** The harnesses whose agents take a start mode: the permission mode new sessions start in. */
export const START_MODE_HARNESSES: readonly HarnessId[] = [
  'claude-code',
  'codex',
  'deepseek',
  'antigravity',
  'grok',
  'pi',
  'omp',
]

/** Google Antigravity's full access, Kettu's mode for agy's `--dangerously-skip-permissions`. */
export const ANTIGRAVITY_FULL_ACCESS = 'dangerously-skip-permissions'

/** The permission modes that never ask. */
export const FULL_ACCESS_MODES: readonly string[] = [
  'bypassPermissions',
  'fullAccess',
  'agent-full-access',
  'danger-full-access',
  ANTIGRAVITY_FULL_ACCESS,
  'yolo',
  'full-access',
  'bypass_permissions',
]

export function isFullAccessMode(value: string | undefined, agent?: AgentId): boolean {
  if (value === undefined) return false
  if (agent !== undefined && harnessOf(agent) === 'kimi') {
    if (value === 'auto') return true
    if (value === 'yolo') return false
  }
  return FULL_ACCESS_MODES.includes(value)
}

/** Permission modes that disable the sandbox while still asking for approval. */
export const UNRESTRICTED_SANDBOX_MODES: readonly string[] = ['danger-full-access-ask']

export function isUnrestrictedSandboxMode(value: string | undefined): boolean {
  return value !== undefined && UNRESTRICTED_SANDBOX_MODES.includes(value)
}

/** The longest mode id a start mode may name. */
export const START_MODE_CHARS = 64

export function takesStartMode(id: AgentId): boolean {
  return START_MODE_HARNESSES.includes(harnessOf(id))
}

/** Harnesses whose Kettu-managed permission modes are opt-in (off by default to keep them native). */
export const OPTIONAL_PERMISSION_MODE_HARNESSES: readonly HarnessId[] = ['pi']

/** Whether the agent keeps Kettu-managed permission modes off until the user turns them on. */
export function takesOptionalPermissionModes(id: AgentId): boolean {
  return OPTIONAL_PERMISSION_MODE_HARNESSES.includes(harnessOf(id))
}

/** Whether `value` can be the agent's start mode: any mode id, full access included. */
export function isStartMode(id: AgentId, value: unknown): value is string {
  return (
    takesStartMode(id) &&
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= START_MODE_CHARS
  )
}

/** The range in tokens Claude Code accepts for a model's auto-compact window. */
export const AUTO_COMPACT_MIN = 100_000
export const AUTO_COMPACT_MAX = 1_000_000

export const PROMPT_CACHE_TTLS = ['5m', '1h'] as const
export type PromptCacheTtl = (typeof PROMPT_CACHE_TTLS)[number]

/** Claude models Settings suggests when a model is added, as Anthropic names them. */
export const KNOWN_CLAUDE_MODELS: readonly { id: string; name: string }[] = [
  { id: 'claude-fable-5-2', name: 'Fable 5.2' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5' },
  { id: 'claude-opus-4-7', name: 'Opus 4.7' },
]

/** A model id without its context suffix or date, as Claude Code's `modelSettings` keys it. */
export const canonicalClaudeModel = (id: string): string =>
  id
    .replace(/\[[^\]]*\]$/, '')
    .replace(/-\d{8}$/, '')
    .toLowerCase()

const SYNTHETIC_CLAUDE_GATEWAY_ALIAS_RE =
  /^(?:(?:anthropic\/|mythos-|claude-)magpie-\d{10}|magpie-\d{10}\.anthropic\.\S+)$/

/**
 * Whether `id` is an opaque gateway-generated compatibility alias (such as Magpie's hashed
 * Claude Desktop and Claude Science aliases written into `~/.claude/settings.json`'s
 * `modelSettings`) rather than a user-facing Claude Code model identifier.
 */
export function isSyntheticClaudeGatewayAlias(id: string): boolean {
  return SYNTHETIC_CLAUDE_GATEWAY_ALIAS_RE.test(canonicalClaudeModel(id.trim()))
}

/** Whether the agent's page edits Claude Code's common settings, which only its agents have. */
export function takesClaudeSettings(id: AgentId): boolean {
  return harnessOf(id) === 'claude-code'
}

/** Whether the agent signs in only with an API key: an added agent of a harness that says so. */
export function signsInWithKeyOnly(id: AgentId): boolean {
  return !isDefaultAgent(id) && KEY_ONLY_ADDED_HARNESSES.includes(harnessOf(id))
}

/** Whether the agent's page edits which site Codebuddy Code talks to. */
export function takesCodebuddySettings(id: AgentId): boolean {
  return harnessOf(id) === 'codebuddy'
}

/** The variable of Codebuddy Code's settings `env` that picks its site. */
export const CODEBUDDY_SITE_VARIABLE = 'CODEBUDDY_INTERNET_ENVIRONMENT'

/** The sites Settings offers; enterprise, iOA and private deployments are set by hand. */
export const CODEBUDDY_SITES = ['international', 'china'] as const
export type CodebuddySite = (typeof CODEBUDDY_SITES)[number]

/**
 * What the variable holds for each site. The international one is written out, not left unset:
 * an unset variable follows the computer's shared sign-in, which may be on the China site.
 */
export const CODEBUDDY_SITE_VALUES: Record<CodebuddySite, string> = {
  international: 'external',
  china: 'internal',
}

/** Shell variables that Codebuddy Code ranks above the settings Kettu writes. */
export const CODEBUDDY_SHELL_OVERRIDES = ['CODEBUDDY_AUTH_TOKEN', 'WORKBUDDY_CONFIG_DIR'] as const
export type CodebuddyShellOverride = (typeof CODEBUDDY_SHELL_OVERRIDES)[number]

/**
 * Agents ordered by `preferredOrder` first (keeping each id's first occurrence), then any
 * remaining agents in catalog order of their harness with each harness's default agent first.
 */
export function sortAgentIds<T extends AgentId>(
  ids: Iterable<T>,
  preferredOrder?: readonly AgentId[],
): T[] {
  const unique = [...new Set(ids)]
  const rank = (id: AgentId): number => HARNESS_IDS.indexOf(harnessOf(id))
  const byCatalog = (a: T, b: T): number =>
    rank(a) - rank(b) ||
    Number(!isDefaultAgent(a)) - Number(!isDefaultAgent(b)) ||
    a.localeCompare(b)
  if (!preferredOrder || preferredOrder.length === 0) {
    return unique.sort(byCatalog)
  }
  const customRank = new Map<AgentId, number>()
  for (const id of preferredOrder) {
    if (!customRank.has(id)) customRank.set(id, customRank.size)
  }
  return unique.sort((a, b) => {
    const ra = customRank.get(a)
    const rb = customRank.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return byCatalog(a, b)
  })
}

/**
 * Computes the next persisted `agentOrder` after moving a row in the Settings > Agents list
 * (where enabled agents stay above disabled agents). Clamps moves within the moved item's
 * enabled/disabled partition and preserves the relative slots of items outside that partition.
 * Returns null when the move is out of bounds or leaves the order unchanged.
 */
export function reorderAgentOrder(input: {
  visible: readonly { id: AgentId; disabled?: boolean }[]
  from: number
  to: number
  currentOrder?: readonly AgentId[]
}): AgentId[] | null {
  const { visible, from, to, currentOrder } = input
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to < 0 ||
    from >= visible.length ||
    to >= visible.length ||
    from === to
  ) {
    return null
  }
  const enabledCount = visible.reduce((count, item) => count + (item.disabled ? 0 : 1), 0)
  const fromDisabled = visible[from]?.disabled === true
  const groupStart = fromDisabled ? enabledCount : 0
  const groupEnd = fromDisabled ? visible.length : enabledCount
  const clampedTo = fromDisabled ? Math.max(to, enabledCount) : Math.min(to, enabledCount - 1)
  if (clampedTo === from) return null

  const groupIds = visible.slice(groupStart, groupEnd).map((item) => item.id)
  const [moved] = groupIds.splice(from - groupStart, 1)
  if (moved === undefined) return null
  groupIds.splice(clampedTo - groupStart, 0, moved)

  const baseOrder = sortAgentIds(
    [...visible.map((item) => item.id), ...(currentOrder ?? [])],
    currentOrder,
  )
  const groupSet = new Set<AgentId>(groupIds)
  let nextGroupIndex = 0
  const nextOrder = baseOrder.map((id) => (groupSet.has(id) ? groupIds[nextGroupIndex++]! : id))

  if (
    currentOrder &&
    currentOrder.length === nextOrder.length &&
    currentOrder.every((id, index) => id === nextOrder[index])
  ) {
    return null
  }
  return nextOrder
}
