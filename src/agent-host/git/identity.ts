// Who a commit Kettu itself makes is from, when Git knows no one: nothing is written to any config.

import type { Exec } from './exec'

const NAME = ['-c', 'user.name=Kettu']
const EMAIL = ['-c', 'user.email=kettu@localhost']
/** What the user did set stays, so only what is missing is given, and Git's guesses do not count. */
const GIVEN = [EMAIL, NAME, [...NAME, ...EMAIL]]

export interface IdentityOptions {
  timeoutMs: number
  signal?: AbortSignal
}

/**
 * The options that go before the subcommand of a commit or merge Kettu makes in `cwd`: none when Git
 * has an identity for it, from the environment or its config. They are arguments, not environment
 * variables, so they reach the Git that runs whatever starts it. Never for a commit of the user's or
 * an agent's.
 */
export async function identityArgs(
  exec: Exec,
  cwd: string,
  options: IdentityOptions,
): Promise<string[]> {
  /** Whether Git can name both; null when it did not run to its end. */
  const known = async (args: readonly string[]): Promise<boolean | null> => {
    for (const who of ['GIT_COMMITTER_IDENT', 'GIT_AUTHOR_IDENT']) {
      const result = await exec('git', [...args, 'var', who], { cwd, ...options })
      if (result.failure !== null) return null
      if (result.code !== 0) return false
    }
    return true
  }
  if ((await known([])) !== false) return []
  for (const given of GIVEN) {
    const found = await known(['-c', 'user.useConfigOnly=true', ...given])
    if (found === null) return []
    if (found) return given
  }
  // Something else is wrong, which the commit itself then tells.
  return []
}
