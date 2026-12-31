import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import {
  ArrowDown01Icon,
  Chatting01Icon,
  PictureInPictureOnIcon,
  SidebarRightIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { randomId } from '@shared/random-id'
import {
  firstLineSelectionRect,
  type SelectionBounds,
  type SelectionRect,
} from '@shared/selection-anchor'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Popover, PopoverContent } from '@renderer/components/ui/popover'
import { Textarea } from '@renderer/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { textSubject, useSlotActions } from '@renderer/features/slots/slot-actions'
import { SlotButtons } from '@renderer/features/slots/slot-buttons'
import {
  appendPassageToSide,
  bringBack,
  canAddFloat,
  canPickSide,
  notifyMaxFloats,
  openNewSide,
  sideName,
} from '@renderer/features/side-window/side-actions'
import { useSideChat } from '@renderer/features/side-window/side-context'
import { usePane } from '@renderer/features/split/pane-context'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { addComment } from '@renderer/stores/reply-comments'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { topFloatId, useSidesStore, useSideWindow } from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { isBotBoardPanel, shownDoc, useViewStore } from '@renderer/stores/view'
import { useSessionHost } from './entries/session-host'
import { getCachedOutline } from './outline/outline-cache'
import { wholeOffsets } from './markdown/chunk-window'
import { readFormulas } from './markdown/formula-copy'
import { passageOffsets } from './passage-range'
import { normalizeQuoteText, turnNumberOfEntry } from './selection-quote'

// Painted over the passage while the box has focus, which takes the page's own selection away.
const HIGHLIGHT = 'reply-quote'
const EDITABLE_SELECTOR = 'input, textarea, [contenteditable]:not([contenteditable="false"])'
const SELECTABLE_SELECTOR = '[data-selectable], [data-agent-message], .select-text'

function eventTargetElement(event: Event | undefined): Element | null {
  const target = event?.target
  if (!target || !(target instanceof Node)) return null
  if (target.nodeType === Node.ELEMENT_NODE) return target as Element
  return target.parentElement
}

function isEditableTarget(el: Element): boolean {
  if (el instanceof HTMLElement && el.isContentEditable) return true
  return Boolean(el.closest(EDITABLE_SELECTOR))
}

function isSelectableTarget(el: Element): boolean {
  if (typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el)
    const userSelect = style.userSelect || style.getPropertyValue?.('-webkit-user-select') || ''
    if (userSelect === 'none') return false
    if (userSelect === 'text' || userSelect === 'all' || userSelect === 'contain') return true
  }
  return Boolean(el.closest(SELECTABLE_SELECTOR))
}

/** A passage selected inside one agent message. */
interface Passage {
  /** The passage as it is quoted, with formulas as their LaTeX source. */
  text: string
  /** The browser's own text of the selection, which tells whether it changed. */
  selected: string
  range: Range
  source: HTMLElement
  viewport: HTMLElement | null
  /** The message's entry, and where in its text the passage lies. */
  entryId: string
  place: () => { start: number; end: number }
  /** The range's full bounding rectangle, kept for visibility checks if streaming collapses it. */
  rect: DOMRect
  /** The first-line fragment rectangle, kept for popover anchoring if streaming collapses it. */
  anchorRect: DOMRect
}

function toDomRect(rect: SelectionRect): DOMRect {
  if (typeof DOMRect === 'function') {
    return new DOMRect(rect.left, rect.top, rect.width, rect.height)
  }
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
  } as DOMRect
}

function rangeAnchorRect(range: Range, bounds: SelectionBounds | null): DOMRect {
  const fallback = range.getBoundingClientRect()
  const firstLine = firstLineSelectionRect(range.getClientRects(), fallback, { bounds })
  return firstLine ? toDomRect(firstLine) : fallback
}

function readSelection(root: HTMLElement, scroller: HTMLElement | null): Passage | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  const node = range.commonAncestorContainer
  const source = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
    '[data-agent-message]',
  )
  const entryId = source?.dataset.entryId
  if (!source || !entryId || !root.contains(source)) return null
  const selected = selection.toString().trim()
  if (!selected) return null
  const formulas = readFormulas(range)
  const text = formulas?.plain.trim() ?? selected
  const copy = formulas?.range ?? range.cloneRange()
  const place = wholeOffsets(source, copy, passageOffsets(source, copy))
  const bounds = scroller?.isConnected ? scroller.getBoundingClientRect() : null
  return {
    text,
    selected,
    range: copy,
    source,
    viewport: scroller,
    entryId,
    place,
    rect: copy.getBoundingClientRect(),
    anchorRect: rangeAnchorRect(copy, bounds),
  }
}

