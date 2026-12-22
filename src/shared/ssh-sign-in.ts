// The user's part of an SSH sign-in: questions a server asks at keyboard-interactive, such as a
// one-time code, which only the user answers, in a Kettu window. The answers are used once: never
// stored, logged or given to an agent.

export interface SshSignInPrompt {
  /** The server's own text, cleaned by `cleanServerText`; empty when it sent none. */
  text: string
  /** Whether the server lets the answer show while it is typed. */
  echo: boolean
}

/** One round of questions from one server, as the window that took the sign-in shows it. */
export interface SshSignInAsk {
  askId: string
  /** Counts the rounds of one sign-in, so an answer never reaches a later question. */
  round: number
  /** The session whose command needs it; null for a check from Settings. */
  sessionId: string | null
  /** The name the server that asks has in Kettu, or in the SSH config. */
  server: string
  /** Its `user@host`, with the port when known. */
  address: string
  /** The server the connection is for, when the one that asks is a jump host on the way there. */
  jumpFor?: string
  title: string
  instructions: string
  prompts: SshSignInPrompt[]
  /** How long the host still waits for the answers. */
  waitMs: number
}

export type SshSignInEnd =
  | 'done'
  /** Nobody is at a window that could show the question. */
  | 'away'
  | 'cancelled'
  | 'timeout'
  /** The server did not take the answers. */
  | 'rejected'
  /** The server asks in a way Kettu does not show, such as too many questions. */
  | 'unsupported'
  /** The connection was given up: the turn was stopped, or the server was removed. */
  | 'closed'

export const MAX_SIGN_IN_PROMPTS = 10
export const MAX_SIGN_IN_ROUNDS = 10
export const MAX_SIGN_IN_ANSWER_BYTES = 1000

const MAX_TITLE = 200
const MAX_TEXT = 1200
const MAX_TEXT_LINES = 24

// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-_])/g

/**
 * A server's text as plain text: no terminal escapes, control characters, or characters that are
 * invisible or change the direction of the text around them; at most `max` characters.
 */
export function cleanServerText(raw: string, max = MAX_TEXT, maxLines = MAX_TEXT_LINES): string {
  const lines = raw
    .slice(0, max * 8)
    .replace(ESCAPES, '')
    .replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/(?!\n)[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}]/gu, '')
    // A pile of combining marks would cover the lines around it.
    .replace(/(\p{M}{4})\p{M}+/gu, '$1')
    .split('\n')
    .map((line) => line.trimEnd())
  const text = lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .split('\n')
    .slice(0, maxLines)
    .join('\n')
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max).join('')}\u2026` : text
}

/** The same for a title, which is one line. */
export function cleanServerTitle(raw: string): string {
  return cleanServerText(raw.replace(/\s+/g, ' '), MAX_TITLE, 1)
}

/** Whether `value` can be sent as one answer: short, and with nothing that ends or edits a line. */
export function isSignInAnswer(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_SIGN_IN_ANSWER_BYTES &&
    new TextEncoder().encode(value).length <= MAX_SIGN_IN_ANSWER_BYTES &&
    !/\p{Cc}/u.test(value)
  )
}
