// Host-side Kettu gateway supervisor interface and stub implementation.
// Full helper supervision, control protocol, gateway keys, and session tokens follow.

import path from 'node:path'
import {
  GATEWAY_DEFAULT_HOST,
  GATEWAY_REQUESTS_DIRNAME,
  type GatewayKeyCreateInput,
  type GatewayKeyCreateResult,
  type GatewayKeyInfo,
  type GatewayKeyUpdatePatch,
  type GatewayRequestRecord,
  type GatewayRequestStart,
  type GatewayStatus,
} from '@shared/gateway'
import type { AgentId } from '@shared/thread'
import { HostError } from '../errors'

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

const NOT_IMPLEMENTED = 'Kettu gateway supervisor is not yet initialized on this host.'

export class StubGatewayManager implements GatewayManagerService {
  constructor(private readonly userDataPath: string) {}

  status(): GatewayStatus {
    return {
      state: 'stopped',
      host: GATEWAY_DEFAULT_HOST,
      port: null,
      url: null,
      version: null,
      restarts: 0,
      errorCode: null,
      error: null,
      startedAt: null,
      inFlight: 0,
    }
  }

  async ensureRunning(): Promise<GatewayStatus> {
    return this.status()
  }

  async retry(): Promise<GatewayStatus> {
    return this.status()
  }

  activeRequests(): GatewayRequestStart[] {
    return []
  }

  listKeys(): GatewayKeyInfo[] {
    return []
  }

  async createKey(): Promise<GatewayKeyCreateResult> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async updateKey(): Promise<GatewayKeyInfo> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async revokeKey(): Promise<void> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  async setKeyBlocked(): Promise<void> {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  issueSessionToken(): string {
    throw new HostError('unavailable', NOT_IMPLEMENTED)
  }

  revokeSessionToken(): void {}

  requestsDir(): string {
    return path.join(this.userDataPath, GATEWAY_REQUESTS_DIRNAME)
  }

  onStatus(): () => void {
    return () => {}
  }

  onKeysChanged(): () => void {
    return () => {}
  }

  onKeyRevoked(): () => void {
    return () => {}
  }

  onPortChanged(): () => void {
    return () => {}
  }

  onRequestStart(): () => void {
    return () => {}
  }

  onRequestEnd(): () => void {
    return () => {}
  }
}
