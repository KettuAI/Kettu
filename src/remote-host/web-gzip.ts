// The web client's text files compressed for the direct port. Gzip alone: browsers offer Brotli
// only over HTTPS, and the port speaks plain HTTP.

import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

const compress = promisify(gzip)

/** The types worth compressing; images other than SVG and fonts are compressed already. */
const TEXT_TYPE = /^(?:text\/|application\/(?:json|manifest\+json)|image\/svg\+xml)/

export function isTextType(type: string): boolean {
  return TEXT_TYPE.test(type)
}

/** Whether an Accept-Encoding header takes gzip: named, or by `*`, and not at a weight of 0. */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  let any = false
  for (const part of String(header ?? '').split(',')) {
    const [name, ...params] = part.split(';').map((piece) => piece.trim().toLowerCase())
    const weight = params.find((param) => param.startsWith('q='))
    const taken = weight === undefined || Number(weight.slice(2)) > 0
    if (name === 'gzip') return taken
    if (name === '*') any = taken
  }
  return any
}

interface Kept {
  size: number
  mtimeMs: number
  body: Promise<Buffer | null>
}

/** Files compressed once each, and again only when one changed on disk. */
export class GzipCache {
  private readonly kept = new Map<string, Kept>()

  /** The file compressed; null when that makes it no smaller. */
  get(file: string, { size, mtimeMs }: { size: number; mtimeMs: number }): Promise<Buffer | null> {
    const known = this.kept.get(file)
    if (known && known.size === size && known.mtimeMs === mtimeMs) return known.body
    const body = readFile(file)
      .then((plain) => compress(plain))
      .then((small) => (small.length < size ? small : null))
    const entry: Kept = { size, mtimeMs, body }
    this.kept.set(file, entry)
    body.catch(() => {
      if (this.kept.get(file) === entry) this.kept.delete(file)
    })
    return body
  }
}
