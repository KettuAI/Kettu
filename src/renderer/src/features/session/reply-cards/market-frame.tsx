import { memo, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  CARD_TOLD,
  cardDocument,
  readCardSaid,
  type CardData,
  type CardTheme,
} from '@shared/market-card-page'
import { randomId } from '@shared/random-id'
import { lazyPart } from '@renderer/components/lazy-part'
import { readFrameTheme, THEME_COLOR_TOKENS } from '@renderer/lib/frame-theme'
import { watchFrameTheme } from '@renderer/lib/watch-frame-theme'
import { CARD_TEXT_PX, px } from './measure'
import { WaitRows } from './parts'

/** Loaded in a browser alone. */
const GenUiShellFrame = lazyPart(() =>
  import('../genui/genui-shell-frame').then((module) => ({ default: module.GenUiShellFrame })),
)

/** A card that draws nothing for this long is shown as its table. */
const DRAWS_WITHIN_MS = 3_000
// Why it did not draw, for the agent that wrote it.
const NOTHING = `It drew nothing within ${DRAWS_WITHIN_MS / 1000} seconds.`
const STOPPED = 'It hung, went to another address or kept taking the keyboard.'
const NO_FRAME = 'Its frame could not be opened here.'

const TOKENS = [
  ...THEME_COLOR_TOKENS,
  '--series-1',
  '--series-2',
  '--series-3',
  '--series-4',
  '--series-5',
  '--series-6',
] as const

function readTheme(scale: number): CardTheme {
  const { mode, tokens } = readFrameTheme(TOKENS)
  return { mode, vars: { ...tokens, '--text-size': `${CARD_TEXT_PX * scale}px` } }
}

/** The document's address in the app, whose frames are never written from the window itself. */
function useAppFrame(html: string, onFail: (reason: string) => void): string | null {
  const [opened, setOpened] = useState<{ html: string; url: string } | null>(null)
  const failed = useRef(onFail)
  useEffect(() => {
    failed.current = onFail
  })
  useEffect(() => {
    const app = window.kettu?.genui
    if (!app) return
    let url: string | null = null
    let gone = false
    const close = (address: string) => void app.closeFrame(address).catch(() => {})
    app.openFrame(html).then(
      (address) => {
        if (gone) return close(address)
        url = address
        setOpened({ html, url: address })
      },
      () => {
        if (!gone) failed.current(NO_FRAME)
      },
    )
    return () => {
      gone = true
      if (url) close(url)
    }
  }, [html])
  return opened?.html === html ? opened.url : null
}

export interface CardFrameProps {
  /** The card's page, with its files in it. */
  page: string
  title: string
  data: CardData
  scale: number
  /** The height it had when it was last on screen, so that nothing moves when it comes back. */
  height?: number
  onHeight?: (height: number) => void
  /** It cannot draw this table, for a reason its author reads; its place is for the table itself. */
  onFail: (reason: string) => void
  onSend?: (text: string) => void
  onKeep?: (value: unknown, userInitiated: boolean) => void
}

/**
 * The page of a card from the Marketplace, in the sandbox agents' own pages run in: offline, on an
 * origin of its own. It is given the table and the theme, and shown once it has drawn something.
 */
export const CardFrame = memo(function CardFrame({
  page,
  title,
  data,
  scale,
  height: before,
  onHeight,
  onFail,
  onSend,
  onKeep,
}: CardFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [token] = useState(() => randomId())
  const [first] = useState(() => readTheme(scale))
  const html = useMemo(() => cardDocument(page, token, first), [page, token, first])
  const inApp = window.kettu?.genui !== undefined || window.kettu?.client === 'desktop'
  const url = useAppFrame(html, onFail)
  const [ready, setReady] = useState(false)
  const [drawn, setDrawn] = useState(false)
  const [height, setHeight] = useState<number | null>(null)

  const on = useRef({ onHeight, onFail, onSend, onKeep })
  useEffect(() => {
    on.current = { onHeight, onFail, onSend, onKeep }
  })

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.source === null || event.source !== frame.current?.contentWindow) return
      const said = readCardSaid(event.data, token)
      if (!said) return
      switch (said.type) {
        case 'ready':
          return setReady(true)
        case 'drawn':
          return setDrawn(true)
        case 'size':
          setHeight(said.height)
          return on.current.onHeight?.(said.height)
        case 'failed':
          return on.current.onFail(said.message)
        case 'keep': {
          const active = Boolean(
            navigator.userActivation?.isActive && box.current?.contains(document.activeElement),
          )
          return on.current.onKeep?.(said.value, active)
        }
        case 'send': {
          // Only a press inside the card speaks for the user, as with an agent's own page.
          const pressed =
            navigator.userActivation.isActive && box.current?.contains(document.activeElement)
          if (pressed) on.current.onSend?.(said.text)
        }
      }
    }
    window.addEventListener('message', listen)
    return () => window.removeEventListener('message', listen)
  }, [token])

  const text = JSON.stringify(data)
  useEffect(() => {
    if (ready) tell(frame, token, { type: 'data', data: JSON.parse(text) as CardData })
  }, [ready, text, token])

  useEffect(() => {
    if (!ready) return
    const told = () => tell(frame, token, { type: 'theme', theme: readTheme(scale) })
    told()
    return watchFrameTheme(told)
  }, [ready, scale, token])

  const { done } = data
  useEffect(() => {
    if (drawn || !done) return
    const timer = setTimeout(() => on.current.onFail(NOTHING), DRAWS_WITHIN_MS)
    return () => clearTimeout(timer)
  }, [drawn, done])

  // A server or browser without the sandbox's own document cannot run a card.
  const shell = !inApp && window.kettu?.frameShell === true
  useEffect(() => {
    if (!inApp && !shell) on.current.onFail(NO_FRAME)
  }, [inApp, shell])

  const tall = height ?? before ?? null
  return (
    <div
      ref={box}
      className="rc-market"
      data-drawn={drawn || undefined}
      style={tall === null ? undefined : { height: `${tall}px` }}
    >
      {!drawn && before === undefined && <WaitRows count={3} />}
      {url !== null && (
        <iframe
          key={url}
          ref={frame}
          title={title}
          sandbox="allow-scripts"
          allow=""
          referrerPolicy="no-referrer"
          src={url}
          style={{ height: tall === null ? px(120) : `${tall}px` }}
        />
      )}
      {shell && (
        <GenUiShellFrame
          card={html}
          title={title}
          height={tall ?? 120}
          frameRef={frame}
          onLoad={nothing}
          onStop={() => onFail(STOPPED)}
        />
      )}
    </div>
  )
})

const nothing = () => {}

function tell(
  frame: RefObject<HTMLIFrameElement | null>,
  token: string,
  message: { type: 'data'; data: CardData } | { type: 'theme'; theme: CardTheme },
): void {
  frame.current?.contentWindow?.postMessage({ channel: CARD_TOLD, token, ...message }, '*')
}
