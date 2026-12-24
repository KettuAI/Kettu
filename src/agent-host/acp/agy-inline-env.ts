// `process.env` in an inline script is the environment, not a file named `.env`.

const ENV_OBJECT = /^(?:process|import\.meta|Bun)\.env(?![\w$])/
/** What follows when the script sets a variable instead of reading one. */
const SETS_IT =
  /^(?:(?:\?\.|\.)[\w$]+|(?:\?\.)?\[[^\]]*\])?\s*(?:(?:[-+*/%&|^?<>]{1,3})?=(?![=>])|\+\+|--)/

/**
 * The script with the environment it reads renamed, so that what is left of `.env` is a file.
 * Only code counts, never the text of a string; a script this cannot follow is returned as it is.
 */
export function withoutEnvironmentReads(code: string): string {
  if (!/\.env/.test(code)) return code
  let out = ''
  // The open template literals, each with the braces open in its current `${...}`.
  const templates: number[] = []
  let inTemplate = false
  let i = 0
  while (i < code.length) {
    const c = code[i]!
    if (inTemplate) {
      if (c === '\\') {
        out += code.slice(i, i + 2)
        i += 2
        continue
      }
      if (c === '`') {
        templates.pop()
        inTemplate = false
      } else if (c === '$' && code[i + 1] === '{') {
        inTemplate = false
        out += c
        i++
      }
      out += code[i]!
      i++
      continue
    }
    if (c === "'" || c === '"') {
      let end = i + 1
      while (end < code.length && code[end] !== c && code[end] !== '\n') {
        end += code[end] === '\\' ? 2 : 1
      }
      if (code[end] !== c) return code
      out += code.slice(i, end + 1)
      i = end + 1
      continue
    }
    // A regular expression or a comment may hold quotes that are none.
    if (c === '/') return code
    if (c === '`') {
      templates.push(0)
      inTemplate = true
    } else if (templates.length > 0 && c === '{') {
      templates[templates.length - 1]!++
    } else if (templates.length > 0 && c === '}') {
      if (templates[templates.length - 1] === 0) inTemplate = true
      else templates[templates.length - 1]!--
    } else if (/[A-Za-z]/.test(c) && !/[\w$.\\'"`#-]/.test(code[i - 1] ?? ' ')) {
      const match = ENV_OBJECT.exec(code.slice(i))
      const after = match ? code.slice(i + match[0].length) : ''
      if (match && !SETS_IT.test(after) && !/(?:\bdelete|\+\+|--)\s*$/.test(code.slice(0, i))) {
        out += match[0].replace('.env', '.environment')
        i += match[0].length
        continue
      }
    }
    out += c
    i++
  }
  return inTemplate || templates.length > 0 ? code : out
}
