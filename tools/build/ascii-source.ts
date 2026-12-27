// Writes the characters outside ASCII in the built scripts as escapes. V8 keeps a script's text with
// one byte for each character only when all of them fit Latin-1, so a few Chinese words make a file
// of 24 million characters take 48 MB, in every process that loads it.

import type { Plugin } from 'vite'

const OUTSIDE = /[\u0080-\uffff]/
const WIDE = /[\u0100-\uffff]/

/** `code` in ASCII, or as it is when it takes no two bytes or escapes would take more room. */
export function asciiSource(code: string): string {
  if (!WIDE.test(code)) return code
  const outside = code.match(/[\u0080-\uffff]/g)!.length
  if (outside * 5 >= code.length) return code
  // A backslash before such a character stands for nothing, and would take the escape's own.
  return code.replace(/(\\*)([\u0080-\uffff])/g, (_, slashes: string, char: string) => {
    const kept = slashes.length % 2 === 1 ? slashes.slice(1) : slashes
    return `${kept}\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  })
}

/**
 * The text of a tagged template that holds such a character. Its tag gets the text as written, so
 * an escape there would change what the tag reads; everywhere else it means the same.
 */
export function taggedOutsideAscii(node: unknown): string | null {
  if (typeof node !== 'object' || node === null) return null
  if ('type' in node && node.type === 'TaggedTemplateExpression') {
    const { quasis } = (node as unknown as { quasi: { quasis: { value: { raw: string } }[] } })
      .quasi
    const found = quasis.find(({ value }) => OUTSIDE.test(value.raw))
    if (found) return found.value.raw
  }
  for (const part of Object.values(node)) {
    const found = taggedOutsideAscii(part)
    if (found !== null) return found
  }
  return null
}

export function asciiSources(): Plugin {
  return {
    name: 'kettu:ascii-sources',
    apply: 'build',
    enforce: 'post',
    transform: {
      filter: { code: { include: OUTSIDE } },
      handler(code, id) {
        if (!/[\w$)\]]\s*`/.test(code)) return null
        const text = taggedOutsideAscii(this.parse(code))
        if (text === null) return null
        this.error(
          `${id} has a tagged template with a character outside ASCII, which the build escapes. ` +
            `Write it as an escape or take it out of the template: ${text.trim().slice(0, 80)}`,
        )
      },
    },
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type === 'chunk') file.code = asciiSource(file.code)
        }
      },
    },
  }
}
