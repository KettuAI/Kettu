// The user's part of a sign-in over the system's own ssh, on macOS and Linux: a master connection
// whose keyboard-interactive questions the user answers in a Kettu window, and whose commands then
// share it. Only those questions pass. Host keys, passwords, passphrases and PINs are refused, as
// in BatchMode.
//
// ssh asks through SSH_ASKPASS, a small script. Its question and the answer cross the stderr that
// Node gives ssh, an unnamed socket pair only ssh and what it starts hold: there is no file, FIFO
// or port another process could open, and the answer is in no argument or variable. A nonce the
// server does not know marks the script's lines, so a banner cannot pass for a question.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import type { SshProgram } from '../../remote-host/ssh'
import { SshSignInError, type SshSignInFlow } from './sign-in'

/** A server that takes keyboard-interactive after what ssh could do on its own, and its address. */
const KEYBOARD_REFUSED = /^(\S+@\S+): Permission denied \([^)]*keyboard-interactive[^)]*\)/gm
/** What ssh says when its ProxyJump or ProxyCommand ended, which hides that one's own reason. */
const PROXY_ENDED = /UNKNOWN port 65535/

/** Whether a server wants the user; with `address`, only when it is that one, `user@host`. */
export const asksForUser = (stderr: string, address?: string): boolean =>
  [...stderr.matchAll(KEYBOARD_REFUSED)].some(
    ([, by]) => address === undefined || by!.toLowerCase() === address.toLowerCase(),
  )
export const proxyEnded = (stderr: string): boolean => PROXY_ENDED.test(stderr)

/** Whether a server turned the sign-in down, rather than the network or the next hop. */
const refused = (stderr: string): boolean =>
  /Permission denied|Too many authentication|Received disconnect|Connection closed by (?!UNKNOWN)/i.test(
    stderr,
  )

/**
 * Runs ssh and stops it when this side closes the pipe, also when Kettu itself is gone: ssh asks
 * nothing of its stdin, so it would otherwise stay connected with nobody using it.
 *
 * ssh and the script ignore SIGTERM: the ssh of Debian and Ubuntu starts the script to show the
 * server's instructions and sends it that at once, before it could say them. SIGHUP stops ssh.
 */
const WRAPPER = `exec 3<&0
(trap '' TERM; exec "$@") </dev/null 3<&- &
ssh=$!
printf '\\n%s pid %s\\n' "$KETTU_ASK" "$ssh" >&2
trap 'kill -HUP "$ssh" 2>/dev/null' TERM INT HUP
{ read -r _ <&3; kill -HUP "$ssh"; } 2>/dev/null &
watch=$!
wait "$ssh"; code=$?
kill "$watch" 2>/dev/null
exit "$code"
`

const ASKPASS = `#!/bin/sh
if [ "$SSH_ASKPASS_PROMPT" = none ]; then
  printf '\\n%s note\\n%s\\n%s end\\n' "$KETTU_ASK" "$1" "$KETTU_ASK" >&2
  exit 0
fi
printf '\\n%s ask %s %s\\n%s\\n%s end\\n' "$KETTU_ASK" "$$" "$PPID" "$1" "$KETTU_ASK" >&2
while IFS= read -r line <&2; do
  case $line in
    "$$+"*) printf '%s\\n' "\${line#*+}"; exit 0 ;;
    "$$-") exit 1 ;;
  esac
done
exit 1
`

/** Since OpenSSH 8.5, which names the connection a question belongs to: `(user@host) `. */
const QUESTION = /^\(([^\n]+?@[^\n]+?)\) ([\s\S]*)$/
/** ssh's own note about a security key, which is not the server's text. */
const KEY_NOTE = /^Confirm user presence for key /
const MIN_VERSION = 8.05
const MAX_SAID = 16 * 1024
const KILL_AFTER_MS = 3_000
/** How long ssh's last words may take to come after it exited. */
const LAST_WORDS_MS = 250

/** Whether `ssh -V` names a version whose questions can be told apart. */
export function namesQuestions(version: string): boolean {
  const match = /OpenSSH_(?:for_Windows_)?(\d+)\.(\d+)/.exec(version)
  return match !== null && Number(match[1]) + Number(match[2]) / 100 >= MIN_VERSION
}

/**
 * An ssh configuration that holds for every hop, which options on the command line do not, with
 * the user's own behind it. `ask` lets keyboard-interactive through, once; otherwise no hop asks
 * anything.
 */
export function hopConfig(ask: boolean, includes: readonly string[]): string {
  return [
    ...(ask
      ? [
          'BatchMode no',
          'PasswordAuthentication no',
          'KbdInteractiveAuthentication yes',
          'NumberOfPasswordPrompts 1',
        ]
      : ['BatchMode yes']),
    'LogLevel INFO',
    ...includes.map((file) => `Include "${file}"`),
    '',
  ].join('\n')
}

export interface MasterOptions {
  program: SshProgram
  /** ssh's arguments for a master connection, given the options that report it is up. */
  args(ready: string[]): string[]
  /** Holds the script while the user signs in; only this user can open it. */
  askDir: string
  platform: NodeJS.Platform
  flow: SshSignInFlow
  /** Names the target; a jump host is named as ssh names it. */
  target: { name: string; address: string }
  signal: AbortSignal
}

export interface SshMaster {
  /** Whether the user answered to open it. */
  readonly answered: boolean
  /** Closes the connection; safe to call again. */
  close(): void
  /** Resolves once it is closed, by either side. */
  readonly closed: Promise<void>
}

