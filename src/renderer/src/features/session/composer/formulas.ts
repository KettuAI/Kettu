// Formulas in the composer's text, which stay as typed: its Markdown is parsed as if what they hold
// were plain letters, so a `_` or `*` in one pairs with nothing, and no chip is drawn in one.

import {
  Parser,
  TreeFragment,
  type ChangedRange,
  type Input,
  type PartialParse,
  type Tree,
} from '@lezer/common'
import { findFormulas, type Formula } from '@shared/markdown-formulas'

let last: { text: string; formulas: readonly Formula[] } = { text: '', formulas: [] }

/** The formulas in `text`; the parse and the chips ask for the same text one after the other. */
function formulasIn(text: string): readonly Formula[] {
  if (text !== last.text) last = { text, formulas: findFormulas(text) }
  return last.formulas
}

/** The chips that do not start in a formula of `text`. */
export function outsideFormulas<T extends { from: number }>(
  chips: readonly T[],
  text: string,
): readonly T[] {
  const formulas = formulasIn(text)
  if (formulas.length === 0) return chips
  let at = 0
  return chips.filter(({ from }) => {
    while (at < formulas.length && formulas[at]!.to <= from) at++
    return at === formulas.length || from < formulas[at]!.from
  })
}

/** The formula at `source` with letters for what it holds, its lines and quote markers kept. */
function masked(source: string, quotes: number): string {
  if (!source.includes('\n')) return `$${source.slice(1, -1).replace(/\S/g, 'x')}$`
  const markers = new RegExp(`^(?:[ \\t]*>){0,${quotes}}`)
  const lines = source.split('\n').map((line, index) => {
    const start = index === 0 ? 0 : markers.exec(line)![0].length
    return line.slice(0, start) + line.slice(start).replace(/\S/g, 'x')
  })
  return `$${lines.join('\n').slice(1, -1)}$`
}

function maskFormulas(text: string, formulas: readonly Formula[]): string {
  let out = ''
  let at = 0
  for (const { from, to, quotes } of formulas) {
    out += text.slice(at, from) + masked(text.slice(from, to), quotes)
    at = to
  }
  return out + text.slice(at)
}

/**
 * The parts of `fragments` whose text reads as it did: a `$` typed at one end of a paragraph makes
 * a formula of all that was typed before it, which no longer parses as it was.
 */
function stillRead(
  fragments: readonly TreeFragment[],
  formulas: readonly Formula[],
  readAs: WeakMap<Tree, readonly Formula[]>,
): readonly TreeFragment[] {
  const changed: ChangedRange[] = []
  for (const { from, to, offset, tree } of fragments) {
    const key = (formula: Formula) => `${formula.from}:${formula.to}:${formula.quotes}`
    const near = (formula: Formula) => formula.from < to && formula.to > from
    const now = formulas.filter(near)
    const before = (readAs.get(tree) ?? [])
      .map((formula) => ({ ...formula, from: formula.from - offset, to: formula.to - offset }))
      .filter(near)
    const nowKeys = new Set(now.map(key))
    const beforeKeys = new Set(before.map(key))
    const differ = [
      ...now.filter((formula) => !beforeKeys.has(key(formula))),
      ...before.filter((formula) => !nowKeys.has(key(formula))),
    ]
    for (const formula of differ) {
      const start = Math.max(from, formula.from)
      const end = Math.min(to, formula.to)
      changed.push({ fromA: start, toA: end, fromB: start, toB: end })
    }
  }
  if (changed.length === 0) return fragments
  changed.sort((a, b) => a.fromA - b.fromA)
  const merged: { fromA: number; toA: number; fromB: number; toB: number }[] = []
  for (const range of changed) {
    const previous = merged.at(-1)
    if (previous && range.fromA <= previous.toA)
      previous.toA = previous.toB = Math.max(previous.toA, range.toA)
    else merged.push({ ...range })
  }
  return TreeFragment.applyChanges(fragments, merged)
}

/** Reads Markdown with `parser`, but for the formulas, which it takes for plain words. */
export class FormulaParser extends Parser {
  /** The formulas each tree was parsed around. */
  private readonly readAs = new WeakMap<Tree, readonly Formula[]>()

  constructor(private readonly parser: Parser) {
    super()
  }

  override createParse(
    input: Input,
    fragments: readonly TreeFragment[],
    ranges: readonly { from: number; to: number }[],
  ): PartialParse {
    const text = input.read(0, input.length)
    const formulas = formulasIn(text).filter((formula) => !formula.code)
    const parse = this.parser.startParse(
      formulas.length > 0 ? maskFormulas(text, formulas) : input,
      stillRead(fragments, formulas, this.readAs),
      ranges,
    )
    const { readAs } = this
    return {
      advance() {
        const tree = parse.advance()
        if (tree && formulas.length > 0) readAs.set(tree, formulas)
        return tree
      },
      get parsedPos() {
        return parse.parsedPos
      },
      stopAt: (pos) => parse.stopAt(pos),
      get stoppedAt() {
        return parse.stoppedAt
      },
    }
  }
}
