// Lightweight session-scoped Prompt Stash tray components:
// - `StashTraySection`: flat neutral gray collapsed row + upward-expanding pure git-stash list card
//   (no search/create/edit bloat, no auto-send, visually distinct from white stacked QueueStack).
//   Mounted inside `ComposerTray` on Session pages and inside `PromptStashTray` on NewSession/Bot.
// - `PromptStashTray`: standalone `.ks-tray` host for NewSession & Bot composers; renders nothing
//   (0 px) when the active scope has 0 stashed entries.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import {
  Archive02Icon,
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  ArrowUp01Icon,
  AtIcon,
  Attachment01Icon,
  Cancel01Icon,
  Comment01Icon,
  Copy01Icon,
  CursorRectangleSelection01Icon,
  QuoteDownIcon,
  StackStarIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isLongStashedPrompt, PROMPT_STASH_SHORTCUT } from '@shared/prompt-stash'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useToastFloor } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { usePane } from '@renderer/features/split/pane-context'
import { eventOriginTarget } from '@renderer/lib/affect-popover'
import { copyOrTell } from '@renderer/lib/clipboard'
import { mediumAgo } from '@renderer/lib/format'
import { formatShortcut } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useBackLayer } from '@renderer/stores/back-layers'
import {
  countStashedMentions,
  formatStashedPromptFullText,
  formatStashedPromptPreview,
  type StashedPrompt,
} from '@renderer/stores/prompt-stash'
import { browserAnnotationLabel } from './browser-annotations'
import { rowGlide } from '@renderer/lib/row-glide'
import { glideTrayRows } from '../tray-glide'
import { useBoxText, type StashDraft } from './use-prompt-box'

const glideStash = rowGlide('.ks-stash-item')

const COPY_FEEDBACK_MS = 1_500
const MIN_LIST_HEIGHT = 112
const DEFAULT_MAX_LIST_HEIGHT = 268

interface StashMetaTag {
  key: string
  icon: IconSvgElement
  label: string
  title?: string
}

type Translate = ReturnType<typeof useTranslation<'composer'>>['t']

function entryFallbackLabel(entry: StashedPrompt, t: Translate): string {
  if (entry.attachments.length > 0) {
    return t('stash.attachmentsOnly', { count: entry.attachments.length })
  }
  if (entry.artifacts.length > 0) {
    return t('stash.artifactsOnly', { count: entry.artifacts.length })
  }
  if ((entry.comments?.length ?? 0) > 0) {
    return t('stash.commentsOnly', { count: entry.comments!.length })
  }
  return t('stash.elementsOnly', { count: entry.browserAnnotations.length })
}

function entryTags(entry: StashedPrompt, t: Translate): StashMetaTag[] {
  const tags: StashMetaTag[] = []
  const mentions = countStashedMentions(entry)
  if (mentions > 0) {
    tags.push({
      key: 'mentions',
      icon: AtIcon,
      label: t('stash.tagMentions', { count: mentions }),
    })
  }
  if (entry.attachments.length > 0) {
    tags.push({
      key: 'attachments',
      icon: Attachment01Icon,
      label: t('stash.tagAttachments', { count: entry.attachments.length }),
      title: entry.attachments.map((item) => item.attachment.name).join(', '),
    })
  }
  if (entry.quotes.length > 0) {
    tags.push({
      key: 'quotes',
      icon: QuoteDownIcon,
      label: t('stash.tagQuotes', { count: entry.quotes.length }),
    })
  }
  if ((entry.comments?.length ?? 0) > 0) {
    tags.push({
      key: 'comments',
      icon: Comment01Icon,
      label: t('stash.tagComments', { count: entry.comments!.length }),
    })
  }
  if (entry.artifacts.length > 0) {
    tags.push({
      key: 'artifacts',
      icon: StackStarIcon,
      label: t('stash.tagArtifacts', { count: entry.artifacts.length }),
      title: entry.artifacts.map((item) => item.title).join(', '),
    })
  }
  if (entry.browserAnnotations.length > 0) {
    tags.push({
      key: 'elements',
      icon: CursorRectangleSelection01Icon,
      label: t('stash.tagElements', { count: entry.browserAnnotations.length }),
      title: entry.browserAnnotations.map((item) => browserAnnotationLabel(item)).join(', '),
    })
  }
  return tags
}

