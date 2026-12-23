/** A measure that refills with time: `take` says whether there was enough left for `amount`. */
export class Bucket {
  private left: number
  private at: number

  constructor(
    private readonly perSecond: number,
    private readonly most: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.left = most
    this.at = this.now()
  }

  take(amount = 1): boolean {
    const now = this.now()
    this.left = Math.min(this.most, this.left + ((now - this.at) / 1000) * this.perSecond)
    this.at = now
    if (amount > this.left) return false
    this.left -= amount
    return true
  }
}
