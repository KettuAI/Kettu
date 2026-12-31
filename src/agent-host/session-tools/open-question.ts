// A message to a workflow step that waits for the user: it is sent, but it is not their answer.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

const NOT_THE_ANSWER =
  'This workflow step is waiting for the user, and your message does not count as their answer: ' +
  'the question stays open. Ask the user to answer it themselves, in the step or on the ' +
  "workflow's card in the conversation it started from."

/** What `send_message` answers, with that said when its target still waits for the user. */
export function withOpenQuestion(
  sent: CallToolResult,
  asksUser: ((sessionId: string, hostId: string | null) => boolean) | undefined,
  hostId: string | null,
): CallToolResult {
  const target = sent.structuredContent?.id
  if (typeof target !== 'string' || asksUser?.(target, hostId) !== true) return sent
  return {
    ...sent,
    content: [...sent.content, { type: 'text', text: NOT_THE_ANSWER }],
    structuredContent: { ...sent.structuredContent, question_open: true },
  }
}
