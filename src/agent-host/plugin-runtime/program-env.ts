// The environment a plugin's programs get: the user's own, as their terminal has it, without what
// is or may be a credential. A name that only looks like one goes too, since a program that needs
// it can be given it by the plugin, and one that leaks cannot be taken back.

import type { Platform } from '@shared/platform'
import { deleteEnv, type Env } from '../find-command'
import { secretKind } from '@shared/secret-shapes'

/** Kettu's own variables, Electron's, and the settings Git takes a header or a helper from. */
const OWN_NAME = /^(?:KETTU_|ELECTRON_|GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_|VALUE_))/i

/** Words that make a credential of whatever name holds them. */
const SECRET_WORD =
  /token|secret|passwo?r?d|passphrase|credential|api[_-]?key|private[_-]?key|access[_-]?key|session[_-]?key|authorization/i
/** The same as a word of its own, since each is also part of an ordinary one. */
const SECRET_SEGMENT =
  /(?:^|[^A-Za-z])(?:KEYS?|PASS|PWD|PW|AUTH|OAUTH|PAT|JWT|BEARER|COOKIES?|CREDS?|SIGNATURE|DSN)(?=$|[^A-Za-z])/i
/** Whole configurations and headers, which carry a provider's key with the rest. */
const CARRIER_NAME = /_HEADERS$|_CONFIG_CONTENT$|_CONNECTION_STRING$|^NPM_CONFIG_\/\//i

/** Names that match and hold none: the folder, and where the key agent answers. */
const KEPT_NAME = /^(?:PWD|OLDPWD|SSH_AUTH_SOCK|SSH_ASKPASS|GIT_ASKPASS|SUDO_ASKPASS|XAUTHORITY)$/i

const PROXY_NAME = /^(?:https?|all|ftp|socks)_proxy$/i
/** The sign-in of an address, `user:password@`, or a token in its place. */
const SIGN_IN = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s]*@/i
const SECRET_VALUE =
  /^(?:Bearer|Basic)\s+\S{8,}|\bsk-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|[?&](?:token|key|api_?key|access_token|auth|secret|password|sig)=[^&\s]{6,}/i

/** Whether a variable is, or may be, a credential. */
export function isSecretVariable(name: string, value: string): boolean {
  if (KEPT_NAME.test(name)) return false
  if (SECRET_WORD.test(name) || SECRET_SEGMENT.test(name) || CARRIER_NAME.test(name)) return true
  return SIGN_IN.test(value) || SECRET_VALUE.test(value) || secretKind(value) !== null
}

/** The user's environment for a plugin's program, without Kettu's, the agents' or anyone's keys. */
export function programEnv(base: Env): Env {
  const out: Env = {}
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || OWN_NAME.test(name)) continue
    if (PROXY_NAME.test(name)) {
      // The program still goes through the proxy; signing in to it is not the plugin's.
      out[name] = value.replace(SIGN_IN, '$1')
      continue
    }
    if (!isSecretVariable(name, value)) out[name] = value
  }
  return out
}

/** `base` with the plugin's own variables, which take the place of the ones that are there. */
export function withPluginEnv(
  base: Env,
  own: Readonly<Record<string, string>>,
  platform: Platform,
): Env {
  const out = { ...base }
  for (const [name, value] of Object.entries(own)) {
    deleteEnv(out, name, platform)
    out[name] = value
  }
  return out
}
