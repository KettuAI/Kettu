import { SIDE_ANSWER_CHARS } from '../side-chat'

export const cutAnswer = (text: string): string =>
  text.length > SIDE_ANSWER_CHARS ? text.slice(0, SIDE_ANSWER_CHARS) : text
