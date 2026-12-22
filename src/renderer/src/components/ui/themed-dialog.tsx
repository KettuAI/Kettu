// A dialog whose frame the theme draws. Kettu keeps the popup itself, with its focus, its keys and
// its motion, and everything said in it. A dialog writes its title, its words and its buttons where
// it likes; each moves to the place the template has for it, and stays where it was without one.

import {
  cloneElement,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { cn } from 'cn'
import {
  opens,
  type ActiveComponent,
  type ThemedTrigger,
} from '@renderer/features/theme-components/active'
import {
  DialogFrameContext,
  useDialogFrame,
  type DialogFrame,
  type DialogPieceName,
} from './dialog-frame-context'
import { useTrustSurface } from './protected-surface-context'

const FRAME =
  'fixed top-1/2 left-1/2 z-50 flex max-h-(--dialog-room) -translate-x-1/2 -translate-y-1/2 flex-col overflow-x-hidden overflow-y-auto text-left outline-none duration-(--duration-fast) ease-standard data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95'
/** What a caller's classes say about the popup's size rather than about its content. */
const SIZE = /^(?:[\w-]+:)*(?:(?:min-|max-)?[wh]-|overflow-)/
const UTILITY =
  /[:[(]|^-?(?:flex|grid|block|contents|gap|p[xytrbl]?|m[xytrbl]?|text|font|items|justify|content|self|overflow|overscroll|rounded|shadow|bg|border|min|max|w|h|shrink|grow|relative)(?:-|$)/
/** The frame is the template's, so what a dialog's own style sets for it stays off its content. */
const NO_FRAME = { background: 'none', borderRadius: 0, boxShadow: 'none' } as const
/** For a dialog with a layout of its own, whose width then makes the frame's. */
const OWN_WIDTH = {
  confirm: 'w-[calc(100vw-2rem)] sm:max-w-105',
  form: 'w-[calc(100vw-2rem)] sm:max-w-130',
  wide: 'w-[calc(100vw-2rem)] sm:max-w-160',
  viewer: 'max-h-(--dialog-room) w-[calc(100vw-4rem)] sm:max-w-270',
} as const

const NONE: ReadonlySet<DialogPieceName> = new Set()

export function ThemedDialog({
  of,
  kind,
  size,
  width,
  popup,
  scope,
  className = '',
  closes = false,
  close,
  closeButton,
  fallback,
  children,
}: {
  of: ActiveComponent<'dialog.frame'>
  kind: 'dialog' | 'alert'
  size: keyof typeof OWN_WIDTH
  /** The class of the popup's width at `size`. */
  width: string
  /** Base UI's popup, without a class. */
  popup: ReactElement<{ initialFocus?: unknown }>
  /** Classes Kettu's styles for the content look for around it. */
  scope?: string
  className?: string
  /** Whether it has a close button in its corner. */
  closes?: boolean
  /** Makes an element of the template's close the dialog. */
  close?: (trigger: ThemedTrigger) => ReactNode
  closeButton?: ReactNode
  /** Kettu's own drawing, should the template fail. */
  fallback: ReactNode
  children: ReactNode
}) {
  const { View } = of
  const trust = useTrustSurface()
  const classes = className.split(/\s+/).filter(Boolean)
  // A dialog with a style sheet of its own lays everything out itself, title and buttons too.
  const own = classes.some((name) => !UTILITY.test(name))
  const [here, setHere] = useState(NONE)
  const [drawn, setDrawn] = useState(NONE)
  const [places, setPlaces] = useState<DialogFrame['places']>({})
  const [danger, setDanger] = useState(false)
  const [offers, setOffers] = useState(0)
  const [placed, setPlaced] = useState<Readonly<Record<string, number>>>({})
  const [settled, setSettled] = useState(false)
  const [empty, setEmpty] = useState(false)
  const settle = useCallback((pieces: ReadonlySet<DialogPieceName>) => {
    setDrawn(pieces)
    setSettled(true)
  }, [])

  const announce = useCallback((name: DialogPieceName) => {
    setHere((now) => new Set(now).add(name))
    return () =>
      setHere((now) => {
        const left = new Set(now)
        left.delete(name)
        return left
      })
  }, [])
  const offerClose = useCallback(() => {
    setOffers((now) => now + 1)
    return () => setOffers((now) => now - 1)
  }, [])
  const count = useCallback((name: string) => {
    setPlaced((now) => ({ ...now, [name]: (now[name] ?? 0) + 1 }))
    return () => setPlaced((now) => ({ ...now, [name]: (now[name] ?? 0) - 1 }))
  }, [])
  const placeOf = useMemo(() => {
    const at = (name: DialogPieceName) => (element: HTMLElement | null) =>
      setPlaces((now) => ({ ...now, [name]: element }))
    return {
      title: at('title'),
      description: at('description'),
      tools: at('tools'),
      footer: at('footer'),
    }
  }, [])
  const frame = useMemo<DialogFrame>(
    () => ({ announce, places, drawn, setDanger, offerClose }),
    [announce, places, drawn, offerClose],
  )

  const bodyId = useId()

  const closable = !own && (closes || offers > 0)
  const body = own ? (
    <div
      data-size={size}
      data-has-close={closes ? '' : undefined}
      className={cn(
        'group/dialog-content relative! inset-auto! grid max-h-(--dialog-room) translate-none! grid-cols-1 gap-3.5 overflow-x-hidden overflow-y-auto px-6 py-5 text-left text-ui text-(--shell-text)',
        OWN_WIDTH[size],
        scope,
        // A share of the window would be one of the frame here, which is as large as its content.
        classes.filter((name) => !(SIZE.test(name) && name.includes('%'))),
      )}
      style={NO_FRAME}
    >
      {children}
      {closes && <div className="absolute top-4.5 right-4.5">{closeButton}</div>}
    </div>
  ) : (
    <Body
      className={cn(
        'grid min-h-0 flex-1 grid-cols-1 gap-3.5',
        scope,
        classes.filter((name) => !SIZE.test(name)),
      )}
      id={bodyId}
      onEmpty={setEmpty}
    >
      {children}
    </Body>
  )
  const content = <DialogFrameContext value={own ? null : frame}>{body}</DialogFrameContext>
  const has = (name: DialogPieceName) => !own && here.has(name)
  const place = (name: DialogPieceName, className = 'contents') =>
    has(name) ? <div ref={placeOf[name]} data-dialog-place={name} className={className} /> : null
  return (
    <View
      of={of}
      data={{
        kind,
        size,
        danger,
        own,
        empty: !own && empty,
        titled: has('title'),
        described: has('description'),
        closable,
        actions: has('footer'),
        ...(trust && { trust }),
      }}
      actions={{
        close:
          closable && close
            ? opens((trigger) => (
                <Counted name="close" count={count}>
                  {close(trigger)}
                </Counted>
              ))
            : null,
      }}
      parts={{
        title: place('title'),
        description: place('description'),
        tools: place('tools', cn('contents', scope)),
        body: (
          <Counted name="body" count={count}>
            {content}
          </Counted>
        ),
        footer: place('footer', cn('contents', scope)),
        close: closable && (
          <Counted name="close" count={count}>
            {closeButton}
          </Counted>
        ),
      }}
      root={{
        render:
          own || popup.props.initialFocus !== undefined
            ? popup
            : cloneElement(popup, {
                initialFocus: (openedBy: string) =>
                  openedBy === 'touch' || (firstField(bodyId) ?? true),
              }),
        className: own
          ? cn(FRAME, 'w-max max-w-none overflow-hidden')
          : cn(
              FRAME,
              width,
              classes.filter((name) => SIZE.test(name)),
            ),
        around: (template) => (
          <>
            {template}
            {settled && !placed['body'] && (
              <div data-kc-part="" className="min-h-0 flex-1 px-6 py-5">
                {content}
              </div>
            )}
            {settled && closable && !placed['close'] && (
              <div data-kc-part="" className="absolute top-4.5 right-4.5">
                {closeButton}
              </div>
            )}
            <Settled pieces={here} settle={settle} />
          </>
        ),
      }}
      fallback={fallback}
    />
  )
}

/** Says what the frame has been drawn with: a piece without a place by then has none. */
function Settled({
  pieces,
  settle,
}: {
  pieces: ReadonlySet<DialogPieceName>
  settle: (pieces: ReadonlySet<DialogPieceName>) => void
}) {
  useLayoutEffect(() => settle(pieces), [settle, pieces])
  return null
}

/** Tells the frame it is there, so that nothing the template leaves out is lost. */
function Counted({
  name,
  count,
  children,
}: {
  name: string
  count: (name: string) => () => void
  children: ReactNode
}) {
  useLayoutEffect(() => count(name), [name, count])
  return children
}

/** What the focus starts on in Kettu's own frame, whose close button comes last. */
function firstField(bodyId: string): HTMLElement | null {
  const body = document.querySelector(`[data-dialog-body="${bodyId}"]`)
  const frame = body?.closest('[data-kc="dialog.frame"]')
  if (!body || !frame) return null
  const place = (name: DialogPieceName) => frame.querySelector(`[data-dialog-place="${name}"]`)
  for (const part of [place('description'), body, place('footer')]) {
    for (const field of part?.querySelectorAll<HTMLElement>(FIELDS) ?? []) {
      if (field.tabIndex >= 0 && field.getClientRects().length > 0) return field
    }
  }
  return null
}

const FIELDS =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex], [contenteditable="true"]'
const SHOWS = 'button, input, textarea, img, svg, canvas, video, iframe, hr, [role]'

function Body({
  id,
  className,
  onEmpty,
  children,
}: {
  id: string
  className: string
  onEmpty: (empty: boolean) => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const body = ref.current
    if (!body) return
    const look = () => onEmpty(!body.textContent?.trim() && body.querySelector(SHOWS) === null)
    look()
    const changes = new MutationObserver(look)
    changes.observe(body, { childList: true, subtree: true, characterData: true })
    return () => changes.disconnect()
  }, [onEmpty])
  return (
    <div ref={ref} data-dialog-body={id} className={className} style={NO_FRAME}>
      {children}
    </div>
  )
}

/**
 * A piece of a dialog, in the place the theme's frame has for it. `children` draws it and is told
 * whether it moved there; it stays where it is written without a frame or a place.
 */
export function DialogPiece({
  name,
  stays = false,
  children,
}: {
  name: DialogPieceName
  /** For one that shows nothing, such as a title for screen readers alone. */
  stays?: boolean
  children: (moved: boolean) => ReactNode
}) {
  const frame = useDialogFrame()
  if (!frame || stays) return children(false)
  return (
    <MovingPiece name={name} frame={frame}>
      {children}
    </MovingPiece>
  )
}

function MovingPiece({
  name,
  frame,
  children,
}: {
  name: DialogPieceName
  frame: DialogFrame
  children: (moved: boolean) => ReactNode
}) {
  const { announce, setDanger } = frame
  const mark = useRef<HTMLSpanElement>(null)
  const formId = useId()
  const [form, setForm] = useState<string | null>(null)
  useLayoutEffect(() => {
    // Buttons that leave a form still belong to it.
    const around = mark.current?.closest('form')
    if (around) {
      around.id ||= formId
      setForm(around.id)
    }
    return announce(name)
  }, [announce, name, formId])

  const place = frame.places[name]
  useLayoutEffect(() => {
    if (name !== 'footer' || !place) return
    const look = () => {
      setDanger(
        place.querySelector('[data-variant="destructive"], [data-variant="danger"]') !== null,
      )
      if (!form) return
      for (const button of place.querySelectorAll('button')) {
        if (button.type === 'submit' && !button.hasAttribute('form')) {
          button.setAttribute('form', form)
        }
      }
    }
    look()
    const changes = new MutationObserver(look)
    changes.observe(place, { childList: true, subtree: true, attributeFilter: ['type'] })
    return () => changes.disconnect()
  }, [name, place, form, setDanger])

  if (place) return createPortal(children(true), place)
  return frame.drawn.has(name) ? children(false) : <span ref={mark} hidden />
}
