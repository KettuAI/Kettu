// Answers Kettu's side-chat and next-message suggestion prompts without running a scripted
// scenario or echoing Kettu's own instructions back into the reply.

import type { StopReason } from '@agentclientprotocol/sdk/unstable'
import type { Turn } from './turn.ts'

const FORK_PREFIX = 'You are in a side conversation, not the main thread.'
const HIDDEN_PREFIX =
  "Kettu asks you a side question about one of the user's sessions with a coding agent."
const QUESTION_MARKER = '\n\nSide question:\n'
const SUGGEST_PREFIX = 'Write the message the user is most likely to send next in this session'

/** Extracts the side question from a Kettu side-chat or fork suggestion prompt, or null. */
export function sideQuestionOf(text: string): string | null {
  if (!text.startsWith(FORK_PREFIX) && !text.startsWith(HIDDEN_PREFIX)) return null
  const at = text.lastIndexOf(QUESTION_MARKER)
  if (at === -1) return null
  return text.slice(at + QUESTION_MARKER.length).trim()
}

export const isSideQuestionPrompt = (text: string): boolean => sideQuestionOf(text) !== null

/** Replies to a Kettu side-chat or next-message suggestion prompt; null for any other prompt. */
export function sideQuestionReply(text: string): string | null {
  const question = sideQuestionOf(text)
  if (question === null) return null
  if (question.startsWith(SUGGEST_PREFIX)) return 'Run the tests to verify the fix'
  const line = question
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part !== '' && !part.startsWith('>'))
  return line ? `Side answer: ${line}` : 'Side answer.'
}

export async function sideQuestion(turn: Turn): Promise<StopReason> {
  const reply = sideQuestionReply(turn.text) ?? 'Side answer.'
  await turn.send({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: reply },
  })
  return 'end_turn'
}
