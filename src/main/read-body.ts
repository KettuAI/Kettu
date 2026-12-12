// Streams a Response body up to a strict byte limit so callers never buffer unbounded responses.

/** The body's bytes, or null once it holds more than `max`. */
export async function readBody(response: Response, max: number): Promise<Buffer | null> {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks, length)
    length += value.byteLength
    if (length > max) {
      void reader.cancel()
      return null
    }
    chunks.push(value)
  }
}
