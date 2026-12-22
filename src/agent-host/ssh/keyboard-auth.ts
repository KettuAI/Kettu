// The sign-in order of an ssh2 connection that may ask the user: what Kettu has saved goes first,
// as without this, and keyboard-interactive only when the server still offers it after that.

import type { AuthenticationType, AuthHandlerMiddleware, ConnectConfig } from 'ssh2'
import type { SshSignInFlow, SshSignInQuestion } from './sign-in'

/** Steps a server may ask for one after the other, as with `publickey,keyboard-interactive`. */
const MAX_STEPS = 6
const KEYBOARD = 'keyboard-interactive'
const FAILURE = /USERAUTH_FAILURE \(([^)]*)\)/

export interface KeyboardAuthOptions {
  flow: SshSignInFlow
  username: string
  who: Pick<SshSignInQuestion, 'server' | 'address' | 'jumpFor'>
  /** Only the user's part is left; from here their own time limit counts. */
  waiting(): void
  /** The server has their answers, and refused them if the connection now fails. */
  answered(): void
  /** The server took the answers and goes on with another step. */
  passed(): void
  fail(error: Error): void
}

/** `connect()` settings that add the user's part to `auth`, the saved sign-in's own. */
export function keyboardAuth(
  auth: Partial<ConnectConfig>,
  options: KeyboardAuthOptions,
): Partial<ConnectConfig> {
  const { flow, fail } = options
  const saved: AuthenticationType[] = [
    ...(auth.password !== undefined ? (['password'] as const) : []),
    ...(auth.privateKey !== undefined ? (['publickey'] as const) : []),
    ...(auth.agent !== undefined ? (['agent'] as const) : []),
  ]
  let queue: AuthenticationType[] = ['none', ...saved]
  let last: AuthenticationType | null = null
  let steps = 0
  let asked = false
  // ssh2 does not pass on the methods left after an agent's keys, only names them here.
  let offered: string[] = []

  const prompt = (
    name: string,
    instructions: string,
    _lang: string,
    prompts: readonly { prompt: string; echo?: boolean }[],
    finish: (answers: string[]) => void,
  ): void => {
    flow.ask({ ...options.who, title: name, instructions, prompts }).then((answers) => {
      options.answered()
      finish(answers)
    }, fail)
  }

  const authHandler: AuthHandlerMiddleware = (left, partial, next) => {
    if (left && last !== 'agent') offered = left
    if (partial && last !== 'agent') {
      if (++steps >= MAX_STEPS) return false
      if (last === KEYBOARD) options.passed()
      queue = saved.filter(
        (method) => method !== last && offered.includes(method === 'agent' ? 'publickey' : method),
      )
      asked = false
    }
    const method = queue.shift()
    if (method) {
      last = method
      return method
    }
    // One sign-in per connection: a wrong answer ends it instead of asking again.
    if (asked || !offered.includes(KEYBOARD)) return false
    asked = true
    last = KEYBOARD
    options.waiting()
    flow.prepare().then(() => next({ type: KEYBOARD, username: options.username, prompt }), fail)
    return undefined
  }

  return {
    ...auth,
    authHandler,
    ...(auth.agent === undefined
      ? {}
      : {
          debug: (message: string) => {
            const methods = FAILURE.exec(message)?.[1]
            if (methods !== undefined) offered = methods.split(',')
          },
        }),
  }
}
