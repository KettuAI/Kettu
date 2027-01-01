import { open } from 'node:fs/promises'

const MAX_LOG_TAIL_BYTES = 4_096

/** Read the last few install messages without loading the entire update log. */
export async function readLogTail(logFile: string | undefined): Promise<string> {
  if (!logFile) return ''
  try {
    const handle = await open(logFile, 'r')
    try {
      const { size } = await handle.stat()
      const bytes = Buffer.allocUnsafe(Math.min(size, MAX_LOG_TAIL_BYTES))
      const start = size - bytes.length
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          length,
          bytes.length - length,
          start + length,
        )
        if (!bytesRead) break
        length += bytesRead
      }

      // The byte window may start in the middle of a UTF-8 character.
      let offset = 0
      while (offset < length && (bytes[offset]! & 0xc0) === 0x80) offset++
      return bytes
        .toString('utf8', offset, length)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(-8)
        .join('\n')
    } finally {
      await handle.close()
    }
  } catch {
    return ''
  }
}
