import type { ReplyCard } from '@shared/reply-cards'
import { Bars, Share } from './bars'
import { WaitRows } from './parts'
import { Columns, Lines, Scatter } from './plots'

export function Chart({ card }: { card: ReplyCard }) {
  switch (card.set.kind) {
    case 'line':
    case 'area':
      return <Lines card={card} />
    case 'column':
    case 'stacked':
      return <Columns card={card} />
    case 'share':
    case 'pie':
    case 'donut':
      return <Share card={card} />
    case 'scatter':
      return <Scatter card={card} />
    default:
      if (!card.head && !card.done) return <WaitRows count={3} />
      return <Bars card={card} />
  }
}
