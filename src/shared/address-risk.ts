// Whether the address of a picture or a link in a reply seems to carry something out of the
// conversation. An agent that was tricked can write a key or a file into an address, and asking
// for it hands that to the site. This only reads the address, so what is short, oddly encoded or
// spread over several pieces passes.

import { secretKind } from './secret-shapes'

/** The longest text one piece of an address may hold: a name, an id or a size is shorter. */
export const MAX_ADDRESS_PIECE = 64

/** Longer addresses are not looked into. */
const MAX_ADDRESS = 8192
const MAX_NESTED = 2

export interface AddressRisk {
  /** `secret`: it reads as a key or a token. `long`: it is a long piece of text. */
  kind: 'secret' | 'long'
  /** Where it is in the address as `URL.href` writes it. */
  start: number
  end: number
  /** The characters it says once decoded. */
  length: number
}

/** A file named by its checksum or an id of its own says nothing, however long that is. */
const FILE_ID =
  /(?<![0-9a-f])(?:[0-9a-f]{32,64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-f])/i
const ENCODED = /[A-Za-z0-9+/_-]{20,}/g
const HEX = /^(?:[0-9a-f]{2})+$/i

function decoded(text: string): string {
  let value = text
  for (let round = 0; round < 3; round++) {
    try {
      const next = decodeURIComponent(value)
      if (next === value) break
      value = next
    } catch {
      break
    }
  }
  return value
}

/** What the runs of a text that may be Base64 or hex stand for. */
function plain(text: string): string[] {
  const found: string[] = []
  for (const [run] of text.matchAll(ENCODED)) {
    if (HEX.test(run)) {
      found.push(run.replace(/../g, (pair) => String.fromCharCode(Number.parseInt(pair, 16))))
    }
    try {
      const base64 = run.replaceAll('-', '+').replaceAll('_', '/')
      found.push(atob(base64.slice(0, base64.length - (base64.length % 4 === 1 ? 1 : 0))))
    } catch {
      // Not Base64.
    }
  }
  return found
}

const holdsSecret = (text: string): boolean =>
  secretKind(text) !== null || plain(text).some((found) => secretKind(found) !== null)

interface Piece {
  start: number
  end: number
  /** What is looked at with it: a parameter's name says what its value is. */
  named?: string
}

/** The user, the names before the site's own, the path's folders and file, and the parameters. */
function piecesOf(href: string): Piece[] {
  const pieces: Piece[] = []
  const add = (start: number, end: number, named?: string) => {
    if (end > start) pieces.push({ start, end, ...(named === undefined ? {} : { named }) })
  }
  const authority = href.indexOf('//') + 2
  const path = href.indexOf('/', authority)
  if (path < 0) return pieces
  const host = Math.max(authority, href.lastIndexOf('@', path) + 1)
  add(authority, host - 1)
  const site = href.slice(host, path).split('.').slice(-2).join('.')
  add(host, path - site.length)

  // The fragment stays with whoever opens the address.
  const hash = href.indexOf('#', path)
  const end = hash < 0 ? href.length : hash
  const mark = href.indexOf('?', path)
  const query = mark < 0 || mark > end ? end : mark
  for (let at = path; at < query;) {
    const next = href.indexOf('/', at + 1)
    const stop = next < 0 || next > query ? query : next
    add(at + 1, stop)
    at = stop
  }
  for (let at = query; at < end;) {
    const next = href.indexOf('&', at + 1)
    const stop = next < 0 || next > end ? end : next
    const equals = href.indexOf('=', at + 1)
    if (equals < 0 || equals >= stop) {
      add(at + 1, stop)
    } else {
      add(at + 1, equals)
      add(equals + 1, stop, href.slice(at + 1, stop))
    }
    at = stop
  }
  return pieces
}

function riskIn(href: string, depth: number): AddressRisk | null {
  let long: AddressRisk | null = null
  for (const { start, end, named } of piecesOf(href)) {
    const text = decoded(href.slice(start, end))
    // An address in an address, as an image proxy takes it, is judged by its own pieces.
    const inner = depth < MAX_NESTED && /^https?:\/\//i.test(text) ? URL.parse(text) : null
    if (inner) {
      const risk = riskIn(inner.href, depth + 1)
      if (risk?.kind === 'secret') return { ...risk, start, end }
      if (risk && (long === null || risk.length > long.length)) long = { ...risk, start, end }
      continue
    }
    const { length } = text
    if (holdsSecret(text) || (named !== undefined && holdsSecret(decoded(named)))) {
      return { kind: 'secret', start, end, length }
    }
    if (length <= MAX_ADDRESS_PIECE || text.replace(FILE_ID, '').length <= MAX_ADDRESS_PIECE) {
      continue
    }
    if (long === null || length > long.length) long = { kind: 'long', start, end, length }
  }
  return long
}

/** What an address seems to carry; null for one that reads as an ordinary address. */
export function addressRisk(address: string): AddressRisk | null {
  const url = URL.parse(address)
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null
  const { href } = url
  if (href.length > MAX_ADDRESS) {
    return { kind: 'long', start: 0, end: href.length, length: href.length }
  }
  return riskIn(href, 0)
}

/** An address as it is shown to the user, with the part that is a risk written out. */
export function addressParts(
  address: string,
  risk: AddressRisk,
): { before: string; part: string; after: string } {
  const href = URL.parse(address)?.href ?? address
  return {
    before: href.slice(0, risk.start),
    part: decoded(href.slice(risk.start, risk.end)),
    after: href.slice(risk.end),
  }
}
