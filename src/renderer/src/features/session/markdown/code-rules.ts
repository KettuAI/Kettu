// A browser compiles a grammar's rule when it is first tried. For the first block of a language that
// adds up to 50 to 200 ms, several times that on a slow computer, while a later one takes less than
// one. So the worker highlights a language until this thread has compiled the rules the worker
// needed for it, a few at a time while nothing else wants the thread.

import {
  createJavaScriptRegexEngine,
  defaultJavaScriptRegexConstructor,
} from 'shiki/engine/javascript'
import type { RegexEngine } from 'shiki/core'
import { whenIdle } from '@renderer/lib/when-idle'

/** How long compiling holds the thread at a time, apart from the rule it is at. */
const SLICE_MS = 8

/**
 * The text a rule is compiled for. A browser stores a text in one byte a character or in two, and
 * compiles each rule for both apart; the long ones take ten times as long for two.
 */
export const ASCII = 1
export const ANY = 2
export type TextKind = typeof ASCII | typeof ANY

interface Language {
  rules: Set<string>
  /** The text its rules are compiled for, or are to be. */
  wanted: TextKind | 0
  /** The text it can be highlighted for on this thread. */
  ready: TextKind | 0
}

/** Thrown in place of compiling a rule while the user waits. */
export class RulesNotCompiled extends Error {}

const rules = new Map<string, RegExp | Error>()
const compiledFor = new Map<string, TextKind>()
const languages = new Map<string, Language>()
const queue: { steps: Iterator<undefined>; done: () => void }[] = []
/** What the rules in use must be compiled for; null when they may be compiled on the spot. */
let required: TextKind | null = null

const javascript = createJavaScriptRegexEngine({ forgiving: true, cache: rules })

export const engine: RegexEngine = {
  ...javascript,
  createScanner(patterns) {
    const kind = required
    const missing = (rule: string | RegExp): boolean =>
      kind !== null && typeof rule === 'string' && (compiledFor.get(rule) ?? 0) < kind
    if (patterns.some(missing)) throw new RulesNotCompiled()
    return javascript.createScanner(patterns)
  },
}

export function kindOf(code: string): TextKind {
  return /[\u0080-\uffff]/.test(code) ? ANY : ASCII
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** The same ASCII text stored in one byte a character, which a piece of a wider text is not. */
export function narrow(code: string): string {
  return decoder.decode(encoder.encode(code))
}

/** Whether a language's rules are compiled for such text, as far as they were needed yet. */
export function isReady(lang: string, kind: TextKind): boolean {
  return (languages.get(lang)?.ready ?? 0) >= kind
}

/** Runs `highlight`, which throws `RulesNotCompiled` rather than compile a rule for `kind`. */
export function withRules<T>(kind: TextKind | null, highlight: () => T): T {
  required = kind
  try {
    return highlight()
  } finally {
    required = null
  }
}

/**
 * Compiles the rules the worker took for a block with such text. `prepare` then does what else
 * highlighting the language on this thread takes, and after that it is ready.
 */
export function learnRules(
  lang: string,
  needed: readonly string[],
  kind: TextKind,
  prepare: () => Promise<void>,
): void {
  const known = languages.get(lang)
  const language: Language = known ?? { rules: new Set(), wanted: 0, ready: 0 }
  if (!known) languages.set(lang, language)
  const before = language.rules.size
  for (const rule of needed) language.rules.add(rule)
  const wanted = language.wanted === ANY ? ANY : kind
  if (language.rules.size === before && wanted === language.wanted) return
  language.wanted = wanted
  const done = (): void => {
    prepare().then(
      () => {
        if (wanted > language.ready) language.ready = wanted
      },
      (error: unknown) => console.warn(`[CodePlugin] ${lang} stays in the worker:`, error),
    )
  }
  queue.push({ steps: compile(language.rules, wanted), done })
  if (queue.length === 1) whenIdle(work)
}

function work(): void {
  const until = performance.now() + SLICE_MS
  while (queue.length > 0 && performance.now() < until) {
    const { steps, done } = queue[0]!
    if (!steps.next().done) continue
    queue.shift()
    done()
  }
  if (queue.length > 0) whenIdle(work)
}

function* compile(sources: ReadonlySet<string>, kind: TextKind): Generator<undefined> {
  for (const source of sources) {
    if ((compiledFor.get(source) ?? 0) >= kind) continue
    let rule = rules.get(source)
    if (!rule) {
      try {
        // Long rules are wrapped by default, and the engine then compiles another one in place of
        // the wrapped one.
        const options = { target: 'auto', lazyCompileLength: Infinity } as const
        rule = defaultJavaScriptRegexConstructor(source, options)
      } catch (error) {
        rule = error as Error
      }
      rules.set(source, rule)
      yield
    }
    if (rule instanceof RegExp) {
      for (const text of kind === ANY ? ['', '\u4e00'] : ['']) {
        rule.lastIndex = 0
        rule.exec(text)
        yield
      }
    }
    compiledFor.set(source, kind)
  }
}
