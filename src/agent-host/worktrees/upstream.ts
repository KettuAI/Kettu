import type { ExecResult } from '../git/exec'

const HEADS = 'refs/heads/'

/**
 * The full name of the ref the base's branch tracks, or null when it is no local branch or tracks
 * none. `<branch>@{upstream}` cannot tell: without an upstream older versions of git, such as 2.39,
 * end it with 128, as they do for a broken repository. What git fails at here is an error.
 */
export async function upstreamRef(
  git: (args: string[]) => Promise<ExecResult>,
  base: string,
  fail: (label: string, result: ExecResult) => Error,
): Promise<string | null> {
  let ref = `${HEADS}${base}`
  if (base === 'HEAD') {
    const head = await git(['symbolic-ref', '--quiet', 'HEAD'])
    // Detached.
    if (head.failure === null && head.code === 1) return null
    if (head.failure !== null || head.code !== 0) throw fail('git symbolic-ref', head)
    ref = head.stdout.trim()
    if (!ref.startsWith(HEADS)) return null
  }
  const result = await git(['for-each-ref', '--format=%(refname)%00%(upstream)', ref])
  if (result.failure !== null || result.code !== 0) throw fail('git for-each-ref', result)
  // The name is a pattern to git, which also lists the branches below it as a folder.
  for (const line of result.stdout.split('\n')) {
    const [name, upstream] = line.split('\0')
    if (name === ref) return upstream || null
  }
  return null
}
