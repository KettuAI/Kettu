import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CloudIcon,
  GitBranchIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import {
  initialSwitcherActiveId,
  stepSwitcherActiveId,
  type BranchSwitcherModel,
  type MatchSpan,
  type SwitcherCreateRow,
  type SwitcherListRow,
  type SwitcherLocalBranchItem,
  type SwitcherRemoteBranchItem,
  type SwitcherSelectableItem,
} from '@shared/branch-switcher-model'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { VirtualRows } from '@renderer/features/files/virtual-rows'
import { Glyph } from '@renderer/features/shell/glyph'
import { rowGlide, virtualGaps } from '@renderer/lib/row-glide'
import { useUiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import type { SwitcherCopy } from './switcher-copy'

const ROW_HEIGHT = 26
const MAX_VISIBLE_ROWS = 11

const attachBranchListGlide = rowGlide('[data-switcher-row]', '[data-active="true"]', virtualGaps)
const attachFooterGlide = rowGlide('[data-switcher-footer]', '[data-active="true"]')

function HighlightedText({
  text,
  spans,
  bold,
}: {
  text: string
  spans: readonly MatchSpan[]
  bold?: boolean
}) {
  if (spans.length === 0) {
    return (
      <span
        className={cn('min-w-0 truncate', bold ? 'font-semibold text-primary' : 'text-primary')}
      >
        {text}
      </span>
    )
  }
  const parts: { text: string; hit: boolean }[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.start > cursor) parts.push({ text: text.slice(cursor, span.start), hit: false })
    if (span.end > span.start) parts.push({ text: text.slice(span.start, span.end), hit: true })
    cursor = span.end
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false })

  return (
    <span className="min-w-0 truncate text-secondary">
      {parts.map((part, index) =>
        part.hit ? (
          <strong key={index} className="font-semibold text-primary">
            {part.text}
          </strong>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </span>
  )
}

function LocalBranchRow({
  item,
  active,
  busy,
  optionId,
  copy,
  onHover,
  onSelect,
}: {
  item: SwitcherLocalBranchItem
  active: boolean
  busy: boolean
  optionId: string
  copy: SwitcherCopy
  onHover: () => void
  onSelect: () => void
}) {
  return (
    <button
      id={optionId}
      type="button"
      role="option"
      aria-selected={active}
      data-switcher-row=""
      data-active={active ? 'true' : undefined}
      disabled={busy}
      title={item.worktree ?? item.name}
      onMouseEnter={onHover}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      className={cn(
        'flex h-6.5 w-full min-w-0 cursor-default items-center gap-2 rounded-[5px] px-2 text-left text-ui outline-none select-none disabled:opacity-50',
        active && 'bg-hover',
      )}
    >
      <Glyph icon={GitBranchIcon} size={14} className="shrink-0 text-icon" />
      <HighlightedText text={item.displayName} spans={item.highlights} bold={item.current} />
      <span className="min-w-0 flex-1" />
      {item.current && <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-control-on" />}
      {!item.current && item.worktree && (
        <>
          <span className="shrink-0 text-small text-tertiary">{copy.text('inWorktree')}</span>
          <Glyph icon={ArrowRight01Icon} size={12} className="shrink-0 text-quaternary" />
        </>
      )}
      {!item.current && !item.worktree && item.merged && (
        <span className="shrink-0 text-small text-tertiary">{copy.text('merged')}</span>
      )}
    </button>
  )
}

function RemoteBranchRow({
  item,
  active,
  busy,
  optionId,
  onHover,
  onSelect,
}: {
  item: SwitcherRemoteBranchItem
  active: boolean
  busy: boolean
  optionId: string
  onHover: () => void
  onSelect: () => void
}) {
  return (
    <button
      id={optionId}
      type="button"
      role="option"
      aria-selected={active}
      data-switcher-row=""
      data-active={active ? 'true' : undefined}
      disabled={busy}
      title={item.fullName}
      onMouseEnter={onHover}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      className={cn(
        'flex h-6.5 w-full min-w-0 cursor-default items-center gap-2 rounded-[5px] px-2 text-left text-ui outline-none select-none disabled:opacity-50',
        active && 'bg-hover',
      )}
    >
      <Glyph icon={CloudIcon} size={14} className="shrink-0 text-icon" />
      <HighlightedText text={item.displayName} spans={item.highlights} />
      <span className="min-w-0 flex-1" />
    </button>
  )
}

function CreateBranchFooterRow({
  row,
  active,
  busy,
  optionId,
  copy,
  onHover,
  onSelect,
}: {
  row: SwitcherCreateRow
  active: boolean
  busy: boolean
  optionId: string
  copy: SwitcherCopy
  onHover: () => void
  onSelect: () => void
}) {
  return (
    <button
      id={optionId}
      type="button"
      role="option"
      aria-selected={active}
      data-switcher-footer=""
      data-active={active ? 'true' : undefined}
      disabled={busy}
      onMouseEnter={onHover}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      className={cn(
        'flex h-6.5 w-full min-w-0 cursor-default items-center gap-2 rounded-[5px] px-2 text-left text-ui text-primary outline-none select-none disabled:opacity-50',
        active && 'bg-hover',
      )}
    >
      <Glyph icon={Add01Icon} size={14} className="shrink-0 text-icon" />
      <span className="min-w-0 flex-1 truncate">
        {row.name !== null ? (
          <>
            {copy.text('createBranch')}{' '}
            <strong className="font-semibold text-primary">&ldquo;{row.name}&rdquo;</strong>
          </>
        ) : (
          copy.text('newBranch')
        )}
      </span>
    </button>
  )
}

/**
 * Searchable, virtualized branch list with keyboard navigation across hundreds of branches and an
 * always-available Create branch row at the bottom.
 */
export function SwitcherListView({
  model,
  query,
  loading,
  loadError,
  actionError,
  busy,
  copy,
  focusToken,
  onQueryChange,
  onSelectItem,
  onEscape,
}: {
  model: BranchSwitcherModel
  query: string
  loading: boolean
  loadError: string | null
  actionError: string | null
  busy: boolean
  copy: SwitcherCopy
  /** Incremented whenever returning from a subview so focus returns to the search field. */
  focusToken: number
  onQueryChange: (next: string) => void
  onSelectItem: (item: SwitcherSelectableItem) => void
  onEscape: () => void
}) {
  const listId = useId()
  const scale = useUiScale()
  const inputRef = useRef<HTMLInputElement>(null)
  const [picked, setPicked] = useState<{ query: string; id: string | null }>({
    query,
    id: null,
  })
  const [reveal, setReveal] = useState<{ query: string; index: number; token: number } | null>(null)

  const activeId = useMemo(() => {
    if (picked.query === query && picked.id !== null && model.byId.has(picked.id)) {
      return picked.id
    }
    return initialSwitcherActiveId(model)
  }, [model, picked, query])

  const activeReveal = reveal?.query === query ? reveal : null

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
  }, [focusToken])

  const rowIndexById = useMemo(() => {
    const map = new Map<string, number>()
    model.rows.forEach((row, index) => {
      if (row.kind !== 'section') map.set(row.id, index)
    })
    return map
  }, [model.rows])

  const moveSelection = useCallback(
    (nextId: string | null) => {
      if (!nextId) return
      setPicked({ query, id: nextId })
      const rowIndex = rowIndexById.get(nextId)
      if (rowIndex !== undefined) {
        setReveal((prev) => ({ query, index: rowIndex, token: (prev?.token ?? 0) + 1 }))
      }
    },
    [query, rowIndexById],
  )

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveSelection(stepSwitcherActiveId(model.selectableIds, activeId, 1))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveSelection(stepSwitcherActiveId(model.selectableIds, activeId, -1))
      return
    }
    if (event.key === 'Home' && model.selectableIds.length > 0) {
      event.preventDefault()
      moveSelection(model.selectableIds[0]!)
      return
    }
    if (event.key === 'End' && model.selectableIds.length > 0) {
      event.preventDefault()
      moveSelection(model.selectableIds.at(-1)!)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (busy || loading) return
      const item = activeId ? model.byId.get(activeId) : undefined
      if (item) onSelectItem(item)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onEscape()
    }
  }

  const rowPx = Math.round(ROW_HEIGHT * scale)
  const listHeight = Math.min(model.rows.length, MAX_VISIBLE_ROWS) * rowPx
  const optionDomId = (id: string): string => `${listId}-${id}`

  const renderRow = (row: SwitcherListRow) => {
    if (row.kind === 'section') {
      return (
        <div
          key={row.id}
          role="presentation"
          className="flex h-6.5 items-center px-2 text-caption font-semibold text-tertiary select-none"
        >
          {copy.text('onlyOnRemote')}
        </div>
      )
    }
    const isActive = activeId === row.id
    if (row.kind === 'local') {
      return (
        <LocalBranchRow
          key={row.id}
          item={row}
          active={isActive}
          busy={busy}
          optionId={optionDomId(row.id)}
          copy={copy}
          onHover={() => setPicked({ query, id: row.id })}
          onSelect={() => onSelectItem(row)}
        />
      )
    }
    return (
      <RemoteBranchRow
        key={row.id}
        item={row}
        active={isActive}
        busy={busy}
        optionId={optionDomId(row.id)}
        onHover={() => setPicked({ query, id: row.id })}
        onSelect={() => onSelectItem(row)}
      />
    )
  }

  return (
    <div className="flex flex-col p-1.5">
      <div className="mb-1 flex h-7 items-center gap-1.5 rounded-[7px] border border-subtle bg-raised px-2 focus-within:border-control-on focus-within:ring-2 focus-within:ring-control-on/20">
        <Glyph icon={Search01Icon} size={14} className="shrink-0 text-tertiary" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeId ? optionDomId(activeId) : undefined}
          aria-label={copy.text('searchPlaceholder')}
          placeholder={copy.text('searchPlaceholder')}
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={onInputKeyDown}
          className="min-w-0 flex-1 bg-transparent text-small text-primary outline-none placeholder:text-tertiary"
        />
        {query !== '' && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={copy.text('clearSearch')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onQueryChange('')
              inputRef.current?.focus({ preventScroll: true })
            }}
            className="grid size-4.5 shrink-0 place-items-center rounded-sm text-tertiary hover:bg-hover hover:text-primary"
          >
            <Glyph icon={Cancel01Icon} size={12} />
          </button>
        )}
      </div>

      {loading ? (
        <div aria-busy="true" className="flex flex-col gap-1.5 px-2 py-2">
          <Skeleton className="h-3.5 w-36" />
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="h-3.5 w-44" />
        </div>
      ) : (
        <div id={listId} role="listbox" aria-label={copy.text('searchPlaceholder')}>
          {model.rows.length > 0 && (
            <div style={{ height: listHeight }} className="min-h-0">
              <VirtualRows
                count={model.rows.length}
                rowHeight={ROW_HEIGHT}
                scrollTo={activeReveal?.index ?? null}
                scrollKey={activeReveal?.token ?? null}
                glide={attachBranchListGlide}
                className="h-full [--glide-fill-bg:var(--bg-hover)]"
              >
                {(index) => renderRow(model.rows[index]!)}
              </VirtualRows>
            </div>
          )}

          {loadError && (
            <p className="px-2 py-1.5 text-small text-danger" title={loadError}>
              {loadError.split('\n')[0]}
            </p>
          )}

          {actionError && (
            <p role="alert" className="px-2 py-1.5 text-small text-danger [overflow-wrap:anywhere]">
              {actionError}
            </p>
          )}

          {model.rows.length > 0 && <div className="mx-2 my-1 h-px bg-border-subtle" />}

          <div
            ref={attachFooterGlide}
            className="relative isolate [--glide-fill-bg:var(--bg-hover)]"
          >
            <CreateBranchFooterRow
              row={model.createRow}
              active={activeId === model.createRow.id}
              busy={busy}
              optionId={optionDomId(model.createRow.id)}
              copy={copy}
              onHover={() => setPicked({ query, id: model.createRow.id })}
              onSelect={() => onSelectItem(model.createRow)}
            />
          </div>
        </div>
      )}
    </div>
  )
}
