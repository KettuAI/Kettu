// The agent host's side of installing the protocol converter, which main or the daemon does with
// its native component host.

import type { ProtocolBridgeFailureCode } from '@shared/protocol-bridge'
import { t } from '../i18n'

export interface ProtocolBridgeFailure {
  code: ProtocolBridgeFailureCode
  message: string
}

/** Main's or the daemon's answer: the installed binary, or why it could not be installed. */
export interface ProtocolBridgeAnswer {
  path: string | null
  error: ProtocolBridgeFailure | null
}

export class ProtocolBridgeInstallError extends Error {
  constructor(readonly failure: ProtocolBridgeFailure) {
    super(failure.message)
    this.name = 'ProtocolBridgeInstallError'
  }
}

/** Why the converter could not be installed, in the host's language, for a session's notice. */
export function protocolBridgeReason(error: unknown): string {
  const code = error instanceof ProtocolBridgeInstallError ? error.failure.code : 'unknown'
  return t(`notice.protocolBridgeReason.${code}`)
}