export interface StashTraySectionProps {
  items: readonly StashedPrompt[]
  draft: StashDraft
  disabled?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onRestore: (id: string) => void
  onRemove: (id: string) => void
  onClearAll: () => void
  maxListHeight?: number | null
}

/**
 * The Prompt Stash row & upward-expanding list section inside `.ks-tray__stack`.
 * Renders nothing (`null`) at rest when empty so idle composers pay 0 px overhead,
 * and shows a lightweight empty-state guide when explicitly opened with 0 entries.
 */
export function StashTraySection({
  items,
  draft,
  disabled = false,
  open,
  onOpenChange,
  onRestore,
  onRemove,
  onClearAll,
  maxListHeight = null,
}: StashTraySectionProps) {
  const { t } = useTranslation(['composer', 'common'])
  const phone = usePhoneWindow()
  const hasDraft = useBoxText(draft, draft.holds)
  const n = items.length
  const root = useRef<HTMLDivElement>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  if (confirmClear && (!open || n < 2)) setConfirmClear(false)

  useLayoutEffect(
    () => () => {
      if (root.current?.contains(document.activeElement)) {
        emitAppEvent({ kind: 'focus-composer' })
      }
    },
    [],
  )

  if (n === 0) {
    if (!open) return null
    const shortcut = formatShortcut(PROMPT_STASH_SHORTCUT)
    return (
      <div
        ref={root}
        className="ks-tray__section"
        data-section="stash"
        role="region"
        aria-label={t('stash.emptyHeader')}
      >
        <div className="ks-row ks-row--head">
          <span className="ks-row__mark" aria-hidden>
            <Glyph icon={Archive02Icon} size={15} />
          </span>
          <span className="ks-row__text">
            <b>{t('stash.emptyHeader')}</b>
            <i aria-hidden>·</i>
            <span className="ks-row__sub">{t('stash.emptySub')}</span>
          </span>
          <div className="ks-row__end">
            <button
              type="button"
              className="ks-more"
              aria-expanded
              data-tray-collapse=""
              onClick={() => onOpenChange(false)}
            >
              <span>{t('stash.hide')}</span>
              <Glyph icon={ArrowDown01Icon} size={12} />
            </button>
          </div>
        </div>
        <div className="ks-qlist ks-stash-empty">
          <p className="ks-stash-empty__text">
            {phone ? t('stash.emptyBodyTouch') : t('stash.emptyBody', { shortcut })}
          </p>
        </div>
      </div>
    )
  }

  const first = items[0]!
  const restoreLabel = hasDraft ? t('stash.swapRestore') : t('stash.restore')

  if (!open) {
    const preview = formatStashedPromptPreview(first)
    const fallback = entryFallbackLabel(first, t)
    const firstTags = entryTags(first, t)
    const metaHint = firstTags.map((tag) => tag.label).join(' · ')
    const rowTitle = [preview || fallback, metaHint].filter(Boolean).join(' · ')

    const openFromRow = (event: MouseEvent) => {
      if ((event.target as Element).closest('button, a')) return
      onOpenChange(true)
    }
    const openFromKey = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      onOpenChange(true)
    }

    if (n === 1) {
      return (
        <div
          ref={root}
          className="ks-tray__section"
          data-section="stash"
          role="region"
          aria-label={t('stash.regionLabel', { count: n })}
        >
          <div
            className="ks-row ks-row--stash"
            tabIndex={0}
            aria-expanded={false}
            onClick={openFromRow}
            onKeyDown={openFromKey}
          >
            <span className="ks-row__mark" aria-hidden>
              <Glyph icon={Archive02Icon} size={15} />
            </span>
            <span className="ks-row__text" title={rowTitle}>
              <b>{t('stash.rowLabel')}</b>
              <i aria-hidden>·</i>
              <span>{preview || fallback}</span>
              {metaHint && (
                <>
                  <i aria-hidden>·</i>
                  <span className="ks-row__sub">{metaHint}</span>
                </>
              )}
            </span>
            <div className="ks-row__end">
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--primary"
                disabled={disabled}
                onClick={(event) => {
                  event.stopPropagation()
                  onRestore(first.id)
                }}
              >
                <Glyph icon={ArrowTurnBackwardIcon} size={12} />
                <span>{restoreLabel}</span>
              </button>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      className="ks-ibtn ks-ibtn--danger"
                      aria-label={t('stash.delete')}
                      onClick={(event) => {
                        event.stopPropagation()
                        onRemove(first.id)
                      }}
                    />
                  }
                >
                  <Glyph icon={Cancel01Icon} size={13} />
                </TooltipTrigger>
                <TooltipContent>{t('stash.delete')}</TooltipContent>
              </Tooltip>
            </div>
          </div>
        </div>
      )
    }

    return (
      <div
        ref={root}
        className="ks-tray__section"
        data-section="stash"
        role="region"
        aria-label={t('stash.regionLabel', { count: n })}
      >
        <div
          className="ks-row ks-row--stash"
          tabIndex={0}
          aria-expanded={false}
          onClick={openFromRow}
          onKeyDown={openFromKey}
        >
          <span className="ks-row__mark" aria-hidden>
            <Glyph icon={Archive02Icon} size={15} />
          </span>
          <span className="ks-row__text" title={rowTitle}>
            <b>{t('stash.rowLabel')}</b>
            <span className="ks-row__count">{n}</span>
            <i aria-hidden>·</i>
            <span className="ks-row__sub">{preview || fallback}</span>
          </span>
          <div className="ks-row__end">
            <button
              type="button"
              className="ks-tray-btn ks-tray-btn--primary ks-stash-hover-act"
              disabled={disabled}
              onClick={(event) => {
                event.stopPropagation()
                onRestore(first.id)
              }}
            >
              <Glyph icon={ArrowTurnBackwardIcon} size={12} />
              <span>{t('stash.restoreLatest')}</span>
            </button>
            <button
              type="button"
              className="ks-more"
              aria-expanded={false}
              onClick={(event) => {
                event.stopPropagation()
                onOpenChange(true)
              }}
            >
              <span>{t('stash.expand')}</span>
              <Glyph icon={ArrowUp01Icon} size={12} />
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={root}
      className="ks-tray__section"
      data-section="stash"
      role="region"
      aria-label={t('stash.regionLabel', { count: n })}
    >
      <div className="ks-row ks-row--head">
        {confirmClear ? (
          <>
            <span className="ks-row__mark ks-row__mark--danger" aria-hidden>
              <Glyph icon={Cancel01Icon} size={15} />
            </span>
            <span className="ks-row__text" role="alert">
              <b>{t('stash.clearAllAsk', { count: n })}</b>
              <i aria-hidden>·</i>
              <span className="ks-row__sub">{t('stash.clearAllNote')}</span>
            </span>
            <div className="ks-row__end">
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--ghost"
                data-tray-collapse=""
                data-tray-cancel-confirm=""
                onClick={() => setConfirmClear(false)}
              >
                {t('actions.cancel', { ns: 'common' })}
              </button>
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--danger"
                onClick={() => {
                  setConfirmClear(false)
                  onClearAll()
                }}
              >
                {t('stash.confirmClearAll')}
              </button>
            </div>
          </>
        ) : (
          <>
            <span className="ks-row__mark" aria-hidden>
              <Glyph icon={Archive02Icon} size={15} />
            </span>
            <span className="ks-row__text">
              <b>{t('stash.header', { count: n })}</b>
              <i aria-hidden>·</i>
              <span className="ks-row__sub">{t('stash.headerNote')}</span>
            </span>
            <div className="ks-row__end">
              {n > 1 && (
                <button type="button" className="ks-more" onClick={() => setConfirmClear(true)}>
                  {t('stash.clearAll')}
                </button>
              )}
              <button
                type="button"
                className="ks-more"
                aria-expanded
                data-tray-collapse=""
                onClick={() => onOpenChange(false)}
              >
                <span>{t('stash.hide')}</span>
                <Glyph icon={ArrowDown01Icon} size={12} />
              </button>
            </div>
          </>
        )}
      </div>
      <StashList
        items={items}
        restoreLabel={restoreLabel}
        disabled={disabled}
        maxHeight={maxListHeight}
        onRestore={onRestore}
        onRemove={onRemove}
      />
    </div>
  )
}

