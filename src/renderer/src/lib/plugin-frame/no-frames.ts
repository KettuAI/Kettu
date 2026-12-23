// Keeps every kind of frame out of a plugin's own page. A frame inside would have a window of its
// own, where nothing is taken away. No content policy stops an empty one, so none is ever made: not
// by the page's own HTML, not by text that becomes markup and not by name. An element that does not
// exist cannot be copied, moved or put into a shadow tree either.

/** The elements that can hold a document of their own. */
const FRAMES = 'iframe|frame|frameset|fencedframe|object|embed'
/** Where one begins in HTML; `<` and the name are never apart. */
const BEGINS = new RegExp(`<(?=(?:${FRAMES})(?:[\\s/>]|$))`, 'gi')
/** The same in any markup: in XML the name may follow a prefix. */
const TAG = new RegExp(`<(?:[^\\s<>/]*:)?(?:${FRAMES})(?:[\\s/>]|$)`, 'i')
const NAME = new RegExp(`(?:^|:)(?:${FRAMES})$`, 'i')

// Taken before the page's code runs, which may replace any of them later.
const { apply, defineProperty } = Reflect
const { exec } = RegExp.prototype
const matches = (pattern: RegExp, text: string): boolean => apply(exec, pattern, [text]) !== null

/**
 * The page's HTML with every such tag made plain text. A space does it wherever the tag stands, so
 * nothing depends on reading HTML as a browser does, and in a script `i < frame` stays what it is.
 */
export const withoutFrames = (html: string): string => html.replace(BEGINS, '< ')

/** Whether text that becomes markup has such an element in it. */
export const holdsFrame = (markup: string): boolean => matches(TAG, markup)

type Method = (this: unknown, ...args: unknown[]) => unknown

/** Runs `check` on the arguments of `from[name]`, which then get what it gives back. */
function guard(from: object, name: string, check: (args: unknown[]) => unknown[]): void {
  const original = (from as Record<string, Method>)[name]!
  const guarded: Method = function (...args) {
    return apply(original, this, check(args))
  }
  defineProperty(from, name, {
    value: guarded,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

/** The name as the browser will read it, once: an object could say another the second time. */
function allowed(name: unknown): string {
  const text = `${name as string}`
  if (matches(NAME, text)) throw new TypeError(`A plugin's page cannot hold frames: ${text}`)
  return text
}

type Makers = Pick<typeof globalThis, 'Document' | 'DOMImplementation' | 'CustomElementRegistry'>

/** Refuses to make a frame by name or by class. */
export function refuseToMakeFrames(makers: Makers = window): void {
  guard(makers.Document.prototype, 'createElement', (args) =>
    args.length === 0 ? args : [allowed(args[0]), args[1]],
  )
  guard(makers.Document.prototype, 'createElementNS', (args) =>
    args.length < 2 ? args : [args[0], allowed(args[1]), args[2]],
  )
  guard(makers.DOMImplementation.prototype, 'createDocument', (args) =>
    args.length < 2 ? args : [args[0], args[1] === null ? null : allowed(args[1]), args[2] ?? null],
  )
  // A class of the page's own that extends a frame's makes one with `new`.
  guard(makers.CustomElementRegistry.prototype, 'define', (args) => {
    if (args.length < 3 || args[2] === null || args[2] === undefined) return args
    const base = (args[2] as { extends?: unknown }).extends
    return [args[0], args[1], { extends: base === undefined ? base : allowed(base) }]
  })
}

/** Refuses what the user pastes or drops into text of the page when there is a frame in it. */
export function refuseDroppedFrames(): void {
  const { get: transferOf } = Object.getOwnPropertyDescriptor(InputEvent.prototype, 'dataTransfer')!
  const { getData } = DataTransfer.prototype
  const { preventDefault } = Event.prototype
  window.addEventListener(
    'beforeinput',
    (event) => {
      if (!event.isTrusted) return
      const transfer = apply(transferOf!, event, []) as DataTransfer | null
      if (transfer && holdsFrame(apply(getData, transfer, ['text/html']))) {
        apply(preventDefault, event, [])
      }
    },
    true,
  )
}
