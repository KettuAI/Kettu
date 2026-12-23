// Sets the nodes of a page without lanes across the way it reads. Nodes that should stand in one
// line are held together as a block, and blocks move as one: each goes to the middle of what it is
// joined to, as near as the order and the room of its rows let it.

/** Nodes nearer to one line than this are put on it. */
export const NEAR = 24

export interface Tie {
  from: string
  to: string
  /** How much it pulls the two together. */
  pull: number
}

/** The room between two neighbours of a row, middle to middle. */
interface Gap {
  before: number
  after: number
  room: number
}

export class Blocks {
  private readonly rows: number[][]
  private readonly sizes: number[]
  private readonly at: Map<string, number>
  /** The block of each node, by its number. */
  private block: number[]
  /** The middle of each block. */
  private middle: number[]
  private readonly gaps: Gap[] = []
  private order: number[]

  constructor(
    rows: readonly (readonly string[])[],
    size: (id: string) => number,
    private readonly gap: number,
    private readonly ties: readonly Tie[],
  ) {
    const ids = rows.flat()
    this.at = new Map(ids.map((id, i) => [id, i]))
    this.rows = rows.map((row) => row.map((id) => this.at.get(id)!))
    this.sizes = ids.map(size)
    this.block = ids.map((_, i) => i)
    this.middle = []
    for (const row of rows) {
      const total = row.reduce((sum, id) => sum + size(id) + gap, -gap)
      let start = -total / 2
      row.forEach((id, i) => {
        this.middle.push(start + size(id) / 2)
        start += size(id) + gap
        if (i === 0) return
        const before = row[i - 1]!
        this.gaps.push({
          before: this.at.get(before)!,
          after: this.at.get(id)!,
          room: (size(before) + size(id)) / 2 + gap,
        })
      })
    }
    this.order = ids.map((_, i) => i)
  }

  of(id: string): number {
    return this.middle[this.block[this.at.get(id)!]!]!
  }

  /** The blocks so that each comes after those it must stand behind; null when that has no end. */
  private sorted(block: readonly number[]): number[] | null {
    const waiting = new Map<number, number>()
    for (const own of block) waiting.set(own, 0)
    const after = new Map<number, number[]>()
    for (const gap of this.gaps) {
      const a = block[gap.before]!
      const b = block[gap.after]!
      waiting.set(b, waiting.get(b)! + 1)
      const list = after.get(a)
      if (list) list.push(b)
      else after.set(a, [b])
    }
    const out = [...waiting].flatMap(([own, count]) => (count === 0 ? [own] : []))
    for (let i = 0; i < out.length; i++) {
      for (const next of after.get(out[i]!) ?? []) {
        const left = waiting.get(next)! - 1
        waiting.set(next, left)
        if (left === 0) out.push(next)
      }
    }
    return out.length === waiting.size ? out : null
  }

  /** Puts nodes in one line; false when the rows they stand in do not let them. */
  join(ids: readonly string[]): boolean {
    const own = new Set(ids.map((id) => this.block[this.at.get(id)!]!))
    if (own.size < 2) return true
    const [first] = own
    const block = this.block.map((of) => (own.has(of) ? first! : of))
    const order = this.sorted(block)
    if (!order) return false
    // It stands where most of its nodes did.
    let sum = 0
    let count = 0
    for (const of of this.block) {
      if (!own.has(of)) continue
      sum += this.middle[of]!
      count += 1
    }
    this.middle[first!] = sum / count
    this.block = block
    this.order = order
    this.settle()
    return true
  }

