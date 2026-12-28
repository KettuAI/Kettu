// The Prompt Stash in a composer's toolbar, left of the model picker: a button that stashes the
// draft while the box holds one, and the stash itself, whose menu stands just above the input.
// Pointing at a stashed draft previews it in the empty box; choosing it puts it there to go on
// writing, or swaps it with what the box holds. Nothing here sends a message.

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import {
  Archive02Icon,
  ArchiveArrowDownIcon,
  ArrowTurnBackwardIcon,
  Attachment01Icon,
  Cancel01Icon,
  Delete02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PROMPT_STASH_SHORTCUT } from '@shared/prompt-stash'
import { toAriaKeyShortcuts } from '@shared/shortcuts'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { prefersReducedMotionDom } from '@renderer/components/control/motion'
import { Trans } from '@renderer/components/trans'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { usePane } from '@renderer/features/split/pane-context'
import { formatShortcut, menuCollisionPadding, platform } from '@renderer/lib/platform'
import {
  formatStashedPromptFullText,
  formatStashedPromptPreview,
  type StashedPrompt,
} from '@renderer/stores/prompt-stash'
import { setStashPreview } from './stash-preview'
import { undoStashRemoval, useStashUndoStore, type StashUndo } from './stash-undo'
import { useBoxText, type StashDraft } from './use-prompt-box'

type Translate = ReturnType<typeof useTranslation<'composer'>>['t']

/** Above the input, never over it: the box shows the preview and what a swap would put away. */
const COLLISION_AVOIDANCE = { side: 'none', align: 'shift', fallbackAxisSide: 'none' } as const
const MENU_GAP = 6
/** An entry added this recently was stashed just now, not brought back or read from storage. */
const JUST_STASHED_MS = 1_000

const focusComposer = () => emitAppEvent({ kind: 'focus-composer' })

/** What an entry holds beside its text, each kind counted. */
function heldParts(entry: StashedPrompt, t: Translate): string[] {
  const comments = entry.comments?.length ?? 0
  return [
    entry.attachments.length > 0 && t('stash.attachments', { count: entry.attachments.length }),
    entry.artifacts.length > 0 && t('stash.artifacts', { count: entry.artifacts.length }),
    entry.browserAnnotations.length > 0 &&
      t('stash.elements', { count: entry.browserAnnotations.length }),
    comments > 0 && t('stash.comments', { count: comments }),
  ].filter((part) => part !== false)
}

function heldCount(entry: StashedPrompt): number {
  return (
    entry.attachments.length +
    entry.artifacts.length +
    entry.browserAnnotations.length +
    (entry.comments?.length ?? 0)
  )
}

/** Shows a draft just stashed going from the box into its button. */
function flyIntoStash(button: HTMLElement, text: string): void {
  const composer = button.closest<HTMLElement>('[data-composer]')
  const line = composer?.querySelector<HTMLElement>('.cm-content')
  if (!composer || !line || !text || prefersReducedMotionDom()) return
  const from = line.getBoundingClientRect()
  const to = button.getBoundingClientRect()
  const within = composer.getBoundingClientRect()
  const ghost = document.createElement('div')
  ghost.className = 'ks-stash-fly'
  ghost.setAttribute('aria-hidden', 'true')
  ghost.textContent = text
  ghost.style.left = `${from.left - within.left}px`
  ghost.style.top = `${from.top - within.top}px`
  ghost.style.maxWidth = `${from.width * 0.8}px`
  composer.append(ghost)
  const scale = Math.min(0.5, (to.width * 2) / Math.max(1, ghost.offsetWidth))
  const x = to.left - from.left + 6
  const y = to.top - from.top
  const flight = ghost.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0.7, offset: 0.6 },
      { opacity: 0, transform: `translate(${x}px, ${y}px) scale(${scale})` },
    ],
    { duration: 280, easing: 'cubic-bezier(0.5, 0, 0.2, 1)' },
  )
  const land = () => ghost.remove()
  flight.onfinish = land
  flight.oncancel = land
  button
    .querySelector('svg')
    ?.animate(
      [
        { transform: 'none' },
        { transform: 'translateY(2px) scale(0.88)', offset: 0.35 },
        { transform: 'none' },
      ],
      { delay: 180, duration: 340, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    )
}

export interface PromptStashControlProps {
  scopeKey: string
  items: readonly StashedPrompt[]
  draft: StashDraft
  disabled: boolean
  onStash: () => void
  onRestore: (id: string) => void
  onRemove: (id: string) => void
  onClearAll: () => void
}

