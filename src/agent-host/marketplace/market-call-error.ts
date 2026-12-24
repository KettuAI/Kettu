import type { MarketFailure } from '@shared/market-publish'

/** A call the main process or the daemon refused, with the service's reason. */
export class MarketCallError extends Error {
  constructor(readonly failure: MarketFailure) {
    super(failure.message)
    this.name = 'MarketCallError'
  }
}
