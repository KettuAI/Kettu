// Every permission a plugin may ask for, in one table: its risk, the texts the consent shows and
// whether anything uses it yet. The manifest check, the consent, the exposure map, the generated
// `packages/plugin-api/capabilities.json` and the plugin API's types all follow this table, so a
// permission is added here and nowhere else.

/** How much a permission lets a script do; the high ones show in red on the consent. */
export type PermissionRisk = 'normal' | 'caution' | 'high'

interface PermissionRow {
  risk: PermissionRisk
  /** Its name in the `marketplace` texts, under `plugin.permission`. */
  text: string
  /**
   * Nothing in Kettu uses it yet, so a manifest that asks for it is refused. The change that
   * brings the first call, event or manifest field for it takes this off.
   */
  pending?: true
}

export const PERMISSION_TABLE = {
  // Sessions
  'sessions.summary': { risk: 'normal', text: 'sessionsSummary' },
  'sessions.content': { risk: 'high', text: 'sessionsContent' },
  'sessions.start': { risk: 'high', text: 'sessionsStart' },
  'sessions.control': { risk: 'high', text: 'sessionsControl', pending: true },
  // Around a message and an approval
  'prompt.attach': { risk: 'caution', text: 'promptAttach' },
  'prompt.rewrite': { risk: 'high', text: 'promptRewrite', pending: true },
  'routing.choose': { risk: 'caution', text: 'routingChoose', pending: true },
  'requests.check': { risk: 'caution', text: 'requestsCheck' },
  'requests.answer': { risk: 'high', text: 'requestsAnswer' },
  'requests.decide': { risk: 'high', text: 'requestsDecide', pending: true },
  // The computer
  'files.read': { risk: 'high', text: 'filesRead', pending: true },
  'files.write': { risk: 'high', text: 'filesWrite', pending: true },
  'files.anywhere': { risk: 'high', text: 'filesAnywhere', pending: true },
  'process.run': { risk: 'high', text: 'processRun', pending: true },
  terminal: { risk: 'high', text: 'terminal', pending: true },
  'git.read': { risk: 'caution', text: 'gitRead', pending: true },
  'git.write': { risk: 'high', text: 'gitWrite', pending: true },
  'system.notify': { risk: 'normal', text: 'systemNotify', pending: true },
  'system.open': { risk: 'normal', text: 'systemOpen', pending: true },
  'system.clipboard': { risk: 'caution', text: 'systemClipboard', pending: true },
  'system.shortcuts': { risk: 'caution', text: 'systemShortcuts', pending: true },
  background: { risk: 'caution', text: 'background', pending: true },
  // The network; `network:<domain>` is not listed, since it names its domain
  'network:*': { risk: 'high', text: 'networkAny', pending: true },
  'network.custom': { risk: 'high', text: 'networkCustom' },
  'network.listen': { risk: 'high', text: 'networkListen', pending: true },
  // Models and agents
  'models.ask': { risk: 'caution', text: 'modelsAsk', pending: true },
  'providers.read': { risk: 'normal', text: 'providersRead' },
  'providers.register': { risk: 'high', text: 'providersRegister', pending: true },
  'agents.register': { risk: 'high', text: 'agentsRegister', pending: true },
  tools: { risk: 'normal', text: 'tools' },
  'extensions.register': { risk: 'high', text: 'extensionsRegister', pending: true },
  'plugins.call': { risk: 'caution', text: 'pluginsCall', pending: true },
  // What Kettu holds
  'workspace.read': { risk: 'normal', text: 'workspaceRead', pending: true },
  'projects.paths': { risk: 'caution', text: 'projectsPaths', pending: true },
  'projects.add': { risk: 'caution', text: 'projectsAdd' },
  artifacts: { risk: 'caution', text: 'artifacts', pending: true },
  memory: { risk: 'high', text: 'memory', pending: true },
  automation: { risk: 'high', text: 'automation', pending: true },
  'bots.bridge': { risk: 'high', text: 'botsBridge' },
  'bots.manage': { risk: 'high', text: 'botsManage', pending: true },
  'settings.write': { risk: 'high', text: 'settingsWrite', pending: true },
  'usage.read': { risk: 'normal', text: 'usageRead' },
  // What an agent drives
  'browser.control': { risk: 'high', text: 'browserControl', pending: true },
  'devices.control': { risk: 'high', text: 'devicesControl', pending: true },
  'computer.control': { risk: 'high', text: 'computerControl', pending: true },
  ssh: { risk: 'high', text: 'ssh', pending: true },
  // Other computers
  'remote.hosts': { risk: 'normal', text: 'remoteHosts' },
  'remote.stream': { risk: 'high', text: 'remoteStream' },
  'remote.forward': { risk: 'high', text: 'remoteForward' },
  'kettu.connector': { risk: 'high', text: 'kettuConnector' },
  'desktop.control': { risk: 'high', text: 'desktopControl' },
} as const satisfies Record<string, PermissionRow>

