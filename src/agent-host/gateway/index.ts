// Host-side Kettu gateway supervisor interface and exports.

import type {
  GatewayKeyCreateInput,
  GatewayKeyCreateResult,
  GatewayKeyInfo,
  GatewayKeyUpdatePatch,
  GatewayRequestRecord,
  GatewayRequestStart,
  GatewayStatus,
} from '@shared/gateway'
import type { AgentId } from '@shared/thread'

export { GatewayKeyStore, generateGatewayKeySecret, hashGatewayKey } from './keys'
export { encodeControlMessage, parseGatewayMessage } from './protocol'
export {
  GatewaySupervisor,
  type GatewayHelperProcess,
  type GatewaySupervisorDeps,
  type SpawnGatewayHelper,
} from './supervisor'

export interface GatewaySessionTokenInput {
  agent: AgentId
  session: string
  project: string
  provider: string
}

export interface GatewayManagerService {
  status(): GatewayStatus
  ensureRunning(): Promise<GatewayStatus>
  retry(): Promise<GatewayStatus>
  activeRequests(): GatewayRequestStart[]
  listKeys(): GatewayKeyInfo[]
  createKey(input: GatewayKeyCreateInput): Promise<GatewayKeyCreateResult>
  updateKey(patch: GatewayKeyUpdatePatch): Promise<GatewayKeyInfo>
  revokeKey(keyId: string): Promise<void>
  /** Host-internal: marks a gateway key blocked or unblocked (e.g. monthly cap reached). */
  setKeyBlocked(keyId: string, blocked: boolean, reason: string | null): Promise<void>
  /** Host-internal: issues a per-process random session token pushed to the gateway. */
  issueSessionToken(input: GatewaySessionTokenInput): string
  /** Host-internal: revokes a session token when its agent process exits. */
  revokeSessionToken(token: string): void
  /** Directory where daily `requests-YYYY-MM-DD.jsonl` files are written. */
  requestsDir(): string
  onStatus(listener: (status: GatewayStatus) => void): () => void
  onKeysChanged(listener: () => void): () => void
  onKeyRevoked(listener: (key: GatewayKeyInfo) => void): () => void
  onPortChanged(listener: (port: number, url: string) => void): () => void
  onRequestStart(listener: (request: GatewayRequestStart) => void): () => void
  onRequestEnd(listener: (record: GatewayRequestRecord) => void): () => void
}
