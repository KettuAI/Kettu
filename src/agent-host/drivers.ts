// The driver of each protocol an agent speaks, and the one an agent starts through.

import type { AgentId } from '@shared/thread'
import { protocolOf, type AgentDefinition, type AgentProtocol } from './catalog'
import type { AgentDriver } from './driver'
import { ACP_INFO, CLAUDE_INFO, CODEX_INFO, type DriverInfo } from './driver-info'
import { heldBack, inNpmRange, letThrough, type HarnessRule } from './harness-manifest'

interface DriverEntry extends DriverInfo {
  load(): Promise<AgentDriver>
}

const DRIVERS: Readonly<Record<AgentProtocol, DriverEntry>> = {
  acp: { ...ACP_INFO, load: async () => (await import('./acp/driver')).ACP_DRIVER },
  'acp-folders': {
    ...ACP_INFO,
    load: async () => (await import('./acp/driver')).ACP_FOLDERS_DRIVER,
  },
  'acp-providers': {
    ...ACP_INFO,
    load: async () => (await import('./acp/driver')).ACP_PROVIDERS_DRIVER,
  },
  'claude-sdk': {
    ...CLAUDE_INFO,
    load: async () => (await import('./claude/driver')).CLAUDE_SDK_DRIVER,
  },
  'cline-sdk': { load: async () => (await import('./cline/driver')).CLINE_SDK_DRIVER },
  'codex-app-server': {
    ...CODEX_INFO,
    load: async () => (await import('./codex/driver')).CODEX_DRIVER,
  },
  'dsh-sdk': { load: async () => (await import('./dsh/driver')).DSH_DRIVER },
  external: {
    load: async () => ({
      kind: 'hosted',
      connect: (context) => context.def.external!.connect(context),
    }),
  },
  'opencode-server': {
    load: async () => (await import('./opencode/driver')).OPENCODE_SERVER_DRIVER,
  },
  'pi-rpc': { load: async () => (await import('./pi/driver')).PI_DRIVER },
  'zcode-cli': { load: async () => (await import('./zcode/driver')).ZCODE_DRIVER },
}

// Concurrent starts share one load per protocol. Overrides never enter the process-wide cache.
const loads = new Map<AgentProtocol, Promise<AgentDriver>>()

export function loadDriver(protocol: AgentProtocol): Promise<AgentDriver> {
  const existing = loads.get(protocol)
  if (existing) return existing
  const loading = DRIVERS[protocol].load().catch((error: unknown) => {
    loads.delete(protocol)
    throw error
  })
  loads.set(protocol, loading)
  return loading
}

/** What replaces the catalog's protocols or the built-in drivers, as a test does. */
export interface DriverOverrides {
  /** Each agent's protocol over the catalog's, such as the fake ACP agent under another's id. */
  protocols?: Partial<Record<AgentId, AgentProtocol>>
  drivers?: Partial<Record<AgentProtocol, AgentDriver>>
}

/**
 * The harness's preferred interface when a start can run on it: its program is a `version` the
 * catalog checked the interface on or the manifest's `rule` lets through, the rule does not hold
 * that version back, and a start over it has not `failed` for that version. Null for a start on
 * the definition's protocol.
 */
export function preferredProtocol(
  def: AgentDefinition,
  version: string | null,
  rule: HarnessRule | null,
  failed: string | null,
): AgentProtocol | null {
  const preferred = def.preferred
  if (!preferred || version === null || failed === version) return null
  const checked = inNpmRange(version, preferred.checked) || letThrough(rule, version)
  if (!checked || heldBack(rule, version)) return null
  return preferred.protocol
}

/** The protocol a launch speaks: the preferred one it `chose`, else the agent's own. */
export function protocolFor(
  def: AgentDefinition,
  overrides: DriverOverrides = {},
  chosen: AgentProtocol | null = null,
): AgentProtocol {
  return chosen ?? overrides.protocols?.[def.id] ?? protocolOf(def)
}

export function driverInfoOf(
  def: AgentDefinition,
  overrides: DriverOverrides = {},
  chosen: AgentProtocol | null = null,
): DriverInfo {
  const protocol = protocolFor(def, overrides, chosen)
  return overrides.drivers?.[protocol] ?? DRIVERS[protocol]
}

export function driverOf(
  def: AgentDefinition,
  overrides: DriverOverrides = {},
  chosen: AgentProtocol | null = null,
): Promise<AgentDriver> {
  const protocol = protocolFor(def, overrides, chosen)
  const override = overrides.drivers?.[protocol]
  return override ? Promise.resolve(override) : loadDriver(protocol)
}
