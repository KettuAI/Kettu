import type { Patch, ThreadEntry, ThreadState } from './thread'

// The rules of automatic thinking translation: which thoughts it takes, told apart locally so
// that no model is asked, and how one attempt serves every window that shows the thought.

export type ThoughtEntry = Extract<ThreadEntry, { kind: 'thought' }>

/** What a thought reads as. `latin` is any language in Latin letters, `other` any other script. */
export type ThoughtScript = 'latin' | 'zh' | 'ja' | 'ko' | 'other'

/** Fewer words, or characters of a script without spaces, are too little to tell or translate. */
const MIN_WORDS = 5
const MIN_CHARS = 8

const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm
const INLINE_CODE = /(`+)[^\n]*?\1/g
const URL = /\b[a-z][a-z\d+.-]*:\/\/\S+/gi
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu
const HANGUL = /\p{Script=Hangul}/gu
const OTHER_LETTER =
  /(?![\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])\p{L}/gu
/** Where one token ends: white space, a CJK character or CJK punctuation. */
const TOKEN_BREAK =
  /[\s\u3000-\u303f\uff01-\uff60\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u
const EDGE_MARKS = /^[\p{Ps}\p{Pi}"'*_~#>-]+|[\p{Pe}\p{Pf}"'*_~.,:;!?\u2026-]+$/gu
/** A plain word, unlike an identifier, a path or a call. */
const WORD = /^\p{Script=Latin}+(?:['\u2019-]\p{Script=Latin}+)*$/u
const CAMEL_CASE = /\p{Ll}\p{Lu}/u

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

/** The script a thought's prose is in, or null when it is code, too short or too mixed to tell. */
export function thoughtScript(markdown: string): ThoughtScript | null {
  const prose = markdown.replace(FENCED_CODE, '\n').replace(INLINE_CODE, ' ').replace(URL, ' ')
  const cjk = count(prose, CJK)
  const other = count(prose, OTHER_LETTER)
  let tokens = 0
  let words = 0
  for (const token of prose.split(TOKEN_BREAK)) {
    if (token === '') continue
    tokens += 1
    const bare = token.replace(EDGE_MARKS, '')
    if (WORD.test(bare) && !CAMEL_CASE.test(bare)) words += 1
  }
  if (cjk >= MIN_CHARS && cjk >= words && cjk >= other) {
    if (count(prose, HANGUL) * 2 >= cjk) return 'ko'
    return count(prose, KANA) * 10 >= cjk ? 'ja' : 'zh'
  }
  if (other >= MIN_CHARS * 2 && other >= words * 4 && other > cjk) return 'other'
  // Prose quoting a label in another script stays prose; tokens that are mostly symbols are code.
  if (words >= MIN_WORDS && words * 2 >= tokens && (cjk + other) * 4 <= words) return 'latin'
  return null
}

/**
 * Whether a thought is known to be in another language than the interface's. Languages that share
 * Latin letters are not told apart, so an English interface leaves French as it is.
 */
export function thoughtNeedsTranslation(markdown: string, language: string): boolean {
  const script = thoughtScript(markdown)
  if (script === null) return false
  const base = language.toLowerCase().split('-')[0]
  const own = base === 'zh' || base === 'ja' || base === 'ko' ? base : 'latin'
  return script !== own
}

function inTurn(state: ThreadState): boolean {
  return state.session.status === 'running' || state.session.status === 'awaiting_permission'
}

/**
 * The thought these live patches finished, or null. Only a running turn finishes one: a replayed
 * or loaded thread never does. Patches that waited while the window was hidden may finish many at
 * once, of which only the newest counts, so coming back does not translate them in bulk.
 */
export function finishedThought(
  before: ThreadState,
  after: ThreadState,
  patches: readonly Patch[],
): ThoughtEntry | null {
  if (!inTurn(before) && !inTurn(after)) return null
  if (patches.some((patch) => patch.op === 'thread.reset')) return null
  for (let i = patches.length - 1; i >= 0; i--) {
    const patch = patches[i]!
    const id =
      patch.op === 'entry.add' ? patch.entry.id : patch.op === 'entry.update' ? patch.id : null
    if (id === null || !Object.hasOwn(after.byId, id)) continue
    const entry = after.byId[id]
    if (entry?.kind !== 'thought' || entry.streaming) continue
    const earlier = Object.hasOwn(before.byId, id) ? before.byId[id] : undefined
    if (earlier?.kind === 'thought' && !earlier.streaming) continue
    return entry
  }
  return null
}

/** The most automatic attempts remembered; the oldest go first. */
const MAX_ATTEMPTS = 200

/**
 * Runs translations so that identical requests at once share one, and an automatic one runs once:
 * a later automatic request gets that attempt's outcome, a failure too. A manual request takes
 * its translation as well, but tries again after a failure.
 */
export class TranslationRuns<T> {
  private readonly running = new Map<string, Promise<T>>()
  private readonly attempts = new Map<string, { run: Promise<T>; failed: boolean }>()

  run(key: string, auto: boolean, translate: () => Promise<T>): Promise<T> {
    const running = this.running.get(key)
    if (running) {
      if (auto) this.remember(key, running)
      return running
    }
    const attempt = this.attempts.get(key)
    if (attempt && (auto || !attempt.failed)) return attempt.run

    const run = translate().finally(() => {
      if (this.running.get(key) === run) this.running.delete(key)
    })
    this.running.set(key, run)
    if (auto || attempt) this.remember(key, run)
    return run
  }

  private remember(key: string, run: Promise<T>): void {
    if (this.attempts.get(key)?.run === run) return
    const attempt = { run, failed: false }
    run.catch(() => {
      attempt.failed = true
    })
    this.attempts.delete(key)
    this.attempts.set(key, attempt)
    if (this.attempts.size > MAX_ATTEMPTS) {
      this.attempts.delete(this.attempts.keys().next().value!)
    }
  }
}
