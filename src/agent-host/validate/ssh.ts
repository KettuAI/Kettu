// Checks the parameters of the SSH servers' calls.

import {
  isValidSshAgentProvider,
  isValidSshHost,
  isValidSshPort,
  isValidSshUsername,
  type SshAgentProvider,
  type SshDraftLogin,
  type SshDraftProbeParams,
} from '@shared/ssh-vault'
import { invalidParams } from '../errors'
import { type Fields, string, fields, ID_CHARS, optionalString } from './fields'

export const SSH_REQUEST_ID_CHARS = 128

const SSH_PASSWORD_CHARS = 4096

const SSH_PRIVATE_KEY_CHARS = 64 * 1024

const SSH_PUBLIC_KEY_CHARS = 16 * 1024

const SSH_PATH_CHARS = 4096

const SSH_KEY_ALGORITHM_RE = /^[A-Za-z0-9._@+-]{1,128}$/

const SSH_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/

export function sshPathField(o: Fields, key: string): string {
  const value = string(o, key, SSH_PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} must not contain NUL`)
  return value
}

export function sshAgentProvider(value: unknown): SshAgentProvider {
  if (!isValidSshAgentProvider(value)) {
    throw invalidParams('agentProvider must be system, 1password or custom')
  }
  return value
}

function sshDraftLogin(value: unknown): SshDraftLogin {
  const o = fields(value)
  if (o.kind === 'saved') {
    return { kind: 'saved', credentialId: string(o, 'credentialId', ID_CHARS) }
  }
  if (o.kind !== 'typed') throw invalidParams('login.kind must be saved or typed')
  const passphrase = optionalString(o, 'passphrase', SSH_PASSWORD_CHARS)
  switch (o.authType) {
    case 'managed_password':
      return {
        kind: 'typed',
        authType: 'managed_password',
        password: string(o, 'password', SSH_PASSWORD_CHARS),
      }
    case 'managed_key':
      return {
        kind: 'typed',
        authType: 'managed_key',
        privateKey: string(o, 'privateKey', SSH_PRIVATE_KEY_CHARS),
        ...(passphrase === undefined ? {} : { passphrase }),
      }
    case 'key_file':
      return {
        kind: 'typed',
        authType: 'key_file',
        keyFilePath: sshPathField(o, 'keyFilePath'),
        ...(passphrase === undefined ? {} : { passphrase }),
      }
    case 'ssh_agent': {
      const agentPublicKey = optionalString(o, 'agentPublicKey', SSH_PUBLIC_KEY_CHARS)
      return {
        kind: 'typed',
        authType: 'ssh_agent',
        agentProvider: sshAgentProvider(o.agentProvider),
        ...(o.agentSocketPath === undefined
          ? {}
          : { agentSocketPath: sshPathField(o, 'agentSocketPath') }),
        ...(agentPublicKey === undefined ? {} : { agentPublicKey }),
      }
    }
    default:
      throw invalidParams(
        'login.authType must be managed_password, managed_key, key_file or ssh_agent',
      )
  }
}

export function sshDraftProbeParams(params: unknown): SshDraftProbeParams {
  const o = fields(params)
  const host = string(o, 'host', 255)
  if (!isValidSshHost(host)) throw invalidParams('host is not a valid SSH host')
  const username = string(o, 'username', 255)
  if (!isValidSshUsername(username)) throw invalidParams('username is not a valid SSH user name')
  if (typeof o.port !== 'number' || !isValidSshPort(o.port)) {
    throw invalidParams('port must be an integer from 1 to 65535')
  }
  const jumpServerId = optionalString(o, 'jumpServerId', ID_CHARS)
  let trustedKey: SshDraftProbeParams['trustedKey']
  if (o.trustedKey !== undefined) {
    const k = fields(o.trustedKey)
    const algorithm = string(k, 'algorithm', 128)
    const fingerprint = string(k, 'fingerprint', 64)
    if (!SSH_KEY_ALGORITHM_RE.test(algorithm)) {
      throw invalidParams('trustedKey.algorithm is not a key algorithm')
    }
    if (!SSH_FINGERPRINT_RE.test(fingerprint)) {
      throw invalidParams('trustedKey.fingerprint must be a SHA256 fingerprint')
    }
    trustedKey = { algorithm, fingerprint }
  }
  if (o.signIn !== undefined && typeof o.signIn !== 'boolean') {
    throw invalidParams('signIn must be a boolean')
  }
  return {
    requestId: string(o, 'requestId', SSH_REQUEST_ID_CHARS),
    host,
    port: o.port,
    username,
    ...(jumpServerId === undefined ? {} : { jumpServerId }),
    login: sshDraftLogin(o.login),
    ...(trustedKey ? { trustedKey } : {}),
    ...(o.signIn === undefined ? {} : { signIn: o.signIn }),
  }
}
