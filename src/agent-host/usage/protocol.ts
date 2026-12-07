// Messages between the usage manager in the host and the usage worker that owns the database
// and reads the agents' logs.

import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import type { ClockRequest, ScanProgress, UsageScope } from '@shared/usage'
import type {
  DbSummaryFilter,
  GatewayRequestsQuery,
  GatewaySummaryParams,
  SourceMap,
  UsageDbStatus,
} from './db'
import type { GatewayRequestRecord } from '@shared/gateway'
import type { ProviderPricingInfo } from './provider-pricing'
import type { UsageRow } from './model'

export interface ScanRequest {
  agents: AgentId[]
  // Each agent's own environment, which carries the configuration folder picked for it.
  envs: Partial<Record<AgentId, Record<string, string | undefined>>>
  home: string
  platform: Platform
  /** Optional local gateway directory (`<userData>/gateway`) to scan alongside agent logs. */
  gatewayDir?: string | null
}

/** How one agent's part of a scan went; `found` is false when its logs are not there. */
export interface ScanResult {
  agentId: AgentId
  found: boolean
  error: string | null
}

export type UsageRequest =
  | { id: number; op: 'write'; rows: UsageRow[] }
  | { id: number; op: 'writeGateway'; records: GatewayRequestRecord[] }
  | { id: number; op: 'setProviderPricing'; providers: ProviderPricingInfo[] }
  | { id: number; op: 'scanGateway'; gatewayDir: string }
  | {
      id: number
      op: 'summary'
      dayStarts: number[]
      from: number
      to: number
      sources: SourceMap
      scope?: UsageScope
      clock?: ClockRequest
      filter?: DbSummaryFilter
    }
  | {
      id: number
      op: 'providersOverview'
      monthFrom: number
      monthTo: number
      todayFrom: number
      todayTo: number
    }
  | ({ id: number; op: 'gatewaySummary' } & GatewaySummaryParams)
  | ({ id: number; op: 'gatewayRequests' } & GatewayRequestsQuery)
  | { id: number; op: 'projects' }
  | { id: number; op: 'totals'; from: number; to: number; sources: SourceMap }
  | { id: number; op: 'sessionTurnUsage'; sessionId: string; turnEntryIds?: string[] }
  | { id: number; op: 'stats' }
  | ({ id: number; op: 'scan' } & ScanRequest)
  | { id: number; op: 'cancel' }
  | { id: number; op: 'removeLogs'; agentId: AgentId }
  | { id: number; op: 'clearRecord' }
  | { id: number; op: 'close' }

export type UsageReply =
  | { type: 'ready'; status: UsageDbStatus }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  /** The scan's progress, at most every 200 ms; null once it ends. */
  | { type: 'progress'; progress: ScanProgress | null }
  /** Rows were added or changed, at most every 200 ms. */
  | { type: 'changed' }
  | { type: 'result'; id: number; value: unknown }
  | { type: 'error'; id: number; message: string }
