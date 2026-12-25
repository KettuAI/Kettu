// The gateway an agent's own configuration names, with the models Kettu read from it. Kettu only
// reads that configuration: what is chosen here is which of the models the agent's menu lists.

import type { AgentId } from './thread'
import type { ProviderModel, ProviderNewModels } from './providers'

/** Why the gateway's models could not be read: nothing answers there, or it refuses the key. */
export type AgentGatewayTrouble = 'not-running' | 'unreachable' | 'key-refused'

/** What an agent's status tells of its gateway; never the key. */
export interface AgentGateway {
  /** Its host, port and path, such as `127.0.0.1:8080`. */
  address: string
  /** The file that names it, or null when the environment does. */
  file: string | null
  /** When its models were last read; null before it first listed them. */
  checkedAt: number | null
  trouble: AgentGatewayTrouble | null
  /** Changes with its models, so that a view of them knows to read them again. */
  revision: number
}

export interface AgentGatewayModels {
  models: ProviderModel[]
  /** What happens with the models it lists for the first time. */
  newModels: ProviderNewModels
}

export interface AgentGatewayUpdate {
  agentId: AgentId
  /** Puts these models in the agent's menu, or takes them out. */
  ticks?: { ids: string[]; enabled: boolean }
  newModels?: ProviderNewModels
}
