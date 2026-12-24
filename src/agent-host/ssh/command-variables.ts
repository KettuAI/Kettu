// What the variables of a command stand for, when the command itself says so: `X=…` before they are
// used, or the list of a `for`. A variable that may have got its value otherwise stays as written.

import { ENV_ASSIGN } from '../acp/agy-shell-variables'
import type { ParsedClause } from '../acp/shell-command'

/** Commands that can set any variable, or change how a value is split into words. */
const SETS_ANY =
  /(?:^|[\s;&|(`{])(?:eval|source|read|declare|typeset|local|mapfile|readarray|getopts|let|set|setopt|shopt|trap|alias|function)(?=$|[\s;&|)])|(?:^|[\n;&|({]|\b(?:do|then|else)\s)\s*\.\s|\b(?:IFS|esac)\b|\(\s*\)|\(\(/
const REFERENCE = /\$(?:(\w+)|\{(\w+)\})/g
const LEADS = new Set(['do', 'then', 'else', '{'])
const OPENS = /^(?:for|while|until|select|if)$/
const CLOSES = /^(?:done|fi|\})$/
/** A clause past the words that only begin a block. */
const past = (words: readonly string[]): readonly string[] =>
  words.slice(words.findIndex((word) => !LEADS.has(word)))
/** The most words one word is filled in to. */
const MAX_FILLED = 32

/** The assignments of a clause that does nothing else. */
function assignments({ words, pipedFromPrev, quotedAssignment }: ParsedClause): string[] {
  const own = past(words)
  const set = own[0] === 'export' ? own.slice(1) : own
  if (pipedFromPrev || quotedAssignment || !set.every((word) => ENV_ASSIGN.test(word))) return []
  return [...set]
}

/** The variable and the list of a `for`. */
function loop({ words }: ParsedClause): { name: string; list: readonly string[] } | null {
  const own = past(words)
  return own[0] === 'for' && own[2] === 'in' && own.length > 3
    ? { name: own[1]!, list: own.slice(3) }
    : null
}

/** How often a text names a variable other than to use its value. */
function mentions(text: string, name: string): number {
  if (new RegExp(`\\$\\{[!#]?${name}[^\\w}]`).test(text)) return Infinity
  return text.match(new RegExp(`(?<![\\w/.$-]|\\$\\{)${name}(?![\\w/.-])`, 'g'))?.length ?? 0
}

/**
 * A value as it can stand in a word: what a substitution gives is a variable nobody set, and one
 * that is not a single word is empty.
 */
function shown(value: string): string {
  const plain = value.replace(/^(?:\$\([^()]*\)|`[^`]*`)(?=$|\/)/, '$_')
  return /[\s`{}\\<>()]/.test(plain) ? '' : plain
}

export class CommandVariables {
  /** Every value the command gives a variable, for those that get one in no other way. */
  private readonly values = new Map<string, string[]>()
  /** Those that have one of these values where the command is now, and in which block. */
  private readonly set = new Map<string, number>()
  /** Those that keep it only while each step before succeeded. */
  private readonly chained = new Set<string>()
  private depth = 0

  constructor(
    text: string,
    private readonly clauses: readonly ParsedClause[],
    inherited: ReadonlyMap<string, string[]> = new Map(),
  ) {
    if (SETS_ANY.test(text)) return
    for (const [name, values] of inherited) {
      if (mentions(text, name) > 0) continue
      this.values.set(name, values)
      this.set.set(name, 0)
    }
    const given = new Map<string, { values: string[]; times: number }>()
    const give = (name: string, values: readonly string[]): void => {
      const known = given.get(name) ?? { values: [], times: 0 }
      known.values.push(...values.map(shown))
      known.times++
      given.set(name, known)
    }
    for (const clause of clauses) {
      const each = loop(clause)
      if (each) give(each.name, each.list)
      for (const word of assignments(clause)) {
        const name = ENV_ASSIGN.exec(word)![1]!
        if (word[name.length] === '=') give(name, [word.slice(name.length + 1)])
      }
    }
    if (given.size > MAX_FILLED) return
    for (const [name, { values, times }] of given) {
      // Named in any other way, such as by `unset`, it may have another value.
      if (values.length <= MAX_FILLED && /^\w+$/.test(name) && mentions(text, name) === times) {
        this.values.set(name, values)
      }
    }
  }

  /** Moves on to a clause: what was set before it has its value there. */
  at(index: number): void {
    if (this.values.size === 0) return
    const clause = this.clauses[index]!
    if (clause.operator !== '&&' && clause.operator !== '|') {
      for (const name of this.chained) this.set.delete(name)
      this.chained.clear()
    }
    const before = this.clauses[index - 1]
    if (before) this.give(before, clause)
    const lead = clause.words[0] ?? ''
    if (CLOSES.test(lead)) this.leave(--this.depth)
    if (lead === 'else' || lead === 'elif') this.leave(this.depth - 1)
  }

  /** What is set where the command is now. */
  now(): ReadonlyMap<string, string[]> {
    return new Map([...this.values].filter(([name]) => this.set.has(name)))
  }

  private leave(depth: number): void {
    for (const [name, at] of this.set) if (at > depth) this.set.delete(name)
  }

  private give(clause: ParsedClause, next: ParsedClause): void {
    for (const word of clause.words) {
      if (!LEADS.has(word)) break
      if (word === '{') this.depth++
    }
    if (OPENS.test(past(clause.words)[0] ?? '')) this.depth++
    const each = loop(clause)
    if (each && this.values.has(each.name)) this.set.set(each.name, this.depth)
    // In the background, or in a pipe, it is set for that step alone.
    if (next.operator === '&' || next.operator === '|' || clause.operator === '||') return
    if (clause.operator === '&&' && next.operator !== '&&') return
    for (const word of assignments(clause)) {
      const name = ENV_ASSIGN.exec(word)![1]!
      if (!this.values.has(name) || this.set.has(name)) continue
      this.set.set(name, this.depth)
      if (clause.operator === '&&') this.chained.add(name)
    }
  }

  /** The words a word stands for, with the values the command gives; itself when there are none. */
  fill(word: string): string[] {
    if (this.set.size === 0 || !word.includes('$')) return [word]
    let filled = [word]
    for (const [reference, plain, braced] of word.matchAll(REFERENCE)) {
      const name = (plain ?? braced)!
      const values = this.set.has(name) ? this.values.get(name) : undefined
      if (!values) continue
      // Without a value, or with the root, what follows it is a folder of the root.
      if (values.some((value) => /^\/*$/.test(value))) return ['/']
      if (filled.length * values.length > MAX_FILLED) return ['/']
      filled = filled.flatMap((text) => values.map((value) => text.replace(reference, () => value)))
    }
    return filled
  }
}