function StashList({
  items,
  restoreLabel,
  disabled,
  maxHeight,
  onRestore,
  onRemove,
}: {
  items: readonly StashedPrompt[]
  restoreLabel: string
  disabled: boolean
  maxHeight: number | null
  onRestore: (id: string) => void
  onRemove: (id: string) => void
}) {
  const { t } = useTranslation('composer')
  const now = useNow()
  const scroller = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(0)
  const [fade, setFade] = useState<'top' | 'bottom' | 'both' | undefined>(undefined)
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimer = useRef<number>(0)

  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  const n = items.length
  const focused = Math.min(active, n - 1)
  const limit = maxHeight === null ? DEFAULT_MAX_LIST_HEIGHT : Math.max(MIN_LIST_HEIGHT, maxHeight)

  const measureFade = () => {
    const el = scroller.current
    if (!el) return
    const hasTop = el.scrollTop > 4
    const hasBottom = el.scrollHeight - el.clientHeight - el.scrollTop > 4
    const next = hasTop && hasBottom ? 'both' : hasTop ? 'top' : hasBottom ? 'bottom' : undefined
    setFade((prev) => (prev === next ? prev : next))
  }
  useLayoutEffect(measureFade)
  useLayoutEffect(() => glideStash(scroller.current), [])

  const rows = () =>
    Array.from(scroller.current?.querySelectorAll<HTMLElement>('.ks-stash-item') ?? [])
  const moveTo = (index: number) => {
    const next = Math.max(0, Math.min(n - 1, index))
    setActive(next)
    const el = rows()[next]
    el?.focus({ preventScroll: true })
    el?.scrollIntoView({ block: 'nearest' })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('.ks-stash-item')
    if (!row || row !== event.target) return
    const at = rows().indexOf(row)
    const to =
      event.key === 'ArrowDown'
        ? at + 1
        : event.key === 'ArrowUp'
          ? at - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? n - 1
              : null
    if (to === null) return
    event.preventDefault()
    moveTo(to)
  }

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const copyEntry = (entry: StashedPrompt) => {
    const payload = formatStashedPromptFullText(entry) || entryFallbackLabel(entry, t)
    if (!payload) return
    void copyOrTell(payload, () => {
      setCopiedId(entry.id)
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => {
        setCopiedId((prev) => (prev === entry.id ? null : prev))
      }, COPY_FEEDBACK_MS)
    })
  }

  return (
    <div className="ks-qlist ks-stash-list">
      <div
        ref={scroller}
        className="ks-qlist__in"
        role="list"
        data-fade={fade}
        style={{ maxHeight: limit }}
        onScroll={measureFade}
        onKeyDown={onKeyDown}
      >
        {items.map((entry, index) => {
          const fullText = formatStashedPromptFullText(entry)
          const fallback = entryFallbackLabel(entry, t)
          const tags = entryTags(entry, t)
          const expandable = isLongStashedPrompt(fullText)
          const expanded = expandedIds.has(entry.id)
          const copied = copiedId === entry.id
          return (
            <div
              key={entry.id}
              className="ks-stash-item"
              role="listitem"
              tabIndex={index === focused ? 0 : -1}
              onFocus={() => setActive(index)}
            >
              <div className="ks-stash-item__body">
                {expandable ? (
                  <button
                    type="button"
                    dir="auto"
                    aria-expanded={expanded}
                    data-expanded={expanded ? '' : undefined}
                    className="ks-stash-item__text ks-stash-item__text--expandable"
                    onClick={() => toggleExpand(entry.id)}
                  >
                    {fullText}
                  </button>
                ) : (
                  <div
                    dir="auto"
                    className={
                      fullText
                        ? 'ks-stash-item__text'
                        : 'ks-stash-item__text ks-stash-item__text--fallback'
                    }
                  >
                    {fullText || fallback}
                  </div>
                )}
                <div className="ks-stash-item__meta">
                  <span className="ks-stash-time">{mediumAgo(entry.createdAt, now)}</span>
                  {tags.map((tag) => (
                    <span key={tag.key} className="ks-qtag" title={tag.title}>
                      <Glyph icon={tag.icon} size={11} />
                      <span>{tag.label}</span>
                    </span>
                  ))}
                </div>
              </div>
              <div className="ks-stash-item__acts">
                <div className="ks-stash-item__sec">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          className="ks-ibtn"
                          aria-label={copied ? t('stash.copied') : t('stash.copy')}
                          onClick={() => copyEntry(entry)}
                        />
                      }
                    >
                      <Glyph icon={copied ? Tick02Icon : Copy01Icon} size={13} />
                    </TooltipTrigger>
                    <TooltipContent>{copied ? t('stash.copied') : t('stash.copy')}</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          className="ks-ibtn ks-ibtn--danger"
                          aria-label={t('stash.delete')}
                          onClick={() => onRemove(entry.id)}
                        />
                      }
                    >
                      <Glyph icon={Cancel01Icon} size={13} />
                    </TooltipTrigger>
                    <TooltipContent>{t('stash.delete')}</TooltipContent>
                  </Tooltip>
                </div>
                <button
                  type="button"
                  className="ks-tray-btn ks-tray-btn--primary"
                  disabled={disabled}
                  onClick={() => onRestore(entry.id)}
                >
                  <Glyph icon={ArrowTurnBackwardIcon} size={12} />
                  <span>{restoreLabel}</span>
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export interface PromptStashTrayProps {
  scopeKey: string
  items: readonly StashedPrompt[]
  draft: StashDraft
  disabled?: boolean
  onRestore: (id: string) => void
  onRemove: (id: string) => void
  onClearAll: () => void
}

/**
 * Standalone upward-expanding `.ks-tray` for composers without `ComposerTray` (NewSession and Bot).
 * Renders `null` (0 px) at rest whenever the current scope has 0 stashed entries, while staying
 * mounted to answer explicit toggle/open events with an empty-state guide.
 */
export function PromptStashTray({
  scopeKey,
  items,
  draft,
  disabled = false,
  onRestore,
  onRemove,
  onClearAll,
}: PromptStashTrayProps) {
  const pane = usePane()
  const focused = pane?.focused ?? true
  const paneId = pane?.paneId ?? null
  const root = useRef<HTMLDivElement>(null)
  const stack = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [restHeight, setRestHeight] = useState<number | null>(null)
  const [listMax, setListMax] = useState<number | null>(null)
  const [prevScope, setPrevScope] = useState(scopeKey)
  const hasItems = items.length > 0
  const [prevHasItems, setPrevHasItems] = useState(hasItems)

  if (prevScope !== scopeKey) {
    setPrevScope(scopeKey)
    setPrevHasItems(hasItems)
    if (open) {
      setOpen(false)
      setRestHeight(null)
    }
  } else if (prevHasItems !== hasItems) {
    setPrevHasItems(hasItems)
    // Deleting or clearing the last stashed entry while open collapses the tray cleanly.
    if (!hasItems && open) {
      setOpen(false)
      setRestHeight(null)
    }
  }

  useToastFloor('tray', stack, open && focused)

  const close = useCallback(() => {
    const refocus = root.current?.contains(document.activeElement) ?? false
    setOpen(false)
    setRestHeight(null)
    if (refocus) emitAppEvent({ kind: 'focus-composer' })
  }, [])

  const show = useCallback(() => {
    if (!open) setRestHeight(stack.current?.offsetHeight ?? 0)
    setOpen(true)
  }, [open])

  const onOpenChange = useCallback(
    (next: boolean) => {
      if (next) show()
      else close()
    },
    [show, close],
  )

  useBackLayer(open, close)
  useLayoutEffect(() => glideTrayRows(stack.current), [hasItems, open])

  // Listen for targeted Alt+Shift+S / button toggle or restore-close events scoped to this composer/pane.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'stash-tray') return
        if (event.scopeKey !== scopeKey) return
        if (event.paneId !== null && event.paneId !== paneId) return
        if (event.action === 'close') {
          setOpen(false)
          setRestHeight(null)
        } else if (event.action === 'open') {
          show()
        } else if (event.action === 'toggle') {
          if (open) close()
          else show()
        }
      }),
    [scopeKey, paneId, open, show, close],
  )

  useEffect(() => {
    if (!open) return
    stack.current
      ?.querySelector<HTMLElement>('[data-tray-collapse]')
      ?.focus({ preventScroll: true })
    const onPointerDown = (event: PointerEvent) => {
      const origin = eventOriginTarget(event)
      const target = origin instanceof Element ? origin : (event.target as Element | null)
      const sameComposerTrigger = target?.closest('[data-kettu-slot="composer-stash-trigger"]')
      if (
        target &&
        (root.current?.contains(target) ||
          target.closest('.kettu-toasts, [data-kettu-top-layer="toast"]') ||
          (sameComposerTrigger != null &&
            sameComposerTrigger.closest('[data-composer]') ===
              root.current?.closest('[data-composer]')))
      ) {
        return
      }
      setOpen(false)
      setRestHeight(null)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      const cancelConfirm = stack.current?.querySelector<HTMLButtonElement>(
        '[data-tray-cancel-confirm]',
      )
      if (cancelConfirm) {
        cancelConfirm.click()
        return
      }
      setOpen(false)
      setRestHeight(null)
      emitAppEvent({ kind: 'focus-composer' })
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  // Cap expanded tray height within half of the available stage area.
  useLayoutEffect(() => {
    if (!open || restHeight === null) return
    const el = root.current
    const area = el?.closest('.ks-session-stage, .kbp-chat__body, .ui-as-start')
    const body = el?.closest('.ui-ccc__body')
    if (!el || !body) return
    const measure = () => {
      const list = stack.current?.querySelector('.ks-qlist__in')
      if (!stack.current || !list) return
      const below = body.getBoundingClientRect().height - restHeight
      const around = stack.current.offsetHeight - list.getBoundingClientRect().height
      const height = area?.clientHeight ?? window.innerHeight
      const max = Math.floor(height / 2 - below - around)
      setListMax((prev) => (prev === max ? prev : max))
    }
    measure()
    const target = area ?? document.documentElement
    const resizeDefer = createShellResizeDeferrer(el, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(target)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [open, restHeight])

  if (!hasItems && !open) return null

  return (
    <div
      ref={root}
      data-kettu-slot="composer-tray"
      className="ks-tray"
      data-open={open ? '' : undefined}
      data-empty-rest={open && restHeight === 0 ? '' : undefined}
      style={
        open && restHeight !== null ? ({ height: restHeight } satisfies CSSProperties) : undefined
      }
    >
      <div ref={stack} className="ks-tray__stack">
        <StashTraySection
          items={items}
          draft={draft}
          disabled={disabled}
          open={open}
          onOpenChange={onOpenChange}
          onRestore={onRestore}
          onRemove={onRemove}
          onClearAll={onClearAll}
          maxListHeight={open ? listMax : null}
        />
      </div>
    </div>
  )
}
