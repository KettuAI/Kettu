import type { MarketHeard } from '@shared/market-people'
import { usePeople } from './people-data'

const NOTHING: readonly MarketHeard[] = []

/** What makers answered to the feedback of this account and it has not read yet. */
export function useHeard(): readonly MarketHeard[] {
  return usePeople({ do: 'heard' }).data?.items ?? NOTHING
}