/** ssh ended without asking the user anything, so its first failure is the one to report. */
export class SshMasterFailedError extends Error {}

function utf8Locale(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
  // In any other locale ssh escapes what is not ASCII in the server's text.
  if (/utf-?8/i.test(locale)) return {}
  return { LC_ALL: platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' }
}

/** Opens a master connection, with the user answering what its servers ask. */
export async function openMaster(options: MasterOptions): Promise<SshMaster> {
  const { flow, program, signal, target } = options
  await flow.prepare()
  const askpass = path.join(options.askDir, 'askpass')
  await writeFile(askpass, ASKPASS, { mode: 0o700 })
  await chmod(askpass, 0o700)
  if (signal.aborted) throw new SshMasterFailedError()

  const mark = randomBytes(16).toString('hex')
  const ready = randomBytes(16).toString('hex')
  const env = program.env ?? process.env
  const child = spawn(
    '/bin/sh',
    [
      '-c',
      WRAPPER,
      'kettu-ssh',
      program.command,
      ...options.args(['-o', 'PermitLocalCommand=yes', '-o', `LocalCommand=echo ${ready} >&2`]),
    ],
    {
      env: {
        ...env,
        ...utf8Locale(env, options.platform),
        SSH_ASKPASS: askpass,
        SSH_ASKPASS_REQUIRE: 'force',
        // ssh sets it to `none` for text that is no question.
        SSH_ASKPASS_PROMPT: '',
        KETTU_ASK: mark,
      },
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  )
  const stderr = child.stderr as unknown as Duplex
  child.stdin.on('error', () => {})
  stderr.on('error', () => {})

  let gone = false
  const closed = new Promise<void>((resolve) => {
    const over = (): void => {
      gone = true
      resolve()
    }
    child.once('error', over)
    child.once('close', over)
    child.once('exit', () => setTimeout(over, LAST_WORDS_MS).unref())
  })
  const close = (): void => {
    if (gone) return
    child.stdin.end()
    child.kill()
    setTimeout(() => {
      if (!gone) child.kill('SIGKILL')
    }, KILL_AFTER_MS).unref()
  }

  return new Promise<SshMaster>((resolve, reject) => {
    let settled = false
    let answered = false
    let sshPid = ''
    /** What ssh printed since the last question: the server's title and instructions, mostly. */
    let said = ''
    let line = ''
    let question: { pid: string; parent: string; lines: string[] } | null = null
    let note: string[] | null = null

    const settle = (error: Error | null): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      said = ''
      line = ''
      if (!error) {
        // Only drains what the servers print from here on.
        stderr.removeAllListeners('data')
        stderr.resume()
        resolve({ answered, close, closed })
        return
      }
      close()
      if (error instanceof SshSignInError) flow.end(error.reason)
      reject(error)
    }
    const onAbort = (): void => settle(new SshMasterFailedError())
    signal.addEventListener('abort', onAbort, { once: true })
    void flow.failed.then(settle)
    void closed.then(() =>
      settle(
        answered && refused(said)
          ? new SshSignInError(target.name, 'rejected')
          : new SshMasterFailedError(),
      ),
    )

    const reply = (text: string): void => {
      if (!gone) stderr.write(text)
    }
    const ask = (asked: { pid: string; parent: string; lines: string[] }): void => {
      const match = QUESTION.exec(asked.lines.join('\n'))
      if (!match) {
        reply(`${asked.pid}-\n`)
        return
      }
      const instructions = said
        .split('\n')
        .filter((text) => !text.startsWith('** '))
        .join('\n')
      said = ''
      const isTarget = asked.parent === sshPid
      flow
        .ask({
          server: isTarget ? target.name : match[1]!,
          address: isTarget ? target.address : match[1]!,
          ...(isTarget ? {} : { jumpFor: target.name }),
          title: '',
          instructions,
          // ssh does not say whether the answer may show, so it never does.
          prompts: [{ prompt: match[2]!, echo: false }],
        })
        .then(([answer]) => {
          answered = true
          reply(`${asked.pid}+${answer ?? ''}\n`)
        }, settle)
    }
    const onLine = (text: string): void => {
      if (note) {
        if (text === `${mark} end`) {
          const told = note.join('\n')
          note = null
          if (!KEY_NOTE.test(told)) said = `${said}${told}\n`.slice(-MAX_SAID)
        } else if (note.length < 200) note.push(text)
        return
      }
      if (question) {
        if (text === `${mark} end`) {
          const asked = question
          question = null
          ask(asked)
        } else if (question.lines.length < 200) question.lines.push(text)
        return
      }
      if (text === ready) {
        settle(null)
        return
      }
      if (text.startsWith(`${mark} `)) {
        const [, kind, pid, parent] = text.split(' ')
        if (kind === 'pid' && pid) sshPid = pid
        else if (kind === 'note') note = []
        else if (kind === 'ask' && pid && parent) question = { pid, parent, lines: [] }
        return
      }
      said = `${said}${text}\n`.slice(-MAX_SAID)
    }
    stderr.setEncoding('utf8')
    stderr.on('data', (chunk: string) => {
      const lines = (line + chunk).split('\n')
      line = lines.pop()!.slice(-MAX_SAID)
      for (const text of lines) {
        if (settled) return
        onLine(text.replace(/\r$/, ''))
      }
    })
  })
}

/** A folder only this user can open, for the script and the configuration of one sign-in. */
export async function withPrivateDir<T>(
  parent: string,
  use: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(parent, 'ask-'))
  try {
    await chmod(dir, 0o700)
    return await use(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
