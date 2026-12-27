// Questions Codex asks through `request_user_input_async`: the tool returns at once, the turn goes
// on, and the question reaches the client as an agent message. The answer goes back as a user
// message in the form Codex's own client sends it.

import type { PermissionAnswer, PermissionRequest, SessionTarget } from '../connection'
import type { AsyncUserInputQuestion, ThreadItem } from './protocol'

const TOOL = 'request_user_input_async'
const TAG = 'send_user_message_question_reply'
const UNDELIVERED_TAG = 'kettu_question_card_undelivered'

export type AsyncQuestionItem = Extract<ThreadItem, { type: 'agentMessage' }> & {
  questions: AsyncUserInputQuestion[]
}

/** An agent message that carries questions for the user to answer. */
export function isAsyncQuestion(item: ThreadItem): item is AsyncQuestionItem {
  return (
    item.type === 'agentMessage' &&
    item.delivery === 'async' &&
    Array.isArray(item.questions) &&
    item.questions.length > 0
  )
}

/** The questions with their choices as a list, for a step that no card answers. */
export function questionsMarkdown(questions: readonly AsyncUserInputQuestion[]): string {
  return questions
    .map((question, index) => {
      const choices = (question.options ?? []).map((choice) => `\n   - ${choice}`).join('')
      return `${index + 1}. ${question.title}${choices}`
    })
    .join('\n')
}

export interface QuestionReply {
  itemId: string
  index: number
  question: string
  answer: string
}

/** The message that answers questions of one item; a question left out is a skipped one. */
export function replyText(answers: readonly QuestionReply[]): string {
  const body = answers.map(({ itemId, index, question, answer }) => ({
    questionItemId: JSON.stringify([TOOL, itemId, index]),
    question,
    answer,
  }))
  return `<${TAG}>\n${JSON.stringify(body)}\n</${TAG}>`
}

/** The answers a reply message holds; null for any other message, or one that is not well formed. */
export function parseReply(text: string): QuestionReply[] | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith(`<${TAG}>`) || !trimmed.endsWith(`</${TAG}>`)) return null
  let body: unknown
  try {
    body = JSON.parse(trimmed.slice(TAG.length + 2, -(TAG.length + 3)))
  } catch {
    return null
  }
  if (!Array.isArray(body) || body.length === 0) return null
  const replies: QuestionReply[] = []
  for (const entry of body as unknown[]) {
    const { questionItemId, question, answer } = (entry ?? {}) as Record<string, unknown>
    if (typeof questionItemId !== 'string' || typeof answer !== 'string') return null
    let key: unknown
    try {
      key = JSON.parse(questionItemId)
    } catch {
      return null
    }
    if (!Array.isArray(key) || key[0] !== TOOL) return null
    const [, itemId, index] = key as unknown[]
    if (typeof itemId !== 'string' || typeof index !== 'number') return null
    replies.push({ itemId, index, question: typeof question === 'string' ? question : '', answer })
  }
  return replies
}

/**
 * Feedback steered back into a running turn when Kettu refuses to display a
 * `request_user_input_async` card. Codex's built-in tool already returned `{ accepted: true }`
 * before Kettu saw the item, so steering this notice informs the caller that the card was not
 * delivered and must not be referenced as awaiting user input.
 */
export function undeliveredQuestionText(
  item: Pick<AsyncQuestionItem, 'id' | 'questions'>,
  reason: string,
): string {
  const body = {
    questionItemId: JSON.stringify([TOOL, item.id]),
    delivered: false,
    questions: item.questions.map((question) => question.title),
    reason,
  }
  return (
    `<${UNDELIVERED_TAG}>\n` +
    `${JSON.stringify(body)}\n` +
    `</${UNDELIVERED_TAG}>\n` +
    `The interactive question card was not delivered to the user: ${reason} Do not ask the user to answer a question card.`
  )
}

/** The question item id of an undelivered-card notice, or null for any other user message. */
export function parseUndeliveredQuestion(text: string): string | null {
  const trimmed = text.trim()
  const open = `<${UNDELIVERED_TAG}>`
  const close = `</${UNDELIVERED_TAG}>`
  if (!trimmed.startsWith(open)) return null
  const end = trimmed.indexOf(close, open.length)
  if (end === -1) return null
  let body: unknown
  try {
    body = JSON.parse(trimmed.slice(open.length, end))
  } catch {
    return null
  }
  const { questionItemId, delivered } = (body ?? {}) as Record<string, unknown>
  if (delivered !== false || typeof questionItemId !== 'string') return null
  let key: unknown
  try {
    key = JSON.parse(questionItemId)
  } catch {
    return null
  }
  if (!Array.isArray(key) || key[0] !== TOOL || typeof key[1] !== 'string') return null
  return key[1]
}

/**
 * Asks the user an async question through `target` and relays either the user's answer or, when
 * the host rejects the card as unavailable, an undelivered-card notice into the active turn.
 */
export async function handleAsyncQuestion(options: {
  item: AsyncQuestionItem
  request: PermissionRequest
  reply: (answer: PermissionAnswer) => string | null
  target: Pick<SessionTarget, 'requestPermission' | 'send'>
  steerNotice: (text: string) => Promise<unknown>
}): Promise<void> {
  let answer: PermissionAnswer
  try {
    // Nothing of Codex's waits on the answer; the host settles the request when it must.
    answer = await options.target.requestPermission(options.request, new AbortController().signal)
  } catch {
    return
  }
  if (answer !== 'cancelled' && 'unsupported' in answer) {
    await options
      .steerNotice(undeliveredQuestionText(options.item, answer.unsupported))
      .catch(() => {})
    return
  }
  const reply = options.reply(answer)
  if (reply !== null) options.target.send(reply, { approval: true, now: true })
}
