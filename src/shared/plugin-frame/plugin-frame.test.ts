import { expect, it } from 'vitest'
import { Bucket } from './bucket'
import { PLUGIN_FRAME_CSP, PLUGIN_FRAME_HEADER_CSP, PLUGIN_FRAME_SANDBOX } from './policy'
import { readFrameSaid } from './protocol'

const directives = new Map(
  PLUGIN_FRAME_CSP.split('; ').map((text): [string, string[]] => {
    const [name, ...sources] = text.split(' ')
    return [name!, sources]
  }),
)

it('lets a page of a plugin’s own load nothing from any address', () => {
  expect(directives.get('default-src')).toEqual(["'none'"])
  for (const name of ['connect', 'worker', 'child', 'frame', 'object', 'manifest']) {
    expect(directives.get(`${name}-src`), name).toEqual(["'none'"])
  }
  for (const name of ['form-action', 'base-uri']) expect(directives.get(name)).toEqual(["'none'"])
  // What the page may load is in the page itself.
  const local = new Set(["'none'", "'unsafe-inline'", 'data:', 'blob:'])
  for (const [name, sources] of directives) {
    if (name.endsWith('-src'))
      expect(
        sources.every((source) => local.has(source)),
        name,
      ).toBe(true)
  }
})

it('runs no code made from text, and passes text that becomes markup by one policy', () => {
  expect(directives.get('script-src')).not.toContain("'unsafe-eval'")
  expect(directives.get('require-trusted-types-for')).toEqual(["'script'"])
  expect(directives.get('trusted-types')).toEqual(['default'])
})

it('gives the frame scripts and an origin of its own, and nothing else', () => {
  expect(PLUGIN_FRAME_SANDBOX).toBe('allow-scripts')
  expect(PLUGIN_FRAME_HEADER_CSP).toBe(`sandbox allow-scripts; ${PLUGIN_FRAME_CSP}`)
})

it('reads only what a page may say', () => {
  expect(readFrameSaid({ t: 'message', json: '1', pluginId: 'p2', view: 'x' })).toEqual({
    t: 'message',
    json: '1',
  })
  expect(readFrameSaid({ t: 'height', px: 12 })).toEqual({ t: 'height', px: 12 })
  expect(readFrameSaid({ t: 'log', text: 'x'.repeat(5_000) })).toEqual({
    t: 'log',
    text: 'x'.repeat(1_000),
  })
  const key = { key: 'k', code: 'KeyK', ctrlKey: true, metaKey: 'yes', browserSession: 'x' }
  expect(readFrameSaid({ t: 'key', key })).toEqual({
    t: 'key',
    key: {
      key: 'k',
      code: 'KeyK',
      shiftKey: false,
      ctrlKey: true,
      metaKey: false,
      altKey: false,
    },
  })
  const refused = [
    { t: 'key' },
    { t: 'key', key: { key: 'k' } },
    null,
    'message',
    { t: 'message', json: { a: 1 } },
    { t: 'message', json: 'x'.repeat(1 << 20) },
    { t: 'height', px: Infinity },
    { t: 'theme', theme: {} },
    { t: 'call', name: 'secrets.get' },
  ]
  for (const said of refused) expect(readFrameSaid(said)).toBeNull()
})

it('measures out so much at once and so much a second', () => {
  let now = 0
  const bucket = new Bucket(10, 20, () => now)
  expect(Array.from({ length: 21 }, () => bucket.take()).filter(Boolean)).toHaveLength(20)
  now = 500
  expect(bucket.take(5)).toBe(true)
  expect(bucket.take()).toBe(false)
})