/** A permission of the table: every one but `network:<domain>`. */
export type FixedPermission = keyof typeof PERMISSION_TABLE
export type PermissionText = (typeof PERMISSION_TABLE)[FixedPermission]['text']

const ROWS: Readonly<Record<string, PermissionRow>> = PERMISSION_TABLE

/** Every permission of the table that something in Kettu uses, which a manifest may ask for. */
export const PLUGIN_PERMISSIONS: readonly FixedPermission[] = (
  Object.keys(PERMISSION_TABLE) as FixedPermission[]
).filter((permission) => ROWS[permission]!.pending !== true)

const NETWORK_PREFIX = 'network:'
// A host name, or one with a leading `*.` for its subdomains.
const NETWORK_DOMAIN = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** Whether `text` is a permission a plugin may declare: one of the table, or `network:<domain>`. */
export function isPluginPermission(text: string): boolean {
  if (Object.hasOwn(ROWS, text)) return ROWS[text]!.pending !== true
  return text.startsWith(NETWORK_PREFIX) && NETWORK_DOMAIN.test(text.slice(NETWORK_PREFIX.length))
}

/** The domain a `network:<domain>` permission names, `*.` included; null for any other. */
export function networkDomain(permission: string): string | null {
  if (!permission.startsWith(NETWORK_PREFIX)) return null
  const domain = permission.slice(NETWORK_PREFIX.length)
  return NETWORK_DOMAIN.test(domain) ? domain : null
}

/** Whether a host name is one a granted domain covers: it, or under it for a `*.` domain. */
export function domainCovers(domain: string, host: string): boolean {
  if (!domain.startsWith('*.')) return host === domain
  return host.endsWith(domain.slice(1)) && host.length > domain.length - 1
}

export function permissionRisk(permission: string): PermissionRisk {
  return Object.hasOwn(ROWS, permission) ? ROWS[permission]!.risk : 'normal'
}

/** A permission as the consent card lists it: its risk and the keys of its texts. */
export interface PluginPermissionInfo {
  permission: string
  risk: PermissionRisk
  /** Keys in the `marketplace` texts, in English and Chinese alike. */
  nameKey: `plugin.permission.${PermissionText | 'network' | 'networkSubdomains'}.name`
  descriptionKey: `plugin.permission.${PermissionText | 'network' | 'networkSubdomains'}.description`
  /** What the texts fill in: a network permission's domain as declared, a `*.` one with its `*.`. */
  params: { domain?: string }
}

/** Describes a permission for the consent card; null for one a plugin may not declare. */
export function describePermission(permission: string): PluginPermissionInfo | null {
  if (!isPluginPermission(permission)) return null
  const risk = permissionRisk(permission)
  const domain = networkDomain(permission)
  const text =
    domain === null
      ? PERMISSION_TABLE[permission as FixedPermission].text
      : domain.startsWith('*.')
        ? 'networkSubdomains'
        : 'network'
  return {
    permission,
    risk,
    nameKey: `plugin.permission.${text}.name`,
    descriptionKey: `plugin.permission.${text}.description`,
    params: domain === null ? {} : { domain },
  }
}
