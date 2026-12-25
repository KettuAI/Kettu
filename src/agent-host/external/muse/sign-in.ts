// Signing in to Muse: `mused login` opens a browser window of its own, waits until the user has
// signed in there and keeps the sign-in in the account's folder.

import type { HostedSpawn } from '../../driver'
import type { Env } from '../../find-command'
import { ExternalError, record, text } from '../types'
import { musedEnv } from './program'

const SIGN_IN_SECONDS = 600
const OUTPUT = 64 * 1024

/** No browser mused can drive was found, which the user puts right by installing one. */
export class NoBrowserError extends Error {}

export async function signInToMuse(options: {
  program: string
  folder: string
  env: Env
  /** The browser to open; without one mused picks the first it finds. */
  browser: string | null
  spawn: HostedSpawn
  signal: AbortSignal
}): Promise<void> {
  const { program, folder, env, browser, spawn, signal } = options
  signal.throwIfAborted()
  const child = spawn({
    command: program,
    args: [
      ...['--json', 'login', '--no-attach', '--timeout', String(SIGN_IN_SECONDS)],
      ...(browser ? ['--browser', browser] : []),
    ],
    env: musedEnv(env, folder),
    signal,
  })
  let out = ''
  child.stdout?.on('data', (chunk: Buffer) => (out = (out + chunk.toString('utf8')).slice(-OUTPUT)))
  let err = ''
  child.stderr?.on('data', (chunk: Buffer) => (err = (err + chunk.toString('utf8')).slice(-OUTPUT)))
  child.stdin?.end()
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  signal.throwIfAborted()
  if (code === 0) return
  const reason = failureText(out) ?? failureText(err) ?? (err.trim().split('\n').at(-1) || '')
  // The sign-in is kept before the assistant's computer is woken, which may still be asleep.
  if (code === 5) return
  if (
    /\bbrowser\b.*\b(?:not found|no |install)|no (?:chrom|supported browser)|\bdisplay\b/i.test(
      reason,
    )
  ) {
    throw new NoBrowserError(reason)
  }
  throw new ExternalError('signed_out', reason || 'The sign-in did not finish')
}

function failureText(output: string): string | null {
  const start = output.indexOf('{')
  if (start < 0) return null
  try {
    const answer = record(JSON.parse(output.slice(start)))
    return text(answer.error) ?? text(answer.message)
  } catch {
    return null
  }
}
