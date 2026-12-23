// Whether a shell command, as written so far, goes on with the next line. It reads what decides
// that (quotes, brackets, operators, compound commands and here-documents) and runs nothing. What
// it cannot follow is 'unsure', never a guess.

/** `line`: only a backslash at its end carries it on. `open`: something else does as well. */
export type ShellEnd = 'complete' | 'line' | 'open' | 'unsure'

const OPENS: Record<string, string> = {
  if: 'fi',
  for: 'done',
  while: 'done',
  until: 'done',
  select: 'done',
  case: 'esac',
  '{': '}',
}
const CLOSES = new Set(Object.values(OPENS))
/** Words a command follows, as one follows a `;`. */
const LEADS = new Set(['then', 'do', 'else', 'elif', '!', 'time'])
const WORD_END = /[\s;&|()<>'"`\\]/

/** Where the quote that opens before `from` ends, or -1. */
function quoteEnd(text: string, from: number, quote: string, escapes: boolean): number {
  for (let i = from; i < text.length; i++) {
    if (escapes && text[i] === '\\') i++
    else if (text[i] === quote) return i
  }
  return -1
}

/** A double-quoted text whose own commands hold quotes ends elsewhere than at the next quote. */
function nestsQuotes(inside: string): boolean {
  const opened = inside.split('$(').length - 1
  const closed = inside.split(')').length - 1
  return (opened > 0 && closed < opened) || (inside.split('`').length - 1) % 2 === 1
}

export function shellEnd(text: string): ShellEnd {
  const closers: string[] = []
  const heredocs: { word: string; tabs: boolean }[] = []
  /** A command may start here, so a word such as `if` or `done` is one of the shell's. */
  let leads = true
  let wordStart = true
  /** The last thing was a pipe, `&&` or `||`. */
  let joins = false
  let i = 0
  while (i < text.length) {
    const char = text[i]!
    if (char === '\n') {
      i++
      for (const { word, tabs } of heredocs.splice(0)) {
        let found = false
        while (!found && i <= text.length) {
          const end = text.indexOf('\n', i)
          const line = text.slice(i, end < 0 ? text.length : end)
          found = (tabs ? line.replace(/^\t+/, '') : line) === word
          i = end < 0 ? text.length + 1 : end + 1
        }
        if (!found) return 'open'
      }
      leads = wordStart = true
      continue
    }
    if (/\s/.test(char)) {
      wordStart = true
      i++
      continue
    }
    if (char === '#' && wordStart) {
      // After a `$( )` it is part of the word, after a `( )` a comment.
      if (text[i - 1] === ')') return 'unsure'
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end
      continue
    }
    if (char === '\\') {
      if (i === text.length - 1) return closers.length > 0 || heredocs.length > 0 ? 'open' : 'line'
      // One before a line's end joins the lines; any other is part of a word.
      if (text[i + 1] !== '\n') leads = wordStart = joins = false
      i += 2
      continue
    }
    if (char === ';' || char === '&' || char === '|') {
      const double = text[i + 1] === char
      joins = char === '|' || (char === '&' && (double || text[i - 1] === '|'))
      i += double ? 2 : 1
      leads = wordStart = true
      continue
    }
    if (char === '(') {
      closers.push(')')
      joins = false
      leads = wordStart = true
      i++
      continue
    }
    if (char === ')') {
      const top = closers.at(-1)
      if (top === ')') closers.pop()
      // A pattern of `case` ends in one that nothing opened.
      else if (top !== 'esac') return 'unsure'
      // A function's body follows its `()`.
      joins = text[i - 1] === '('
      leads = top === 'esac' || joins
      wordStart = true
      i++
      continue
    }
    if (char === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const word = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/.exec(text.slice(i))
      if (!word) return 'unsure'
      heredocs.push({ word: (word[2] ?? word[3] ?? word[4])!, tabs: word[1] === '-' })
      i += word[0].length
      leads = wordStart = joins = false
      continue
    }
    if (char === '<' || char === '>') {
      i += text.startsWith('<<<', i) ? 3 : 1
      leads = joins = false
      wordStart = true
      continue
    }
    joins = false
    if (char === "'" || char === '"' || char === '`') {
      const escapes = char !== "'" || text[i - 1] === '$'
      const end = quoteEnd(text, i + 1, char, escapes)
      if (end < 0) return 'open'
      if (char === '"' && nestsQuotes(text.slice(i + 1, end))) return 'unsure'
      leads = wordStart = false
      i = end + 1
      continue
    }
    if (text.startsWith('${', i)) {
      const end = text.indexOf('}', i)
      if (end < 0 || /['"`\n]|\$[({]/.test(text.slice(i + 2, end))) return 'unsure'
      leads = wordStart = false
      i = end + 1
      continue
    }
    let end = i + 1
    while (end < text.length && !WORD_END.test(text[end]!) && !text.startsWith('${', end)) end++
    // A word with a quote or a `$( )` in it is no keyword.
    const whole = wordStart && (end === text.length || /[\s;&|()<>]/.test(text[end]!))
    const word = text.slice(i, end)
    if (leads && wordStart && text.startsWith('\\\n', end)) return 'unsure'
    if (whole && leads && Object.hasOwn(OPENS, word)) {
      closers.push(OPENS[word]!)
      leads = word !== 'for' && word !== 'select' && word !== 'case'
    } else if (whole && leads && CLOSES.has(word)) {
      if (closers.pop() !== word) return 'unsure'
      leads = false
    } else {
      leads = whole && leads && LEADS.has(word)
    }
    wordStart = false
    i = end
  }
  return joins || closers.length > 0 || heredocs.length > 0 ? 'open' : 'complete'
}
