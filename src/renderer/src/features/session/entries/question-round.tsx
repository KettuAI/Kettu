import { QuestionCard, type QuestionCardProps } from './question-card'

/**
 * An agent's questions: layout is governed by the `thread.questionLayout` setting for every agent
 * (`permission.questionsTogether` stays on the wire for older clients without forcing the layout).
 */
export function AskCard(props: QuestionCardProps) {
  return <QuestionCard {...props} />
}