export const PromptStashControl = memo(function PromptStashControl({
  scopeKey,
  items,
  draft,
  disabled,
  onStash,
  onRestore,
  onRemove,
  onClearAll,
}: PromptStashControlProps) {
  const { t } = useTranslation('composer')
  const hasDraft = useBoxText(draft, draft.holds)
  const phone = usePhoneWindow()
  const paneId = usePane()?.paneId ?? null
  const undo = useStashUndoStore((s) => s.byScope[scopeKey])
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  // The input's width when the menu opened, which the menu never exceeds.
  const [inputWidth, setInputWidth] = useState(0)
  const [prevScope, setPrevScope] = useState(scopeKey)
  if (prevScope !== scopeKey) {
    setPrevScope(scopeKey)
    if (open) setOpen(false)
  }

  const input = useCallback(() => trigger.current?.closest<HTMLElement>('.ui-ccc__write'), [])
  const show = useCallback(() => {
    setInputWidth(input()?.offsetWidth ?? 0)
    setOpen(true)
  }, [input])
  const close = useCallback(() => {
    setOpen(false)
    focusComposer()
  }, [])

  const restore = useCallback(
    (id: string) => {
      // The focus leaves the row before the row goes, or the popover would take it back for itself.
      close()
      onRestore(id)
    },
    [close, onRestore],
  )

  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'stash-menu' || event.scopeKey !== scopeKey) return
        if (event.paneId !== null && event.paneId !== paneId) return
        if (event.action === 'close') setOpen(false)
        else if (event.action === 'open' || !open) show()
        else close()
      }),
    [scopeKey, paneId, open, show, close],
  )

  const newest = items[0]
  const lastSeen = useRef({ scopeKey, id: newest?.id, count: items.length })
  useEffect(() => {
    const seen = lastSeen.current
    lastSeen.current = { scopeKey, id: newest?.id, count: items.length }
    if (seen.scopeKey !== scopeKey || seen.id === newest?.id || items.length <= seen.count) return
    if (!newest || !trigger.current || Date.now() - newest.createdAt > JUST_STASHED_MS) return
    flyIntoStash(trigger.current, formatStashedPromptPreview(newest))
  }, [scopeKey, items.length, newest])

  // Its right edge stands over the button, and in a narrow input it moves right to stay within.
  const anchor = useCallback(() => {
    const button = trigger.current
    if (!button) return null
    return {
      contextElement: button,
      getBoundingClientRect: () => {
        const at = button.getBoundingClientRect()
        return new DOMRect(at.left, input()?.getBoundingClientRect().top ?? at.top, at.width, 0)
      },
    }
  }, [input])
  const alignOffset = useCallback(
    ({ positioner }: { positioner: { width: number } }) => {
      const right = trigger.current?.getBoundingClientRect().right ?? 0
      const left = input()?.getBoundingClientRect().left ?? 0
      return Math.min(0, right - positioner.width - left)
    },
    [input],
  )

  const shortcut = formatShortcut(PROMPT_STASH_SHORTCUT)
  const ariaShortcut = toAriaKeyShortcuts(PROMPT_STASH_SHORTCUT, platform)
  const count = items.length
  const withShortcut = (key: 'triggerTooltip' | 'triggerBoxTooltip') => (
    <Trans
      t={t}
      i18nKey={`stash.${key}`}
      values={{ shortcut }}
      components={{ shortcut: <span className="opacity-60" /> }}
    />
  )

  return (
    <span className="ks-stash-controls">
      {hasDraft && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="ks-stash-trigger ks-stash-trigger--save focus-ring"
                data-kettu-slot="composer-stash-save"
                aria-label={t('stash.triggerLabel')}
                aria-keyshortcuts={disabled ? undefined : ariaShortcut}
                disabled={disabled}
                onClick={onStash}
              />
            }
          >
            <Glyph icon={ArchiveArrowDownIcon} size={16} />
          </TooltipTrigger>
          <TooltipContent>
            {phone ? t('stash.triggerLabel') : withShortcut('triggerTooltip')}
          </TooltipContent>
        </Tooltip>
      )}
      <Popover
        open={open}
        onOpenChange={(next, details) => {
          if (next) return show()
          setOpen(false)
          // A click elsewhere leaves the focus where it lands.
          if (details.reason === 'escape-key' || details.reason === 'trigger-press') focusComposer()
        }}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <PopoverTrigger
                ref={trigger}
                type="button"
                className="ks-stash-trigger focus-ring"
                data-kettu-slot="composer-stash-trigger"
                data-count={count > 0 ? count : undefined}
                aria-label={
                  count > 0 ? t('stash.regionLabel', { count }) : t('stash.triggerBoxLabel')
                }
                aria-keyshortcuts={hasDraft ? undefined : ariaShortcut}
              />
            }
          >
            <Glyph icon={Archive02Icon} size={16} />
            {count > 0 && (
              <span className="ks-stash-trigger__count" aria-hidden>
                {count}
              </span>
            )}
          </TooltipTrigger>
          <TooltipContent>
            {phone || hasDraft ? t('stash.triggerBoxLabel') : withShortcut('triggerBoxTooltip')}
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          ref={popup}
          side="top"
          align="end"
          sideOffset={MENU_GAP}
          alignOffset={alignOffset}
          anchor={anchor}
          collisionPadding={menuCollisionPadding}
          collisionAvoidance={COLLISION_AVOIDANCE}
          initialFocus={() =>
            // Touch points at nothing yet, so no draft stands out as chosen.
            (phone ? null : popup.current?.querySelector<HTMLElement>('.ks-stash-row__main')) ??
            popup.current
          }
          finalFocus={false}
          aria-label={t('stash.triggerBoxLabel')}
          className="ks-stash-menu block w-max p-1.25"
          data-phone={phone ? '' : undefined}
          style={{ '--stash-input-width': `${inputWidth}px` } as CSSProperties}
        >
          <StashMenu
            scopeKey={scopeKey}
            items={items}
            draft={draft}
            undo={undo}
            swaps={hasDraft}
            disabled={disabled}
            phone={phone}
            onRestore={restore}
            onRemove={onRemove}
            onClearAll={onClearAll}
          />
        </PopoverContent>
      </Popover>
    </span>
  )
})

