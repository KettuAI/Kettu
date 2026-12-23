/**
 * An agent's question as a card shows it: its first line as the title and what follows, such as
 * the previews of its choices, as text of its own. A question of one line has no more than a title.
 */
export function splitQuestion(question: string): { title: string; body: string | null } {
  const lines = question.split(/\r\n?|\n/)
  const first = lines.findIndex((line) => line.trim() !== '')
  if (first === -1) return { title: question, body: null }
  const rest = lines.slice(first + 1)
  const start = rest.findIndex((line) => line.trim() !== '')
  if (start === -1) return { title: question, body: null }
  return { title: lines[first]!.trim(), body: rest.slice(start).join('\n').trimEnd() }
}
