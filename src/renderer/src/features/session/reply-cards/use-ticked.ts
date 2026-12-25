import type { ReplyCard } from '@shared/reply-cards'
import { useCard } from './card-context'
import { DONE } from './readers'

/** The rows ticked now: those the user ticked, else those the agent says are done. */
export function useTicked(card: ReplyCard): [number[], (next: number[]) => void] {
  const { memory, remember } = useCard()
  const said = card.rows.flatMap((row, i) => (row.length > 1 && DONE.test(row.at(-1)!) ? [i] : []))
  return [
    memory.picked?.done?.map(Number) ?? said,
    (next) => remember({ picked: { done: next.map(String) } }),
  ]
}
