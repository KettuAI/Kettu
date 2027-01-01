import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { cn } from 'cn'
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxList,
} from '@renderer/components/ui/combobox'
import { InputGroupAddon } from '@renderer/components/ui/input-group'
import { Glyph } from '@renderer/features/shell/glyph'
import { markParts, type OutlineMatch } from './filter'
import type { OutlineRow } from './use-outline'
import { useUiScale } from '@renderer/lib/ui-scale'

// The filter field's height (h-10.5) and the list's top and bottom padding, which the card's
// maximum height leaves for its rows.
const HEAD_HEIGHT = 42
export const CARD_CHROME = HEAD_HEIGHT + 8
// A list never shorter than three rows, however little room the thread leaves.
const LIST_MIN = 3 * 32 + 8

const ROW_CLASS =
  'ks-outline__item relative flex w-full cursor-default gap-2.5 rounded-lg text-left outline-hidden select-none'

export interface CardAnchor {
  getBoundingClientRect: () => DOMRect
}

/**
 * The outline's list as a card with a filter field, which Mod+Shift+J and the outline's keyboard
 * focus open. It lists the same rows as the hover list; choosing one jumps there.
 */
export function OutlineCard(props: Omit<Parameters<typeof CardDialog>[0], 'onOpenChangeComplete'>) {
  const [phase, setPhase] = useState(props.open ? 1 : 0)
  const opened = useRef(false)
  if (props.open && phase === 0) setPhase(1)
  // Let Combobox sync `selectedIndex` in its closed layout pass before flipping `open` true.
  useLayoutEffect(() => {
    opened.current = phase === 2 && (props.open || opened.current)
    if (phase === 0 || opened.current) return
    let active = true
    queueMicrotask(() => active && setPhase(props.open ? 2 : 0))
    return () => {
      active = false
    }
  }, [phase, props.open])
  return phase === 0 ? null : (
    <CardDialog
      {...props}
      open={props.open && phase === 2}
      onOpenChangeComplete={(next) => !next && !props.open && setPhase(0)}
    />
  )
}

function CardDialog({
  open,
  onOpenChange,
  onOpenChangeComplete,
  anchor,
  rows,
  totalTurns,
  matches,
  words,
  query,
  onQueryChange,
  readingId,
  maxHeight,
  rowEnd,
  onChoose,
  onHighlight,
  onRowContextMenu,
  onPointerInside,
  finalFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean, details: { reason?: string; cancel: () => void }) => void
  onOpenChangeComplete?: (open: boolean) => void
  anchor: CardAnchor | null
  rows: readonly OutlineRow[]
  /** Full turn count across loaded and unloaded history, or null when unknown. */
  totalTurns: number | null
  /** The rows the filter kept, or null while it is empty. */
  matches: readonly OutlineMatch[] | null
  words: readonly string[]
  query: string
  onQueryChange: (query: string) => void
  readingId: string | null
  maxHeight: number
  rowEnd: (row: OutlineRow, index: number) => ReactNode
  onChoose: (index: number) => void
  onHighlight: (entryId: string | null) => void
  onRowContextMenu: (event: ReactMouseEvent, row: OutlineRow, index: number) => void
  /** Whether the pointer is over the card, so a click elsewhere can close it with a row's menu. */
  onPointerInside: (inside: boolean) => void
  finalFocus: () => HTMLElement | boolean
}) {
  const scale = useUiScale()
  const { t } = useTranslation('session')
  const ids = useMemo(() => rows.map((row) => row.entryId), [rows])
  const indexOf = useMemo(() => new Map(ids.map((id, i) => [id, i])), [ids])
  const shown = useMemo(
    () => (matches ? matches.map((match) => ids[match.index]!) : ids),
    [matches, ids],
  )
  const snippets = useMemo(
    () => new Map(matches?.map((match) => [ids[match.index]!, match.snippet])),
    [matches, ids],
  )

  return (
    <Combobox
      items={ids}
      filteredItems={shown}
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      inputValue={query}
      onInputValueChange={(value: string, details) => {
        // Choosing a row or closing the card leaves the filter as the user typed it.
        if (details.reason === 'input-change' || details.reason === 'input-clear') {
          onQueryChange(value)
        }
      }}
      value={readingId}
      onValueChange={(id: string | null, details) => {
        // The card stays until the thread has reached the message, which may load first.
        details.cancel()
        const index = id === null ? undefined : indexOf.get(id)
        if (index !== undefined) onChoose(index)
      }}
      itemToStringLabel={(id: string) => rows[indexOf.get(id) ?? -1]?.label ?? ''}
      onItemHighlighted={(id: string | undefined) => onHighlight(id ?? null)}
      autoHighlight
    >
      <ComboboxContent
        anchor={anchor}
        side="right"
        align="start"
        sideOffset={4}
        data-outline-card=""
        finalFocus={finalFocus}
        onPointerEnter={() => onPointerInside(true)}
        onPointerLeave={() => onPointerInside(false)}
        className="flex w-70 flex-col"
      >
        <ComboboxInput
          showTrigger={false}
          placeholder={t('thread.outline.filter')}
          aria-label={t('thread.outline.filter')}
          spellCheck={false}
          className="h-10.5! px-2"
        >
          <InputGroupAddon>
            <Glyph icon={Search01Icon} size={14} />
          </InputGroupAddon>
          {(matches !== null || totalTurns !== null) && (
            <InputGroupAddon align="inline-end">
              <span className="ks-outline__count" role="status">
                {matches !== null
                  ? t('thread.outline.filterCount', {
                      matched: matches.length,
                      total: rows.length,
                    })
                  : t('thread.outline.totalTurns', { count: totalTurns! })}
              </span>
            </InputGroupAddon>
          )}
        </ComboboxInput>
        <div className="relative scroll-fade-y-overlay [--scroll-fade-bg:var(--popover)]">
          <ComboboxList
            className="px-1.5 pt-0.5 pb-1.5 [scroll-timeline:--scroll-fade-y_y]"
            style={{ maxHeight: Math.max(LIST_MIN, maxHeight - CARD_CHROME * scale) }}
            highlight="rounded-lg"
          >
            {(id: string) => {
              const index = indexOf.get(id)!
              const row = rows[index]!
              const snippet = snippets.get(id) ?? null
              const label = row.label || t('thread.outline.noText')
              return (
                <ComboboxPrimitive.Item
                  key={id}
                  value={id}
                  data-reading={id === readingId || undefined}
                  onContextMenu={(event) => onRowContextMenu(event, row, index)}
                  className={cn(
                    ROW_CLASS,
                    snippet === null
                      ? 'h-8 items-center'
                      : 'ks-outline__item--two items-start py-1.5',
                  )}
                >
                  {snippet !== null ? (
                    <span className="ks-outline__lines">
                      <span className="truncate">
                        <Marked text={label} words={words} />
                      </span>
                      <span className="ks-outline__snippet truncate">
                        <Marked text={snippet} words={words} />
                      </span>
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1 truncate">
                      <Marked text={label} words={words} />
                    </span>
                  )}
                  {rowEnd(row, index)}
                </ComboboxPrimitive.Item>
              )
            }}
          </ComboboxList>
        </div>
        <ComboboxEmpty>{t('thread.outline.noMatch', { query: query.trim() })}</ComboboxEmpty>
      </ComboboxContent>
    </Combobox>
  )
}

function Marked({ text, words }: { text: string; words: readonly string[] }) {
  return markParts(text, words).map((part, i) =>
    part.marked ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>,
  )
}
