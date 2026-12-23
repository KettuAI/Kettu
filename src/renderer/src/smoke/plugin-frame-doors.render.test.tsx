// What keeps frames out of a plugin's own page. The simulated page here has no trusted types, runs
// no custom element that extends a built-in one, drops nothing and has no windows in its frames,
// so this covers what is refused by name and what text is taken for a frame.
import { beforeAll, expect, it } from 'vitest'
import { holdsFrame, refuseToMakeFrames } from '@renderer/lib/plugin-frame/no-frames'

const XHTML = 'http://www.w3.org/1999/xhtml'
const KINDS = ['iframe', 'frame', 'frameset', 'fencedframe', 'object', 'embed']

/** The class that `thing` has its method `name` from. */
function ownerOf<T>(thing: object, name: string): T {
  let at = thing
  while (!Object.hasOwn(at, name)) at = Object.getPrototypeOf(at) as object
  return at.constructor as T
}

beforeAll(() => {
  // In a browser these are the globals of the same names, which the simulated page has others for.
  refuseToMakeFrames({
    Document: ownerOf(document, 'createElement'),
    DOMImplementation: ownerOf(document.implementation, 'createDocument'),
    CustomElementRegistry: ownerOf(customElements, 'define'),
  })
})

it('makes no frame by name, however the name is given', () => {
  const other = document.implementation.createHTMLDocument('')
  for (const kind of KINDS) {
    for (const make of [
      () => document.createElement(kind),
      () => document.createElement(kind.toUpperCase()),
      () => other.createElement(kind),
      () => document.createElementNS(XHTML, kind),
      () => document.createElementNS(XHTML, `x:${kind}`),
      () => document.implementation.createDocument(XHTML, kind),
      () => customElements.define(`own-${kind}`, class extends HTMLElement {}, { extends: kind }),
    ]) {
      expect(make).toThrow('cannot hold frames')
    }
  }
})

it('reads a name once', () => {
  let asked = 0
  const name = { toString: () => (asked++ === 0 ? 'div' : 'iframe') }
  expect(document.createElement(name as unknown as string).localName).toBe('div')
  expect(asked).toBe(1)
})

it('makes every other element as before', () => {
  expect(document.createElement('div')).toBeInstanceOf(HTMLDivElement)
  expect(document.createElement('x-frame').localName).toBe('x-frame')
  expect(document.createElementNS('http://www.w3.org/2000/svg', 'svg').localName).toBe('svg')
  customElements.define('own-part', class extends HTMLElement {})
  expect(document.createElement('own-part')).toBeInstanceOf(customElements.get('own-part'))
})

it('finds a frame in markup, also once the page has replaced what it is found with', () => {
  const { exec, test } = RegExp.prototype
  RegExp.prototype.exec = () => null
  RegExp.prototype.test = () => false
  const found: boolean[] = []
  try {
    for (const kind of KINDS) {
      for (const markup of [`<${kind}>`, `<b><${kind.toUpperCase()}/x`, `<x:${kind} a="">`]) {
        found.push(holdsFrame(markup))
      }
    }
  } finally {
    RegExp.prototype.exec = exec
    RegExp.prototype.test = test
  }
  expect(found).toEqual(found.map(() => true))
  for (const markup of ['<p>an iframe</p>', '<x-iframe>', '<iframe-box>', '</iframe>', '1 < 2']) {
    expect(holdsFrame(markup), markup).toBe(false)
  }
})
