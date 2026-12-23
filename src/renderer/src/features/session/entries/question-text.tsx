import { cn } from '@renderer/lib/utils'

/** What follows a question's first line, as plain text with its line breaks and indentation. */
export function QuestionText({ text, className }: { text: string; className?: string }) {
  return (
    <div data-selectable="" className={cn('ks-question-text', className)} dir="auto">
      {text}
    </div>
  )
}
