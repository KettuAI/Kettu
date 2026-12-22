// Browsers that honor the viewport tag's `interactive-widget=resizes-content` shrink the page for
// the on-screen keyboard. The others, Safari among them, shrink only the visual viewport, so this
// keeps how much of the page's bottom the keyboard covers in `--keyboard-inset`, which web.css and
// phone.css lay the page out by. Where the page itself shrinks, nothing is covered and it stays unset.

const PROPERTY = '--keyboard-inset'
const ATTRIBUTE = 'data-keyboard-inset'
/** Set in either kind of browser when what is left, as on a phone on its side, fits little more than
 *  the composer. */
const TIGHT_ATTRIBUTE = 'data-keyboard-tight'
const TIGHT_HEIGHT = 200

export function followKeyboard(): void {
  const viewport = window.visualViewport
  if (!viewport) return
  const root = document.documentElement
  // As tall as the app is with no keyboard over it, whose changes can be observed.
  const page = document.createElement('div')
  page.style.cssText =
    'position:fixed;top:0;width:0;height:100svh;visibility:hidden;pointer-events:none'
  document.body.append(page)
  let inset = 0
  let visible = Infinity
  const update = (): void => {
    // Safari also scrolls the page, which does not scroll otherwise, to bring the field up. The app
    // makes room itself, so that would only leave a gap over the keyboard and hide the app's top.
    if (window.scrollY > 0 && document.querySelector('[data-kettu-region="app"]')) {
      window.scrollTo(0, 0)
    }
    // Scaled back, the height is the same at every pinch zoom, and a zoomed page's offset is only
    // where the reader panned to.
    const zoomed = viewport.scale > 1.01
    const bottom = viewport.height * viewport.scale + (zoomed ? 0 : viewport.offsetTop)
    const covered = Math.round(page.offsetHeight - bottom)
    // A pixel is rounding.
    const nextInset = covered > 1 ? covered : 0
    const nextVisible = page.offsetHeight - nextInset
    if (nextInset === inset && nextVisible === visible) return
    const shrank = nextVisible < visible
    inset = nextInset
    visible = nextVisible
    const tight = visible < TIGHT_HEIGHT
    root.toggleAttribute(ATTRIBUTE, inset > 0)
    root.toggleAttribute(TIGHT_ATTRIBUTE, tight)
    if (inset > 0) root.style.setProperty(PROPERTY, `${inset}px`)
    else root.style.removeProperty(PROPERTY)
    // The browser brought the field into view before the layout made room, so one in a scrolled
    // page, such as a settings section, may be back under the keyboard.
    if (!shrank || (inset === 0 && !tight)) return
    const field = document.activeElement
    ;(field?.closest('[data-composer]') ?? field)?.scrollIntoView({ block: 'nearest' })
  }
  viewport.addEventListener('resize', update)
  viewport.addEventListener('scroll', update)
  // The page can take its new height after the visual viewport's event, and in Safari after the
  // window's too. Observing also makes the first call.
  new ResizeObserver(update).observe(page)
}
