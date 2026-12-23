import type { Exec } from '../git/exec'

/**
 * A git that ends `<branch>@{upstream}` with 128 when the branch has no upstream, as git 2.39 does;
 * newer versions end it with 1. All else is the real git.
 */
export function oldGit(exec: Exec): Exec {
  return async (file, args, options) => {
    const result = await exec(file, args, options)
    const rev = args.find((arg) => /@\{u(pstream)?\}/i.test(arg))
    if (!rev || args[0] !== 'rev-parse' || result.failure !== null || result.code !== 1) {
      return result
    }
    const branch = rev.slice(0, rev.indexOf('@{'))
    const upstream = await exec(
      'git',
      ['for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`],
      options,
    )
    // One that is set but gone ends with 1 there too.
    if (upstream.stdout.trim() !== '') return result
    const stderr = `fatal: no upstream configured for branch '${branch}'\n`
    return { ...result, code: 128, stdout: '', stderr }
  }
}