  /**
   * Puts each run of a row whose nodes would overlap where they are off by the least, row after
   * row, the heavy ones hardly moved by the light. What one is moved another is moved back, so the
   * page as a whole stays where it is.
   */
  private spread(rounds: number): void {
    const mass = this.pulls().pull
    const rows = Array.from({ length: rounds }, () => [...this.rows, ...this.rows.toReversed()])
    for (const row of rows.flat()) {
      const runs: { sum: number; weight: number; count: number }[] = []
      const offsets: number[] = []
      let offset = 0
      row.forEach((node, i) => {
        if (i > 0) offset += (this.sizes[row[i - 1]!]! + this.sizes[node]!) / 2 + this.gap
        offsets.push(offset)
        const own = this.block[node]!
        let run = {
          sum: (this.middle[own]! - offset) * mass[own]!,
          weight: mass[own]!,
          count: 1,
        }
        for (let last = runs.at(-1); last; last = runs.at(-1)) {
          if (last.sum / last.weight <= run.sum / run.weight) break
          run = {
            sum: last.sum + run.sum,
            weight: last.weight + run.weight,
            count: last.count + run.count,
          }
          runs.pop()
        }
        runs.push(run)
      })
      let i = 0
      for (const run of runs) {
        for (let n = 0; n < run.count; n++, i++) {
          this.middle[this.block[row[i]!]!] = run.sum / run.weight + offsets[i]!
        }
      }
    }
  }

  /** Moves the blocks to places near by that keep every gap, whatever `spread` left. */
  private settle(): void {
    this.spread(6)
    const up = [...this.middle]
    const down = [...this.middle]
    const before = new Map<number, Gap[]>()
    const after = new Map<number, Gap[]>()
    for (const gap of this.gaps) {
      const a = this.block[gap.before]!
      const b = this.block[gap.after]!
      const ins = before.get(b)
      if (ins) ins.push(gap)
      else before.set(b, [gap])
      const outs = after.get(a)
      if (outs) outs.push(gap)
      else after.set(a, [gap])
    }
    for (const own of this.order) {
      for (const gap of before.get(own) ?? []) {
        up[own] = Math.max(up[own]!, up[this.block[gap.before]!]! + gap.room)
      }
    }
    for (const own of this.order.toReversed()) {
      for (const gap of after.get(own) ?? []) {
        down[own] = Math.min(down[own]!, down[this.block[gap.after]!]! - gap.room)
      }
    }
    for (const own of this.order) this.middle[own] = (up[own]! + down[own]!) / 2
  }

  /**
   * How much each block is pulled in all, and by the places it is pulled to. The first is also how
   * hard it is to push aside, so that what pulls and what is pushed come to rest.
   */
  private pulls(): { sum: number[]; pull: number[] } {
    const pull = this.middle.map(() => 0.001)
    const sum = this.middle.map((own) => own * 0.001)
    for (const tie of this.ties) {
      const a = this.block[this.at.get(tie.from)!]!
      const b = this.block[this.at.get(tie.to)!]!
      if (a === b) continue
      sum[a]! += this.middle[b]! * tie.pull
      sum[b]! += this.middle[a]! * tie.pull
      pull[a]! += tie.pull
      pull[b]! += tie.pull
    }
    return { sum, pull }
  }

  /** Moves every block towards the middle of what it is tied to, again and again. */
  relax(passes: number): void {
    for (let pass = 0; pass < passes; pass++) {
      const { sum, pull } = this.pulls()
      this.middle = this.middle.map((own, i) => (own + sum[i]! / pull[i]!) / 2)
      this.spread(1)
    }
    this.settle()
  }

  /** Joins what is a little off line, the nearest first, until nothing is that can be joined. */
  straighten(chains: readonly (readonly string[])[]): void {
    const refused = new Set<readonly string[]>()
    for (;;) {
      let best: readonly string[] | null = null
      let least = NEAR
      for (const chain of chains) {
        if (refused.has(chain)) continue
        const off = Math.abs(this.of(chain[0]!) - this.of(chain.at(-1)!))
        if (off < least && off > 0.001) {
          least = off
          best = chain
        }
      }
      if (!best) break
      // The line itself may be held up on its way where its two ends are not.
      if (!this.join(best) && !this.join([best[0]!, best.at(-1)!])) refused.add(best)
    }
    for (const own of this.order) this.middle[own] = Math.round(this.middle[own]!)
  }
}
