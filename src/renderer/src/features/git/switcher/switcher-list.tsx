import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CloudIcon,
  Copy01Icon,
  FolderLinksIcon,
  GitBranchIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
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
import { Trans } from '@renderer/components/trans'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { VirtualRows } from '@renderer/features/files/virtual-rows'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { hostPath } from '@renderer/lib/host-paths'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { useUiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import { GitSection } from '../parts/bar'
import { GitContextMenu } from '../parts/context-menu'
import { pointAnchor, type PointAnchor } from '../parts/context-menu-anchor'
import { GIT_ROW_HEIGHT, gitRowsGlide, gitVirtualRowsGlide } from '../parts/list-rows'

const MAX_VISIBLE_ROWS = 11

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
  selected,
  busy,
  optionId,
  onHover,
  onSelect,
  onContextMenu,
}: {
  item: SwitcherLocalBranchItem
  selected: boolean
  busy: boolean
  optionId: string
  onHover: () => void
  onSelect: () => void
  onContextMenu: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const { t } = useTranslation('git')
  return (
    <button
      id={optionId}
      type="button"
      role="option"
      aria-selected={selected}
      data-selected={selected ? '' : undefined}
      disabled={busy}
      title={item.worktree ?? item.name}
      onPointerMove={onHover}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      onContextMenu={onContextMenu}
      className="kg-row w-full cursor-default text-left text-ui outline-none disabled:opacity-50"
    >
      <Glyph icon={GitBranchIcon} size={14} className="shrink-0 text-icon" />
      <HighlightedText text={item.displayName} spans={item.highlights} bold={item.current} />
      <span className="min-w-0 flex-1" />
      {item.current && <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-control-on" />}
      {!item.current && item.worktree && (
        <>
          <span className="shrink-0 text-small text-tertiary">{t('switcher.inWorktree')}</span>
          <Glyph icon={ArrowRight01Icon} size={12} className="shrink-0 text-quaternary" />
        </>
      )}
      {!item.current && !item.worktree && item.merged && (
        <span className="shrink-0 text-small text-tertiary">{t('switcher.merged')}</span>
      )}
    </button>
  )
}

function RemoteBranchRow({
  item,
  selected,
  busy,
  optionId,
  onHover,
  onSelect,
  onContextMenu,
}: {
  item: SwitcherRemoteBranchItem
  selected: boolean
  busy: boolean
  optionId: string
  onHover: () => void
  onSelect: () => void
  onContextMenu: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  return (
    <button
      id={optionId}
      type="button"
      role="option"
      aria-selected={selected}
      data-selected={selected ? '' : undefined}
      disabled={busy}
      title={item.fullName}
      onPointerMove={onHover}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      onContextMenu={onContextMenu}
      className="kg-row w-full cursor-default text-left text-ui outline-none disabled:opacity-50"
    >
      <Glyph icon={CloudIcon} size={14} className="shrink-0 text-icon" />
      <HighlightedText text={item.displayName} spans={item.highlights} />
      <span className="min-w-0 flex-1" />
    </button>
  )
}

function CreateBranchFooterRow({
  row,
  selected,
  busy,
  optionId,
  onHover,
  onSelect,
}: {
  row: SwitcherCreateRow
  selected: boolean
  busy: boolean
  optionId: string
  onHover: () => void
  onSelect: () => void
}) {
  const { t } = useTranslation('git')
  return (
    <button
      id={optionId}
      type="button"
      role="option"
      aria-selected={selected}
      data-selected={selected ? '' : undefined}
      disabled={busy}
      onPointerMove={onHover}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
      className="kg-row w-full cursor-default text-left text-ui text-primary outline-none disabled:opacity-50"
    >
      <Glyph icon={Add01Icon} size={14} className="shrink-0 text-icon" />
      <span className="min-w-0 flex-1 truncate">
        {row.name !== null ? (
          <Trans
            t={t}
            i18nKey="switcher.createBranch"
            values={{ name: row.name }}
            components={{ name: <strong className="font-semibold text-primary" /> }}
          />
        ) : (
          t('switcher.newBranch')
        )}
      </span>
    </button>
  )
}

/**
 * Searchable, virtualized branch list using the shared Git list rows and gliding hover fill, with
 * keyboard navigation across hundreds of branches and an always-available Create branch row.
 */
export function SwitcherListView({
  model,
  query,
  loading,
  loadError,
  actionError,
  busy,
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
  /** Incremented whenever returning from a subview so focus returns to the search field. */
  focusToken: number
  onQueryChange: (next: string) => void
  onSelectItem: (item: SwitcherSelectableItem) => void
  onEscape: () => void
}) {
  const { t } = useTranslation('git')
  const listId = useId()
  const scale = useUiScale()
  const inputRef = useRef<HTMLInputElement>(null)
  const [picked, setPicked] = useState<{
    query: string
    id: string | null
    mode: 'keyboard' | 'pointer'
  }>({
    query,
    id: null,
    mode: 'keyboard',
  })
  const [reveal, setReveal] = useState<{ query: string; index: number; token: number } | null>(null)
  const [branchMenu, setBranchMenu] = useState<{
    item: SwitcherLocalBranchItem | SwitcherRemoteBranchItem
    anchor: PointAnchor
  } | null>(null)
  const [branchMenuOpen, setBranchMenuOpen] = useState(false)

  const activeId = useMemo(() => {
    if (picked.query === query && picked.id !== null && model.byId.has(picked.id)) {
      return picked.id
    }
    return initialSwitcherActiveId(model)
  }, [model, picked, query])

  const showKeyboardSelection = picked.query !== query || picked.mode === 'keyboard'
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
      setPicked({ query, id: nextId, mode: 'keyboard' })
      const rowIndex = rowIndexById.get(nextId)
      if (rowIndex !== undefined) {
        setReveal((prev) => ({ query, index: rowIndex, token: (prev?.token ?? 0) + 1 }))
      }
    },
    [query, rowIndexById],
  )

  const hoverItem = useCallback(
    (id: string) => {
      setPicked((prev) =>
        prev.query === query && prev.id === id && prev.mode === 'pointer'
          ? prev
          : { query, id, mode: 'pointer' },
      )
    },
    [query],
  )

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'c') {
      const input = event.currentTarget
      if (input.selectionStart === input.selectionEnd) {
        const item = activeId ? model.byId.get(activeId) : undefined
        if (item && (item.kind === 'local' || item.kind === 'remote')) {
          event.preventDefault()
          void copyOrTell(item.kind === 'local' ? item.name : item.branch)
          return
        }
      }
    }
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

  const rowPx = Math.round(GIT_ROW_HEIGHT * scale)
  const listHeight = Math.min(model.rows.length, MAX_VISIBLE_ROWS) * rowPx
  const optionDomId = (id: string): string => `${listId}-${id}`

  const openBranchMenu = useCallback(
    (
      event: MouseEvent<HTMLButtonElement>,
      item: SwitcherLocalBranchItem | SwitcherRemoteBranchItem,
    ) => {
      event.preventDefault()
      event.stopPropagation()
      hoverItem(item.id)
      setBranchMenu({ item, anchor: pointAnchor(event.clientX, event.clientY) })
      setBranchMenuOpen(true)
    },
    [hoverItem],
  )

  const renderRow = (row: SwitcherListRow) => {
    if (row.kind === 'section') {
      return (
        <GitSection key={row.id} role="presentation" className="h-(--git-row-height) text-tertiary">
          {t('switcher.onlyOnRemote')}
        </GitSection>
      )
    }
    const isSelected = showKeyboardSelection && activeId === row.id
    if (row.kind === 'local') {
      return (
        <LocalBranchRow
          key={row.id}
          item={row}
          selected={isSelected}
          busy={busy}
          optionId={optionDomId(row.id)}
          onHover={() => hoverItem(row.id)}
          onSelect={() => onSelectItem(row)}
          onContextMenu={(event) => openBranchMenu(event, row)}
        />
      )
    }
    return (
      <RemoteBranchRow
        key={row.id}
        item={row}
        selected={isSelected}
        busy={busy}
        optionId={optionDomId(row.id)}
        onHover={() => hoverItem(row.id)}
        onSelect={() => onSelectItem(row)}
        onContextMenu={(event) => openBranchMenu(event, row)}
      />
    )
  }

  return (
    <div className="flex flex-col p-1.5">
      <div className="mb-1 flex h-(--control-height) items-center gap-1.5 rounded-(--git-button-radius) border border-(--git-button-line) bg-(--git-well) px-2 focus-within:border-control-on focus-within:ring-[3px] focus-within:ring-control-on/22">
        <Glyph icon={Search01Icon} size={14} className="shrink-0 text-tertiary" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeId ? optionDomId(activeId) : undefined}
          aria-label={t('switcher.searchLabel')}
          placeholder={t('switcher.search')}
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
            aria-label={t('switcher.clearSearch')}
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
        <div id={listId} role="listbox" aria-label={t('switcher.searchLabel')}>
          {model.rows.length > 0 && (
            <div style={{ height: listHeight }} className="min-h-0">
              <VirtualRows
                count={model.rows.length}
                rowHeight={GIT_ROW_HEIGHT}
                scrollTo={activeReveal?.index ?? null}
                scrollKey={activeReveal?.token ?? null}
                glide={gitVirtualRowsGlide}
                className="kg-list h-full"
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

          {model.rows.length > 0 && <div className="my-1 h-px bg-(--git-line)" />}

          <div ref={gitRowsGlide} className="kg-list">
            <CreateBranchFooterRow
              row={model.createRow}
              selected={showKeyboardSelection && activeId === model.createRow.id}
              busy={busy}
              optionId={optionDomId(model.createRow.id)}
              onHover={() => hoverItem(model.createRow.id)}
              onSelect={() => onSelectItem(model.createRow)}
            />
          </div>
        </div>
      )}

      {branchMenu && (
        <GitContextMenu
          open={branchMenuOpen}
          anchor={branchMenu.anchor}
          onOpenChange={setBranchMenuOpen}
          onClosed={() => setBranchMenu(null)}
        >
          {branchMenu.item.kind === 'local' ? (
            <>
              {!branchMenu.item.current && (
                <>
                  <DropdownMenuItem disabled={busy} onClick={() => onSelectItem(branchMenu.item)}>
                    <Glyph
                      icon={branchMenu.item.worktree ? FolderLinksIcon : GitBranchIcon}
                      size={14}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {t(
                        branchMenu.item.worktree
                          ? 'switcher.worktreeOptions'
                          : 'switcher.switchToBranch',
                      )}
                    </span>
                    <DropdownMenuShortcut>↩</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem
                onClick={() => void copyOrTell((branchMenu.item as SwitcherLocalBranchItem).name)}
              >
                <Glyph icon={Copy01Icon} size={14} />
                <span className="min-w-0 flex-1 truncate">{t('pane.copyBranch')}</span>
                <DropdownMenuShortcut>{formatShortcut('Mod+C')}</DropdownMenuShortcut>
              </DropdownMenuItem>
              {branchMenu.item.worktree && (
                <DropdownMenuItem
                  onClick={() =>
                    void copyOrTell(
                      hostPath((branchMenu.item as SwitcherLocalBranchItem).worktree!),
                    )
                  }
                >
                  <Glyph icon={FolderLinksIcon} size={14} />
                  <span className="min-w-0 flex-1 truncate">{t('switcher.copyWorktreePath')}</span>
                </DropdownMenuItem>
              )}
            </>
          ) : (
            <>
              <DropdownMenuItem disabled={busy} onClick={() => onSelectItem(branchMenu.item)}>
                <Glyph icon={CloudIcon} size={14} />
                <span className="min-w-0 flex-1 truncate">{t('switcher.checkoutLocally')}</span>
                <DropdownMenuShortcut>↩</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() =>
                  void copyOrTell((branchMenu.item as SwitcherRemoteBranchItem).branch)
                }
              >
                <Glyph icon={Copy01Icon} size={14} />
                <span className="min-w-0 flex-1 truncate">{t('pane.copyBranch')}</span>
                <DropdownMenuShortcut>{formatShortcut('Mod+C')}</DropdownMenuShortcut>
              </DropdownMenuItem>
            </>
          )}
        </GitContextMenu>
      )}
    </div>
  )
}
