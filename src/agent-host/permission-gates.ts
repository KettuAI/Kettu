// The one rule for Kettu's own confirmation cards, by the session's access tier. Every gate asks
// `gateFor` instead of inventing its own rule:
// - Full access passes every Kettu gate; each action still leaves its record line.
// - Auto stops only four kinds of actions that cannot be taken back: going public under the
//   user's name, local files leaving the machine, code a repository declares for itself, and
//   irreversible actions on remote machines and devices. Everything else applies directly with a
//   record line (and Undo where the action has one), except that a turn the user did not start
//   themselves asks before it changes Kettu's own setup (`UNATTENDED_STOPS`).
// - Ask (and every mode below Auto, or Auto with Strict permissions on) keeps each gate's own rule.

/** How much a session's mode lets Kettu's own gates through: see the file header. */
export type AccessTier = 'ask' | 'auto' | 'full'

/** The Kettu actions behind a confirmation card. */
export type GateAction =
  /** Any Kettu setting, including the rows that always ask in Ask mode. */
  | 'settings.change'
  /** Installing or switching an extension (plugin, skill, theme, workflow, avatar pack). */
  | 'extension.install'
  /** Adding an MCP server to the library. */
  | 'mcp.add'
  /** Turning library MCP servers or their tools on or off. */
  | 'mcp.switch'
  /** Unlisting the user's own Marketplace listing (it can be listed again). */
  | 'marketplace.unlist'
  /** Publishing to the Marketplace for people with the link or the user alone. */
  | 'marketplace.publish'
  /** Publishing a Marketplace listing publicly, a non-public one made public included. */
  | 'marketplace.publish.public'
  /** Deleting a Marketplace listing. */
  | 'marketplace.delete'
  /** MCP servers, settings and hooks a repository declares for itself when a folder is opened. */
  | 'repo.config'
  /** Approving a workflow, a new version of one, or saving one an agent wrote. */
  | 'workflow.approve'
  /** Creating, updating, running or deleting a Routine. */
  | 'routine.change'
  /** Creating, updating or deleting a Bot, its grants and its SSH grants. */
  | 'bot.change'
  /** Registering a folder as a project, or unregistering projects. */
  | 'project.register'
  /** Writing Kettu's global memory. */
  | 'memory.global'
  /** The browser uploading a local file to a web page. */
  | 'browser.upload'
  /** Using a physical device. */
  | 'device.physical'
  /** Erasing or factory-resetting a physical device. */
  | 'device.erase'
  /** Getting access to a managed SSH server that is not production. */
  | 'ssh.access'
  /** Getting access to a production-tier server, for reading and port forwards too. */
  | 'ssh.access.production'
  /** An ordinary command on non-production managed SSH servers, any number at once. */
  | 'ssh.exec'
  /** A high-risk command on any server, or any command on a production-tier server. */
  | 'ssh.exec.risky'

/**
 * `allow`: apply directly and leave a record line. `ask`: show the card. `default`: keep the
 * gate's own rule for Ask mode (which may itself apply directly).
 */
export type GateDecision = 'allow' | 'ask' | 'default'

/** The only actions Auto stops for a card whoever started the turn. */
const AUTO_STOPS: ReadonlySet<GateAction> = new Set<GateAction>([
  'marketplace.publish.public',
  'marketplace.delete',
  'browser.upload',
  'repo.config',
  'ssh.access.production',
  'ssh.exec.risky',
  'device.erase',
])

/** What Auto also stops in a turn the user did not start with their own message there. */
const UNATTENDED_STOPS: ReadonlySet<GateAction> = new Set<GateAction>([
  'settings.change',
  'extension.install',
  'mcp.add',
  'mcp.switch',
  'routine.change',
  'bot.change',
  'memory.global',
])

/**
 * What a Kettu gate does with `action` for a session in `tier`; `attended` when the user's own
 * message in that session started the turn.
 */
export function gateFor(tier: AccessTier, action: GateAction, attended = true): GateDecision {
  if (tier === 'full') return 'allow'
  if (tier === 'ask') return 'default'
  return AUTO_STOPS.has(action) || (!attended && UNATTENDED_STOPS.has(action)) ? 'ask' : 'allow'
}

/** Whether `gateFor` lets `action` through without a card for a session in `tier`. */
export function gatePasses(tier: AccessTier, action: GateAction, attended = true): boolean {
  return gateFor(tier, action, attended) === 'allow'
}
