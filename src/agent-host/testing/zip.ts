// Zip files as macOS and Linux make them, built in memory for tests, and ones that lie.

import { crc32, deflateRawSync } from 'node:zlib'

export interface ZipItem {
  name: string
  data?: string | Buffer
  /** Its permissions; 0644 when left out. */
  mode?: number
  /** A link to this, in place of a file. */
  link?: string
  /** What the entry says of its content, in place of what is true. */
  says?: { size?: number; crc?: number; type?: number }
}

export function zipFile(items: readonly ZipItem[]): Buffer {
  const parts: Buffer[] = []
  const directory: Buffer[] = []
  let at = 0
  for (const { name, data = '', mode = 0o644, link, says = {} } of items) {
    const content = Buffer.from(link ?? data)
    const packed = deflateRawSync(content)
    const title = Buffer.from(name)
    const type = says.type ?? (link !== undefined ? 0o120000 : 0o100000)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(title.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(3 << 8, 4)
    entry.writeUInt16LE(8, 10)
    entry.writeUInt32LE(says.crc ?? crc32(content), 16)
    entry.writeUInt32LE(packed.length, 20)
    entry.writeUInt32LE(says.size ?? content.length, 24)
    entry.writeUInt16LE(title.length, 28)
    entry.writeUInt32LE(((type | mode) << 16) >>> 0, 38)
    entry.writeUInt32LE(at, 42)
    parts.push(local, title, packed)
    directory.push(entry, title)
    at += local.length + title.length + packed.length
  }
  const list = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(items.length, 8)
  end.writeUInt16LE(items.length, 10)
  end.writeUInt32LE(list.length, 12)
  end.writeUInt32LE(at, 16)
  return Buffer.concat([...parts, list, end])
}
