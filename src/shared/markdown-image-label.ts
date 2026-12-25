/**
 * The text of the link a remote image is drawn as, since the page loads nothing remote: its alt
 * text, or its host where it has none. Null for any other image. The reply draws this text and the
 * table layout measures it, so the two agree.
 */
export function remoteImageLabel(src: unknown, alt: unknown): string | null {
  if (typeof src !== 'string' || !/^https?:/i.test(src)) return null
  const url = URL.parse(src)
  if (!url) return null
  return (typeof alt === 'string' ? alt.trim() : '') || url.host
}
