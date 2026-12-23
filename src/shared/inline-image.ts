// Pictures a Markdown text carries in itself, as a base64 `data:` URL.

/** A larger one is named instead of drawn, since decoding it stalls the page. */
export const INLINE_IMAGE_MAX_BYTES = 5 * 1024 * 1024
const MAX_CHARS = Math.ceil(INLINE_IMAGE_MAX_BYTES / 3) * 4

// SVG is left out on purpose: it is a document, not only pixels.
const HEAD = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i
const BASE64 = /^[a-z\d+/]+={0,2}$/i

/**
 * The URL to draw for the `src` of an image that is an inline PNG, JPEG, GIF or WebP, `too-large`
 * for one past the limit, and null for anything else.
 */
export function inlineImage(src: string): { url: string } | 'too-large' | null {
  const trimmed = src.trim()
  const head = HEAD.exec(trimmed)?.[0]
  if (head === undefined) return null
  // An HTML attribute may wrap the data over lines.
  const data = trimmed.slice(head.length).replace(/[\t\r\n]+/g, '')
  if (data.length > MAX_CHARS) return 'too-large'
  return BASE64.test(data) ? { url: head.toLowerCase() + data } : null
}
