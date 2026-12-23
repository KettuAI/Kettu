import { SIDE_ANSWER_CHARS } from '../side-chat'
import { cutText } from '@shared/whole-text'

export const cutAnswer = (text: string): string =>
  text.length > SIDE_ANSWER_CHARS ? cutText(text, SIDE_ANSWER_CHARS) : text
