import { afterEach, describe, expect, it } from 'vitest'
import { browserPairingLink, parseBrowserPairingLink, type PairingPayload } from './remote/pairing'
import { installUrlParsePolyfill, type UrlConstructorLike } from './url-parse-polyfill'

const originalParseDescriptor = Object.getOwnPropertyDescriptor(URL, 'parse')

afterEach(() => {
  if (originalParseDescriptor) {
    Object.defineProperty(URL, 'parse', originalParseDescriptor)
  } else {
    delete (URL as unknown as { parse?: unknown }).parse
  }
})

describe('installUrlParsePolyfill', () => {
  it('installs a spec-compliant URL.parse when missing without altering existing implementations', () => {
    const NativeURL = URL
    // Simulate older WebKit builds where URL.parse is absent and passing explicit `undefined` as
    // the second constructor argument throws instead of being treated as omitted.
    const LegacyWebKitURL = function LegacyWebKitURL(
      ...args: [url: string | URL, base?: string | URL]
    ) {
      if (args.length >= 2 && args[1] === undefined) {
        throw new TypeError('Invalid base URL')
      }
      return args.length >= 2 ? new NativeURL(args[0], args[1]) : new NativeURL(args[0])
    } as unknown as UrlConstructorLike

    expect(LegacyWebKitURL.parse).toBeUndefined()
    expect(installUrlParsePolyfill(LegacyWebKitURL)).toBe(true)
    expect(typeof LegacyWebKitURL.parse).toBe('function')

    const descriptor = Object.getOwnPropertyDescriptor(LegacyWebKitURL, 'parse')
    expect(descriptor).toMatchObject({
      writable: true,
      enumerable: true,
      configurable: true,
    })

    expect(LegacyWebKitURL.parse!('https://example.com/path?a=1#frag')?.href).toBe(
      'https://example.com/path?a=1#frag',
    )
    expect(LegacyWebKitURL.parse!('/pair#abc', 'https://app.kettu.sh/foo')?.href).toBe(
      'https://app.kettu.sh/pair#abc',
    )
    expect(
      LegacyWebKitURL.parse!('/pair#abc', new NativeURL('https://app.kettu.sh/foo'))?.href,
    ).toBe('https://app.kettu.sh/pair#abc')
    expect(LegacyWebKitURL.parse!('https://example.com/a', undefined)?.href).toBe(
      'https://example.com/a',
    )
    expect(LegacyWebKitURL.parse!(new NativeURL('https://example.com/obj'))?.href).toBe(
      'https://example.com/obj',
    )

    // Unbound invocation works identically to native URL.parse.
    const { parse } = LegacyWebKitURL
    expect(parse!('https://example.com/unbound')?.href).toBe('https://example.com/unbound')

    // Invalid inputs return null rather than throwing.
    expect(LegacyWebKitURL.parse!('not a url')).toBeNull()
    expect(LegacyWebKitURL.parse!('/relative-without-base')).toBeNull()
    expect(LegacyWebKitURL.parse!('/path', 'not-a-base')).toBeNull()
    expect(LegacyWebKitURL.parse!('https://example.com', null as unknown as string)).toBeNull()

    // Calling with zero arguments throws TypeError per WebIDL.
    expect(() => (LegacyWebKitURL.parse as unknown as () => URL | null)()).toThrow(TypeError)

    // Calling install again does not replace an existing implementation.
    const installed = LegacyWebKitURL.parse
    expect(installUrlParsePolyfill(LegacyWebKitURL)).toBe(false)
    expect(LegacyWebKitURL.parse).toBe(installed)
  })

  it('restores web pairing link parsing when global URL.parse is missing', () => {
    const payload: PairingPayload = {
      version: 1,
      hostKey: new Uint8Array(32).fill(7),
      secret: new Uint8Array(32).fill(9),
      addresses: [{ host: '192.168.1.8', port: 47821 }],
    }
    const link = browserPairingLink({ host: '192.168.1.8', port: 47821 }, payload)!

    delete (URL as unknown as { parse?: unknown }).parse
    expect(() => parseBrowserPairingLink(link)).toThrow(TypeError)

    expect(installUrlParsePolyfill(URL as unknown as UrlConstructorLike)).toBe(true)
    expect(parseBrowserPairingLink(link)).toEqual(payload)
    expect(parseBrowserPairingLink('not a link')).toBeNull()
  })
})
