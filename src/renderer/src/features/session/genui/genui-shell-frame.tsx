import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { SANDBOX_FRAME_PATHS } from '@shared/artifact-policy'
import { PLUGIN_FRAME_ALLOW, PLUGIN_FRAME_SANDBOX } from '@shared/plugin-frame/policy'
import { frameShortcuts, passFrameKey } from '@renderer/lib/frame-keys'
import { platform } from '@renderer/lib/platform'
import { cardDocument } from '@renderer/lib/plugin-frame/card'
import { connectFrame, type FrameLink } from '@renderer/lib/plugin-frame/connect'
import { keepFocus } from '@renderer/lib/plugin-frame/keep-focus'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { paneOrder } from '../../split/layout'

/** A card says its state and height on every step of a slider, unlike a plugin's page. */
const RATE = { perSecond: 500, burst: 1_000 }

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * A card in a browser, in the empty document a plugin's own page is shown in: its script runs under
 * a policy of its own and reaches no address. `card` is the assembled document of one card; another
 * one needs another frame, by its `key`.
 */
export function GenUiShellFrame({
  card,
  title,
  height,
  frameRef,
  onLoad,
  onStop,
}: {
  card: string
  title: string
  height: number
  frameRef: RefObject<HTMLIFrameElement | null>
  onLoad: () => void
  /** The card went to another address, hung, or kept taking the keyboard, and is closed. */
  onStop: () => void
}) {
  const [shell] = useState(() => ({
    nonce: randomId(),
    html: cardDocument(card, document.documentElement.lang),
  }))
  const link = useRef<FrameLink>(null)
  const overrides = useSettingsStore((state) => state.settings.shortcuts.overrides)
  const panes = useViewStore((state) => paneOrder(state.layout).length)
  const shortcuts = frameShortcuts(overrides, platform, panes)
  const wanted = useRef(shortcuts)
  const stopRef = useRef(onStop)
  useEffect(() => {
    wanted.current = shortcuts
    stopRef.current = onStop
  })

  // Before the frame can say anything, so nothing it says is missed.
  useLayoutEffect(() => {
    const element = frameRef.current
    if (!element) return
    const focus = keepFocus(element, () => {
      connected.close()
      stopRef.current()
    })
    const connected = connectFrame(
      element,
      shell,
      {
        live: () => connected.tell({ t: 'keys', platform, keys: wanted.current }),
        stopped: () => stopRef.current(),
        said: (said) => {
          if (said.t === 'pressed') focus.pressed()
          else if (said.t === 'key' && document.activeElement === element) {
            passFrameKey(said.key, wanted.current, platform)
          }
        },
      },
      RATE,
    )
    link.current = connected
    return () => {
      connected.close()
      focus.stop()
    }
  }, [frameRef, shell])

  const keys = shortcuts.join(' ')
  useEffect(() => {
    link.current?.tell({ t: 'keys', platform, keys: keys.split(' ') })
  }, [keys])

  return (
    <iframe
      ref={frameRef}
      title={title}
      className="ks-genui-html-frame"
      sandbox={PLUGIN_FRAME_SANDBOX}
      allow={PLUGIN_FRAME_ALLOW}
      referrerPolicy="no-referrer"
      src={`${SANDBOX_FRAME_PATHS.plugin}#${shell.nonce}`}
      onLoad={onLoad}
      style={{ height: `${height}px` }}
    />
  )
}