function rectOf(passage: Passage): DOMRect {
  if (!passage.range.collapsed) passage.rect = passage.range.getBoundingClientRect()
  return passage.rect
}

function anchorRectOf(passage: Passage): DOMRect {
  if (!passage.range.collapsed) {
    const bounds = passage.viewport?.isConnected ? passage.viewport.getBoundingClientRect() : null
    passage.anchorRect = rangeAnchorRect(passage.range, bounds)
  }
  return passage.anchorRect
}

/**
 * Selection action pills beside text selected in an agent's message: Quote inserts the passage as
 * an inline atomic quote chip at the composer's caret, Reply opens an inline comment box whose
 * note joins the composer's comments, and Side chat asks about the passage aside. Plugins' actions
 * on text come after. Without `commenting`, as in a session without a composer, the first two are
 * left out.
 */
export function ReplyToSelection({
  sessionId,
  agentName,
  content,
  viewport,
  commenting,
}: {
  sessionId: string
  agentName: string
  content: RefObject<HTMLElement | null>
  viewport: RefObject<HTMLElement | null>
  commenting: boolean
}) {
  const { t } = useTranslation('session')
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const paneId = usePane()?.paneId ?? null
  const [passage, setPassage] = useState<Passage | null>(null)
  const [open, setOpen] = useState(false)
  const [writing, setWriting] = useState(false)
  const [sideMenuOpen, setSideMenuOpen] = useState(false)
  const [visible, setVisible] = useState(true)
  const [answer, setAnswer] = useState('')
  const writingRef = useRef(false)
  const sideMenuOpenRef = useRef(false)
  const passageRef = useRef<Passage | null>(null)
  // The text of a selection the user closed with Esc, which stays closed until the selection changes.
  const dismissed = useRef('')
  // The passage the written answer is for, which the box shows again when it opens on it.
  const answerFor = useRef('')
  // What had the focus when the box took it, which gets it back as the box closes.
  const opener = useRef<HTMLElement | null>(null)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    writingRef.current = writing
    sideMenuOpenRef.current = sideMenuOpen
    passageRef.current = passage
  }, [writing, sideMenuOpen, passage])

  const close = (keepAnswer = false) => {
    writingRef.current = false
    sideMenuOpenRef.current = false
    setSideMenuOpen(false)
    setOpen(false)
    setWriting(false)
    if (!keepAnswer) setAnswer('')
  }

  const dismissOutsidePress = (event: Event | undefined) => {
    const currentText = passageRef.current?.selected ?? ''
    if (currentText) dismissed.current = currentText

    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
    const selectionText = selection.toString().trim()
    if (currentText && selectionText !== currentText) return

    // Preserve clicks on editable controls (to keep focus/caret intact) and selectable text regions
    // (so starting a new drag selection elsewhere is never interrupted).
    const target = eventTargetElement(event)
    if (target && (isEditableTarget(target) || isSelectableTarget(target))) return

    // Global body `user-select: none` keeps the browser from clearing the existing selection when
    // clicking non-selectable whitespace, so clear it here to avoid flickering back open on release.
    selection.removeAllRanges()
    const after = window.getSelection()
    if (!after || after.isCollapsed || after.rangeCount === 0) {
      dismissed.current = ''
    }
    passageRef.current = null
    setPassage(null)
  }

  // A sub-agent's page or a Bot chat without SidePanelArea has no side chat.
  const sidePanelAvailable = useViewStore(
    (s) => s.main.kind !== 'bot' && !isBotBoardPanel(s, sessionId),
  )
  const sideChat = useSideChat()
  const inSide = sideChat !== null
  const sideOn = useSessionsStore((s) => {
    const origin = s.byId[sessionId]?.origin
    return sidePanelAvailable && !inSide && origin !== 'subagent' && origin !== 'bot_main'
  })
  const { hostId } = useSessionHost(sessionId)
  const actions = useSlotActions('message.action', {
    hostId,
    facts: { from: 'agent', on: 'selection' },
    subject: () => textSubject(passage?.text ?? ''),
    sessionId,
  })
  /** The passage as a quote, with the selection let go of; null when nothing is left of it. */
  const takeQuote = () => {
    if (!passage) return null
    const text = normalizeQuoteText(passage.text)
    if (!text) return null
    const replica =
      typeof useThreadsStore.getState === 'function'
        ? useThreadsStore.getState().replicas[sessionId]
        : undefined
    const turnNumber = turnNumberOfEntry(replica, getCachedOutline(sessionId), passage.entryId)
    const quote = {
      text,
      entryId: passage.entryId,
      ...passage.place(),
      ...(turnNumber !== undefined ? { turnNumber } : {}),
    }
    window.getSelection()?.removeAllRanges()
    close()
    return quote
  }

  const sideWin = useSideWindow(sessionId, (window) => window)
  const activeSide = useSidesStore((s) => s.active)
  const sideDocs = useViewStore((s) => s.sideDocs[sessionId])
  const selectedPanelSideId = useViewStore((s) => {
    const doc = shownDoc(s, sessionId)
    return doc?.kind === 'side' ? doc.id : null
  })
  const appendTargetId = useMemo(() => {
    const panelIds = (sideDocs ?? []).filter((tab) => tab.kind === 'side').map((tab) => tab.id)
    if (activeSide && (sideWin.floats.includes(activeSide) || panelIds.includes(activeSide))) {
      return activeSide
    }
    if (selectedPanelSideId) return selectedPanelSideId
    return topFloatId(sideWin) ?? panelIds[0] ?? null
  }, [sideWin, activeSide, sideDocs, selectedPanelSideId])
  const appendTargetSummary = useSessionsStore((s) =>
    appendTargetId ? s.byId[appendTargetId] : undefined,
  )

  const askAside = () => {
    if (!passage) return
    // Check float limit before clearing selection so selected text is never lost.
    if (useSidesStore.getState().defaultHome === 'float' && !canAddFloat(sessionId)) {
      notifyMaxFloats()
      return
    }
    const quote = takeQuote()
    if (quote) openNewSide(sessionId, { passage: quote })
  }

  const askAsideIn = (home: 'float' | 'panel') => {
    if (!passage) return
    if (home === 'float' && !canAddFloat(sessionId)) {
      notifyMaxFloats()
      setSideMenuOpen(false)
      return
    }
    const quote = takeQuote()
    if (quote) openNewSide(sessionId, { home, passage: quote })
  }

  const askAsideAppend = () => {
    if (!passage || !appendTargetId) return
    if (!canPickSide(sessionId, appendTargetId)) {
      notifyMaxFloats()
      setSideMenuOpen(false)
      return
    }
    const quote = takeQuote()
    if (quote) appendPassageToSide(sessionId, appendTargetId, quote)
  }

  const bringToMain = () => {
    const quote = takeQuote()
    if (quote) bringBack(sessionId, quote.text, 'passage', sideChat?.place ?? 'float')
  }

  const quoteToComposer = () => {
    const quote = takeQuote()
    if (quote) emitAppEvent({ kind: 'quote-into-composer', sessionId, paneId, quote })
  }

  const startWriting = () => {
    if (!passage) return
    if (answerFor.current !== passage.text) setAnswer('')
    answerFor.current = passage.text
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    writingRef.current = true
    setWriting(true)
  }

  // The box hands the focus back to the control that had it, or else to the composer, where the
  // comment waits to be sent: selecting with the mouse leaves the focus on the thread's scroll
  // area. A focus the user moved elsewhere stays there, and the Reply button alone never took it.
  const returnFocus = () => {
    const back = opener.current
    opener.current = null
    const at = document.activeElement
    if (!back || (at && at !== document.body && !box.current?.contains(at))) return false
    const page = back === document.body || back.contains(viewport.current)
    if (back.isConnected && !page) return back
    emitAppEvent({ kind: 'focus-composer', sessionId, paneId })
    return false
  }

  // A selection settles when the pointer is released or a key is, and goes with any change of it.
  useEffect(() => {
    const root = content.current
    if (!root) return
    let frame = 0
    const apply = (fromFrame: boolean) => {
      if (writingRef.current || sideMenuOpenRef.current) return
      const found = readSelection(root, viewport.current)
      if (!found) {
        passageRef.current = null
        setPassage(null)
        setOpen(false)
        return
      }
      if (found.selected === dismissed.current) return
      if (
        fromFrame &&
        passageRef.current?.selected === found.selected &&
        passageRef.current.entryId === found.entryId
      ) {
        return
      }
      // Update passageRef synchronously so a late selectionchange for this same selection sees the
      // new text before React's passive effects run and does not close the popover.
      passageRef.current = found
      setPassage(found)
      setOpen(true)
    }
    const settle = (event: Event) => {
      if (event.target instanceof Node && box.current?.contains(event.target)) return
      if (event.target instanceof Element && event.target.closest('[data-overlay-layer]')) return
      // Typing in the composer fires document keyup on every keystroke; skip DOM selection scans
      // and rAF scheduling when no thread passage is open and there is no active thread selection.
      if (event.type === 'keyup' && !passageRef.current) {
        const selection = window.getSelection()
        if (!selection || selection.isCollapsed || !root.contains(selection.anchorNode)) return
      }
      cancelAnimationFrame(frame)
      apply(false)
      // Re-check on the next frame for interactions where selection settles right after pointerup
      // (such as mouseup collapsing a click inside an existing selection).
      frame = requestAnimationFrame(() => {
        frame = 0
        apply(true)
      })
    }
    const changed = () => {
      if (writingRef.current || sideMenuOpenRef.current) return
      const selection = window.getSelection()
      const text = selection && !selection.isCollapsed ? selection.toString().trim() : ''
      if (text !== dismissed.current) dismissed.current = ''
      // A multi-click can expand the selection after pointerup. Let the pending frame update
      // the passage or close on collapse without hiding the popover between reads.
      if (frame !== 0) return
      if (passageRef.current && text !== passageRef.current.selected) {
        passageRef.current = null
        setOpen(false)
      }
    }
    // The button never takes focus, so the popover's own Esc handling does not see the key.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || writingRef.current || sideMenuOpenRef.current) return
      cancelAnimationFrame(frame)
      frame = 0
      const selection = window.getSelection()
      dismissed.current =
        selection && root.contains(selection.anchorNode) ? selection.toString().trim() : ''
      setOpen(false)
    }
    document.addEventListener('pointerup', settle)
    document.addEventListener('dblclick', settle)
    document.addEventListener('keyup', settle)
    document.addEventListener('keydown', escape)
    document.addEventListener('selectionchange', changed)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('pointerup', settle)
      document.removeEventListener('dblclick', settle)
      document.removeEventListener('keyup', settle)
      document.removeEventListener('keydown', escape)
      document.removeEventListener('selectionchange', changed)
    }
  }, [content, viewport])

  useEffect(() => {
    if ((!writing && !sideMenuOpen) || !passage) return
    if (typeof Highlight !== 'function' || !('highlights' in CSS)) return
    CSS.highlights.set(HIGHLIGHT, new Highlight(passage.range))
    return () => {
      CSS.highlights.delete(HIGHLIGHT)
    }
  }, [writing, sideMenuOpen, passage])

  // Out of the thread's view the box hides, with what was typed in it kept.
  useEffect(() => {
    const scroller = viewport.current
    if (!passage || !scroller) return
    const check = () => {
      const bounds = scroller.getBoundingClientRect()
      const rect = rectOf(passage)
      setVisible(rect.bottom > bounds.top && rect.top < bounds.bottom)
    }
    check()
    scroller.addEventListener('scroll', check, { passive: true })
    return () => scroller.removeEventListener('scroll', check)
  }, [passage, viewport])

  const anchor = useMemo(
    () =>
      passage && {
        getBoundingClientRect: () => anchorRectOf(passage),
        contextElement: passage.source,
      },
    [passage],
  )

  /** Adds the comment to the composer's, and with `now` sends them with its text at once. */
  const add = (now: boolean) => {
    const comment = answer.trim()
    if (!passage || !comment) return
    addComment(sessionId, {
      id: randomId(),
      entryId: passage.entryId,
      passage: passage.text,
      ...passage.place(),
      comment,
    })
    answerFor.current = ''
    window.getSelection()?.removeAllRanges()
    close()
    if (now) emitAppEvent({ kind: 'send-composer', sessionId, paneId })
  }

  // The send key adds; with Mod, and with Shift too when Mod+Enter is the send key, it also sends.
  const addKey = sendKey === 'enter' ? 'Enter' : 'Mod+Enter'
  const sendKeys = sendKey === 'enter' ? 'Mod+Enter' : 'Mod+Shift+Enter'
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
    const now =
      sendKey === 'enter' ? isMod(event) && !event.shiftKey : isMod(event) && event.shiftKey
    const adds =
      sendKey === 'enter' ? !event.shiftKey && !isMod(event) : isMod(event) && !event.shiftKey
    if (!now && !adds) return
    event.preventDefault()
    add(now)
  }

  return (
    <Popover
      open={open && (writing || visible) && (commenting || sideOn || actions.length > 0)}
      onOpenChange={(next, details) => {
        if (next) return
        // A click elsewhere must not lose what was typed, and Esc keeps it for the same passage.
        const away = details.reason === 'outside-press' || details.reason === 'focus-out'
        if (sideMenuOpenRef.current && away) {
          details.cancel()
          return
        }
        if (writing && answer.trim() && away) {
          details.cancel()
          return
        }
        if (!writing && details.reason === 'outside-press') {
          dismissOutsidePress(details.event)
        }
        close(writing && details.reason === 'escape-key')
      }}
    >
      <PopoverContent
        ref={box}
        anchor={anchor}
        side="top"
        align="center"
        sideOffset={6}
        collisionPadding={8}
        initialFocus={false}
        finalFocus={returnFocus}
        className={cn(
          writing ? 'w-80 gap-2 p-3' : 'ks-reply-pop w-auto',
          writing && !visible && 'invisible',
        )}
      >
        {writing && passage ? (
          <>
            <blockquote
              aria-label={t('reply.quote')}
              className="line-clamp-2 border-l-2 border-strong pl-2.5 text-small text-secondary"
            >
              {passage.text}
            </blockquote>
            <div className="flex items-end gap-2">
              <Textarea
                autoFocus
                rows={1}
                value={answer}
                placeholder={t('reply.placeholder', { agent: agentName })}
                aria-label={t('reply.placeholder', { agent: agentName })}
                onChange={(event) => setAnswer(event.target.value)}
                onKeyDown={onKeyDown}
                className="max-h-32 min-h-8 flex-1 resize-none border-transparent bg-transparent px-0 py-1.5 shadow-none hover:border-transparent focus-visible:border-transparent focus-visible:shadow-none"
              />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="sm"
                      disabled={!answer.trim()}
                      onClick={() => add(false)}
                      className="shrink-0"
                    />
                  }
                >
                  {t('reply.add')}
                </TooltipTrigger>
                <TooltipContent>
                  {t('reply.addKeys', {
                    add: formatShortcut(addKey),
                    send: formatShortcut(sendKeys),
                  })}
                </TooltipContent>
              </Tooltip>
            </div>
          </>
        ) : (
          <div className="ks-reply-pills">
            {commenting && (
              <>
                <Button
                  variant="ghost"
                  className="ks-reply-pill"
                  // The click must not take focus, which would drop the selection it quotes.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={quoteToComposer}
                >
                  {t('reply.quoteButton')}
                </Button>
                <Button
                  variant="ghost"
                  className="ks-reply-pill"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={startWriting}
                >
                  {t('reply.button')}
                </Button>
              </>
            )}
            {sideOn && (
              <>
                <Button
                  variant="ghost"
                  className="ks-reply-pill"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={askAside}
                >
                  {t('reply.side')}
                </Button>
                <DropdownMenu
                  open={sideMenuOpen}
                  onOpenChange={(next) => {
                    sideMenuOpenRef.current = next
                    setSideMenuOpen(next)
                  }}
                >
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        className="ks-reply-pill ks-reply-pill--more"
                        aria-label={t('side.chooseSidePlace')}
                        onMouseDown={(event) => event.preventDefault()}
                      />
                    }
                  >
                    <Glyph icon={ArrowDown01Icon} size={12} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" side="bottom" sideOffset={6} className="w-56">
                    <DropdownMenuItem onClick={() => askAsideIn('float')}>
                      <MenuGlyph icon={PictureInPictureOnIcon} />
                      {t('side.openAsNewFloat')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => askAsideIn('panel')}>
                      <MenuGlyph icon={SidebarRightIcon} />
                      {t('side.openInPanel')}
                    </DropdownMenuItem>
                    {appendTargetId && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onClick={askAsideAppend}>
                          <MenuGlyph icon={Chatting01Icon} />
                          <span className="truncate">
                            {t('side.addToCurrent', {
                              name: sideName(appendTargetSummary),
                            })}
                          </span>
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            )}
            {inSide && (
              <Button
                variant="ghost"
                className="ks-reply-pill"
                onMouseDown={(event) => event.preventDefault()}
                onClick={bringToMain}
              >
                {t('side.bringBack')}
              </Button>
            )}
            <SlotButtons bar="selection" actions={actions} />
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
