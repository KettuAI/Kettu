// Pure helpers for comparing an HTML element's static source text against its live DOM text
// so direct text editing can detect elements whose text is overwritten by page scripts.

import { SNIPPET_CHARS, type DomTextSummary } from '@shared/artifact-runtime/page-messages'
import { decodeText } from '@shared/artifact-source'

/** Normalizes HTML line endings (`\r\n` and `\r`) to `\n`, matching the HTML5 input preprocessor. */
export function normalizeHtmlNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * Decodes HTML character references using the browser's own RCDATA parser so named entities
 * (e.g. `&mdash;`, `&copy;`) match `element.textContent` without creating elements or running scripts.
 */
export function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  if (typeof document === 'undefined') return decodeText(raw)
  const decoder = document.createElement('textarea')
  // Prefix a non-newline character so `<textarea>` parsing never strips a real leading `\n`,
  // and escape `<` so literal `<` cannot break out of RCDATA context.
  decoder.innerHTML = `x${raw.replace(/</g, '&lt;')}`
  return decoder.value.slice(1)
}

/**
 * The text content the browser parses from a static text-only HTML element's raw inner slice,
 * matching `element.textContent` for unmodified elements.
 */
export function expectedDomText(rawInnerHtml: string, tag: string): string {
  const normalized = normalizeHtmlNewlines(rawInnerHtml)
  let decoded = decodeHtmlEntities(normalized)
  if ((tag === 'pre' || tag === 'listing') && decoded.startsWith('\n')) {
    decoded = decoded.slice(1)
  }
  return decoded
}

/**
 * Whether a text-only element's live DOM text differs from the static HTML source of the same
 * version, indicating that a page script populated or replaced its text.
 */
export function isDomTextMismatch(input: {
  domText: DomTextSummary | undefined
  rawInnerHtml: string
  tag: string
  loadedVersion: number
  sourceVersion: number
  frameVersion: number
  selectionVersion: number | undefined
}): boolean {
  const {
    domText,
    rawInnerHtml,
    tag,
    loadedVersion,
    sourceVersion,
    frameVersion,
    selectionVersion,
  } = input
  if (!domText) return false
  // Wait until the loaded HTML source and the frame's selection belong to the same version.
  if (loadedVersion !== sourceVersion) return false
  if (
    selectionVersion !== undefined &&
    selectionVersion !== frameVersion &&
    selectionVersion !== sourceVersion
  ) {
    return false
  }
  const expected = expectedDomText(rawInnerHtml, tag)
  if (domText.length !== expected.length) return true
  return domText.head !== expected.slice(0, SNIPPET_CHARS)
}