/** Keeps the menu at the width it opened with while entries leave it. */
function lockWidth(list: HTMLElement | null): void {
  if (list) list.style.minWidth = `${list.offsetWidth}px`
}

/**
 * What the menu holds. One row is current for both the pointer and the keyboard, as in any menu:
 * the one in focus. Its root stays through every change, so the focus rests there before a step
 * removes the element that has it; the popover would otherwise take the focus, a frame later too.
 */
function StashMenu({
  scopeKey,
  items,
  draft,
  undo,
  swaps,
  disabled,
  phone,
  onRestore,
  onRemove,
  onClearAll,
}: Omit<PromptStashControlProps, 'onStash'> & {
  undo: StashUndo | undefined
  /** Whether the box holds something, which taking an entry then puts in its place. */
  swaps: boolean
  phone: boolean
}) {
  const { t } = useTranslation('composer')
  const root = useRef<HTMLDivElement>(null)
  // The row to focus once the list has changed, so the keyboard goes on from the same place.
  const focusNext = useRef<number | null>(null)
  const pointer = useRef({ x: Number.NaN, y: Number.NaN })
  const removing = useRef(false)
  const [focused, setFocused] = useState<string | null>(null)
  const [tabStop, setTabStop] = useState(0)
  const { source } = draft
  const count = items.length
  const last = count - 1
  const current = items.findIndex((entry) => entry.id === focused)

  const rows = () =>
    Array.from(root.current?.querySelectorAll<HTMLElement>('.ks-stash-row__main') ?? [])
  // A menu on its way out no longer takes the focus, which is back in the box by then.
  const holdsFocus = () =>
    root.current?.closest('.ks-stash-menu')?.contains(document.activeElement) ?? false
  const rest = () => root.current?.focus({ preventScroll: true })

  const preview = (entry: StashedPrompt | null) =>
    setStashPreview(
      source,
      entry && !swaps && !phone ? formatStashedPromptFullText(entry).trim() || null : null,
    )
  useEffect(() => () => setStashPreview(source, null), [source])

  useLayoutEffect(() => {
    const at = focusNext.current
    if (at === null) return
    focusNext.current = null
    const list = root.current?.querySelectorAll<HTMLElement>('.ks-stash-row__main')
    const row = list?.[Math.min(at, list.length - 1)]
    const target = row ?? root.current?.querySelector<HTMLElement>('.ks-stash-undo')
    target?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest' })
  }, [items])

  /** Takes a step that changes the list, then focuses the row at `index`. */
  const change = (index: number, step: () => void) => {
    if (holdsFocus()) {
      focusNext.current = index
      rest()
    }
    step()
  }

  const remove = (index: number) => {
    const entry = items[index]
    const row = rows()[index]?.closest<HTMLElement>('.ks-stash-row')
    if (!entry || !row || removing.current) return
    const take = () => change(index, () => onRemove(entry.id))
    if (prefersReducedMotionDom()) return take()
    removing.current = true
    const leave = row.animate(
      [
        { height: `${row.offsetHeight}px`, opacity: 1 },
        { height: '0px', opacity: 0 },
      ],
      { duration: 150, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
    )
    void leave.finished
      .catch(() => {})
      .then(() => {
        removing.current = false
        take()
        // An entry that could not be removed takes its place again.
        leave.cancel()
      })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    const mains = rows()
    const at = mains.indexOf(target)
    if (mains.length === 0 || (at === -1 && target !== event.currentTarget)) return
    if (at !== -1 && (event.key === 'Delete' || event.key === 'Backspace')) {
      event.preventDefault()
      remove(at)
      return
    }
    const to = { ArrowDown: at + 1, ArrowUp: at === -1 ? last : at - 1, Home: 0, End: last }[
      event.key
    ]
    if (to === undefined) return
    event.preventDefault()
    const next = mains[Math.max(0, Math.min(last, to))]
    next?.focus({ preventScroll: true })
    next?.scrollIntoView({ block: 'nearest' })
  }

  // Rows also come and go under a pointer that stands still, which is not someone pointing.
  const onPointer = (event: PointerEvent<HTMLDivElement>) => {
    const { x, y } = pointer.current
    if (event.pointerType !== 'mouse' || (x === event.clientX && y === event.clientY)) return
    pointer.current = { x: event.clientX, y: event.clientY }
    if (removing.current || !holdsFocus()) return
    const row =
      event.type === 'pointerleave' ? null : (event.target as Element).closest('.ks-stash-row')
    if (!row) rest()
    else if (!row.contains(document.activeElement)) {
      row.querySelector<HTMLElement>('.ks-stash-row__main')?.focus({ preventScroll: true })
    }
  }

  const undoButton = undo && (
    <button
      type="button"
      className="ks-stash-end ks-stash-undo"
      onClick={() => change(0, () => undoStashRemoval(scopeKey))}
    >
      <Glyph icon={ArrowTurnBackwardIcon} size={15} />
      <span>{t(undo.kind === 'cleared' ? 'stash.undoClear' : 'stash.undoRemove')}</span>
    </button>
  )

  return (
    <div
      ref={root}
      className="ks-stash-body"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onPointerMove={onPointer}
      onPointerLeave={onPointer}
    >
      {count === 0 ? (
        <div className="ks-stash-empty" data-undo={undo ? '' : undefined}>
          <p>{t('stash.emptyTitle')}</p>
          {undoButton || (
            <p className="ks-stash-empty__hint">
              {phone
                ? t('stash.emptyBodyTouch')
                : t('stash.emptyBody', { shortcut: formatShortcut(PROMPT_STASH_SHORTCUT) })}
            </p>
          )}
        </div>
      ) : (
        <>
          {swaps && <div className="ks-stash-label">{t('stash.swapLabel')}</div>}
          <div ref={lockWidth} className="ks-stash-list" role="list">
            {current !== -1 && (
              <span
                className="ks-stash-fill"
                aria-hidden
                style={{ '--stash-at': current } as CSSProperties}
              />
            )}
            {items.map((entry, index) => (
              <StashRow
                key={entry.id}
                entry={entry}
                tabIndex={index === Math.min(tabStop, last) ? 0 : -1}
                disabled={disabled}
                onFocus={() => {
                  setFocused(entry.id)
                  setTabStop(index)
                  preview(entry)
                }}
                onBlur={() => {
                  setFocused(null)
                  preview(null)
                }}
                onRestore={() => onRestore(entry.id)}
                onRemove={() => remove(index)}
              />
            ))}
          </div>
          {(undoButton || count > 1) && (
            <div className="ks-stash-foot">
              {undoButton || (
                <button
                  type="button"
                  className="ks-stash-end ks-stash-clear"
                  onClick={() => change(0, onClearAll)}
                >
                  <Glyph icon={Delete02Icon} size={15} />
                  <span>{t('stash.clearAll')}</span>
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function StashRow({
  entry,
  tabIndex,
  disabled,
  onFocus,
  onBlur,
  onRestore,
  onRemove,
}: {
  entry: StashedPrompt
  tabIndex: 0 | -1
  disabled: boolean
  onFocus: () => void
  onBlur: () => void
  onRestore: () => void
  onRemove: () => void
}) {
  const { t } = useTranslation('composer')
  const text = formatStashedPromptPreview(entry)
  const held = heldParts(entry, t).join(' · ')
  return (
    <div className="ks-stash-row" role="listitem" onFocus={onFocus} onBlur={onBlur}>
      <button
        type="button"
        className="ks-stash-row__main"
        tabIndex={tabIndex}
        aria-disabled={disabled || undefined}
        data-fallback={text ? undefined : ''}
        onClick={() => {
          if (!disabled) onRestore()
        }}
      >
        <span className="ks-stash-row__text" dir="auto">
          {text || held}
        </span>
      </button>
      <span className="ks-stash-row__end">
        {text && held && (
          <span className="ks-stash-row__held" role="img" aria-label={held} title={held}>
            <Glyph icon={Attachment01Icon} size={13} />
            {heldCount(entry)}
          </span>
        )}
        <button
          type="button"
          className="ks-stash-row__remove"
          tabIndex={tabIndex}
          aria-label={t('stash.delete')}
          title={t('stash.delete')}
          onClick={onRemove}
        >
          <Glyph icon={Cancel01Icon} size={14} />
        </button>
      </span>
    </div>
  )
}
