// Problems a Marketplace check found, in two languages.

import type { MarketProblem, MarketProblemCheck } from '@shared/market-publish'
import type { HostKey } from '../i18n'
import { english, user, type Say } from '../localized-error'

type Params = Record<string, string | number>

const CHECK_KEY = 'marketPublish.check.'
const PATH_KEYS = new Set(['link', 'pathIsLink', 'pathTooLong', 'nameTooLong', 'nameCharacters'])
const LIMIT_KEYS = new Set(['tooManyFiles', 'folderTooLarge', 'bundleTooLarge', 'fileTooLarge'])
/** Problems of a folder that is nothing Kettu can publish, which no check of a version covers. */
const NOT_A_VERSION = new Set([
  'nothingAt',
  'folderOrBundle',
  'unknownFolder',
  'manyBundles',
  'harnessPlugin',
  'scriptNotAllowed',
])

/** The check of a version that a problem's key belongs to; none for one that is not about a version. */
function checkOf(key: string): MarketProblemCheck | undefined {
  if (!key.startsWith(CHECK_KEY)) return undefined
  const name = key.slice(CHECK_KEY.length)
  if (NOT_A_VERSION.has(name)) return undefined
  if (name.startsWith('secret.')) return 'secrets'
  if (PATH_KEYS.has(name)) return 'paths'
  if (LIMIT_KEYS.has(name)) return 'limits'
  return 'manifest'
}

/**
 * A problem a check found: `message` in English, which agents and logs read, and `text` in the
 * user's language for the interface when that differs. `check` says which check of the version it
 * belongs to, for the interface to list it there.
 */
export function problemWith(
  path: string | undefined,
  build: (say: Say) => string,
  check?: MarketProblemCheck,
): MarketProblem {
  const message = build(english)
  const text = build(user)
  return {
    ...(path === undefined ? {} : { path }),
    message,
    ...(text === message ? {} : { text }),
    ...(check ? { check } : {}),
  }
}

export function problem(path: string | undefined, key: HostKey, params?: Params): MarketProblem {
  return problemWith(path, (say) => say(key, params), checkOf(key))
}

/** A problem that is a failure's two texts. */
export function problemOf(message: string, text: string): MarketProblem {
  return { message, ...(text === message ? {} : { text }) }
}

/** The problems as an agent reads them, without the interface's text. */
export function forAgent(problems: readonly MarketProblem[]): MarketProblem[] {
  return problems.map(({ path, message }) => ({ ...(path === undefined ? {} : { path }), message }))
}
