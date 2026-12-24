// The part of a file an HTTP `Range` header asks for, as a video that seeks or resumes sends it.

/** The first and the last byte of a part, both counted. */
export interface ByteRange {
  start: number
  end: number
}

/** What to answer a request for a file with. */
export interface FileAnswer {
  status: 200 | 206 | 416
  headers: Record<string, string>
  /** The bytes to send: null for every one, and none at all with a 416. */
  range: ByteRange | null
}

/**
 * The part `header` names of a file of `size` bytes, 'outside' when the file has none of it. Null
 * asks for the whole file: no header, more than one part, or one that is not written right, which
 * a server may leave aside.
 */
export function parseByteRange(header: string | null, size: number): ByteRange | 'outside' | null {
  const [, from, to] = /^\s*bytes=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header ?? '') ?? []
  if (from === undefined || to === undefined || (from === '' && to === '')) return null
  if (from === '') {
    const last = Number(to)
    return last === 0 || size === 0 ? 'outside' : { start: Math.max(0, size - last), end: size - 1 }
  }
  const start = Number(from)
  if (to !== '' && Number(to) < start) return null
  if (start >= size) return 'outside'
  return { start, end: to === '' ? size - 1 : Math.min(Number(to), size - 1) }
}

/**
 * The answer to a GET of a file of `size` bytes. `ifRange` is the request's `If-Range`: the files
 * carry no validator it could match, so a request with one gets the whole file.
 */
export function fileAnswer(
  header: string | null,
  ifRange: string | null,
  size: number,
): FileAnswer {
  const range = ifRange === null ? parseByteRange(header, size) : null
  const accept = { 'Accept-Ranges': 'bytes' }
  if (range === 'outside') {
    const headers = { ...accept, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' }
    return { status: 416, headers, range: null }
  }
  if (!range) return { status: 200, headers: { ...accept, 'Content-Length': `${size}` }, range }
  const { start, end } = range
  return {
    status: 206,
    headers: {
      ...accept,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': `${end - start + 1}`,
    },
    range,
  }
}
