// Right-side floating Prompt Stash ear and slide-out drawer docked to the main conversation column.
// Replaces the old composer-bar trigger next to the model picker while preserving 100% backward
// compatibility with existing `kettu.prompt-stash.v1` data, attachments, mentions, quotes, and sync.

import './prompt-stash.css'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Archive02Icon,
  ArchiveArrowDownIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  ArrowUp01Icon,
  AtIcon,
  Attachment01Icon,
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  PencilEdit02Icon,
  PlusSignIcon,
  Search01Icon,
  StackStarIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { browserAnnotationKey } from '@shared/browser'
import {
  canSaveStashedPromptText,
  filterStashedPrompts,
  formatPromptStashBadgeCount,
  isLongStashedPrompt,
  PROMPT_STASH_PANEL_SHORTCUT,
  PROMPT_STASH_SHORTCUT,
  resolvePromptStashEscapeAction,
} from '@shared/prompt-stash'
import { toAriaKeyShortcuts } from '@shared/shortcuts'
import { layerOpen } from '@renderer/app/shortcuts'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { mediumAgo } from '@renderer/lib/format'
import { formatShortcut, isMod, platform } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import {
  countStashedMentions,
  createStashedPrompt,
  formatStashedPromptFullText,
  PROMPT_STASH_STORAGE_KEY,
  reloadStashedPrompts,
  setPromptStashDrawerOpen,
  togglePromptStashDrawer,
  updateStashedPrompt,
  usePromptStashStore,
  type StashedPrompt,
} from '@renderer/stores/prompt-stash'
import { releaseUnusedSavedAttachments } from './attachments'
import { browserAnnotationLabel } from './browser-annotations'
import { clearAllStashedPromptEntries, removeStashedPromptEntry } from './use-prompt-stash'

/**
 * Collapsible floating ear docked on the right edge of the main conversation column, paired with
 * a slide-out Prompt Stash drawer for searching, previewing, creating, editing, deleting, stashing
 * the active composer draft, and one-click inserting into the active composer.
 */
export function PromptStashDock() {
  const { t } = useTranslation('composer')
  const phone = usePhoneWindow()
  const drawerId = useId()
  const items = usePromptStashStore((s) => s.items)
  const open = usePromptStashStore((s) => s.drawerOpen)
  const activeTarget = usePromptStashStore((s) => s.activeTarget)

  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [createText, setCreateText] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [confirmClear, setConfirmClear] = useState(false)

  const searchInputRef = useRef<HTMLInputElement>(null)
  const createTextareaRef = useRef<HTMLTextAreaElement>(null)
  const newButtonRef = useRef<HTMLButtonElement>(null)

  const count = items.length
  const badgeText = formatPromptStashBadgeCount(count)
  const toggleShortcut = formatShortcut(PROMPT_STASH_PANEL_SHORTCUT)
  const stashShortcut = formatShortcut(PROMPT_STASH_SHORTCUT)
  const ariaToggleShortcut = toAriaKeyShortcuts(PROMPT_STASH_PANEL_SHORTCUT, platform)
  const canStashCurrent = Boolean(activeTarget?.canStash && !activeTarget.disabled)
  const canInsert = Boolean(activeTarget && !activeTarget.disabled)

  // Reset drawer state when unmounting (e.g. leaving conversation pages for Settings/Overview).
  useEffect(() => () => setPromptStashDrawerOpen(false), [])

  // Keep multi-tab web storage synchronized even when no editable composer is mounted.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === PROMPT_STASH_STORAGE_KEY) {
        reloadStashedPrompts()
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const [prevOpen, setPrevOpen] = useState(open)
  if (prevOpen !== open) {
    setPrevOpen(open)
    if (!open) {
      setCreating(false)
      setCreateText('')
      setEditingId(null)
      setEditText('')
      setConfirmClear(false)
    }
  }

  // Focus the search field (or New button when empty) on open.
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      if (searchInputRef.current) searchInputRef.current.focus()
      else newButtonRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  // Auto-focus inline creation textarea when entering create mode.
  useEffect(() => {
    if (!creating) return
    const frame = requestAnimationFrame(() => createTextareaRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [creating])

  // Layered Escape handling while the drawer is open (prevents cancelling a running turn behind it).
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return
      }
      if (layerOpen()) return
      const action = resolvePromptStashEscapeAction({
        open,
        creating,
        editingId,
        confirmClear,
      })
      if (action === 'none') return
      event.preventDefault()
      event.stopPropagation()
      if (action === 'cancel-create') {
        setCreating(false)
        setCreateText('')
      } else if (action === 'cancel-edit') {
        setEditingId(null)
        setEditText('')
      } else if (action === 'clear-confirm') {
        setConfirmClear(false)
      } else {
        setPromptStashDrawerOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, creating, editingId, confirmClear])

  const filtered = useMemo(
    () =>
      filterStashedPrompts(items, query, (entry) => ({
        text: entry.text,
        preview: formatStashedPromptFullText(entry),
        attachmentNames: entry.attachments.map((item) => item.attachment.name),
        artifactTitles: entry.artifacts.map((item) => item.title),
        browserLabels: entry.browserAnnotations.map((item) => browserAnnotationLabel(item)),
      })),
    [items, query],
  )

  const handleStartCreate = () => {
    setConfirmClear(false)
    setEditingId(null)
    setEditText('')
    setCreating((prev) => {
      if (prev) setCreateText('')
      return !prev
    })
  }

  const handleSaveCreate = () => {
    if (!canSaveStashedPromptText(createText)) return
    const { entry, evicted, persisted } = createStashedPrompt(createText)
    if (!entry) return
    if (evicted.length > 0) {
      releaseUnusedSavedAttachments(evicted.flatMap((item) => item.attachments))
    }
    setCreateText('')
    setCreating(false)
    setQuery('')
    if (!persisted) {
      toast(t('stash.stashedMemoryOnly'), undefined, { tone: 'warning' })
    }
  }

  const handleCreateKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && isMod(event)) {
      event.preventDefault()
      handleSaveCreate()
    }
  }

  const handleStartEdit = (entry: StashedPrompt) => {
    setConfirmClear(false)
    setCreating(false)
    setCreateText('')
    setEditingId(entry.id)
    setEditText(entry.text)
  }

  const handleSaveEdit = (entry: StashedPrompt) => {
    const allowed = canSaveStashedPromptText(editText, {
      attachmentCount: entry.attachments.length,
      artifactCount: entry.artifacts.length,
      browserAnnotationCount: entry.browserAnnotations.length,
    })
    if (!allowed) return
    const { entry: updated, evicted, persisted } = updateStashedPrompt(entry.id, editText)
    if (!updated) return
    if (evicted.length > 0) {
      releaseUnusedSavedAttachments(evicted.flatMap((item) => item.attachments))
    }
    setEditingId(null)
    setEditText('')
    if (!persisted) {
      toast(t('stash.stashedMemoryOnly'), undefined, { tone: 'warning' })
    }
  }

  const handleToggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleRemove = (id: string) => {
    if (editingId === id) {
      setEditingId(null)
      setEditText('')
    }
    setExpandedIds((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    removeStashedPromptEntry(id)
  }

  const handleClearAll = () => {
    if (!confirmClear) {
      setConfirmClear(true)
      return
    }
    setConfirmClear(false)
    setEditingId(null)
    setEditText('')
    setExpandedIds(new Set())
    clearAllStashedPromptEntries()
  }

  const earAriaLabel = count > 0 ? t('stash.badgeLabel', { count }) : t('stash.earLabel')

  return (
    <div className="kps-dock" data-prompt-stash-dock="">
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="kps-ear focus-ring"
              aria-label={earAriaLabel}
              aria-expanded={open}
              aria-controls={drawerId}
              aria-keyshortcuts={ariaToggleShortcut}
              data-prompt-stash-ear=""
              data-open={open ? 'true' : 'false'}
              data-empty={count === 0 ? 'true' : undefined}
              data-stash-count={count}
              onClick={togglePromptStashDrawer}
            />
          }
        >
          <Glyph icon={Archive02Icon} size={14} className="kps-ear__icon" />
          {badgeText !== null && <span className="kps-ear__badge">{badgeText}</span>}
        </TooltipTrigger>
        <TooltipContent side="left" sideOffset={8}>
          {phone ? (
            count > 0 ? (
              t('stash.openTooltip', { count })
            ) : (
              t('stash.title')
            )
          ) : (
            <Trans
              t={t}
              i18nKey={count > 0 ? 'stash.earTooltipCount' : 'stash.earTooltip'}
              values={{ count, shortcut: toggleShortcut }}
              components={{ shortcut: <span className="opacity-60" /> }}
            />
          )}
        </TooltipContent>
      </Tooltip>

      <div
        className="kps-scrim"
        data-open={open ? 'true' : 'false'}
        aria-hidden="true"
        onClick={() => setPromptStashDrawerOpen(false)}
      />

      <aside
        id={drawerId}
        role="complementary"
        aria-label={t('stash.title')}
        aria-hidden={!open || undefined}
        inert={!open || undefined}
        data-prompt-stash-drawer={open ? 'open' : 'closed'}
        className="kps-drawer"
      >
        <header className="kps-drawer__head">
          <div className="kps-drawer__title-group">
            <Glyph icon={Archive02Icon} size={15} className="shrink-0 text-secondary" />
            <h2 className="kps-drawer__title">{t('stash.title')}</h2>
            {count > 0 && <span className="kps-drawer__count">{count}</span>}
          </div>
          <div className="kps-drawer__actions">
            {canStashCurrent && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmClear(false)
                        activeTarget?.stashCurrent()
                      }}
                      className="inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-small font-medium text-secondary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-foreground focus-ring"
                    />
                  }
                >
                  <Glyph icon={ArchiveArrowDownIcon} size={13} />
                  <span>{t('stash.stashCurrent')}</span>
                </TooltipTrigger>
                <TooltipContent>
                  {phone ? (
                    t('stash.stashAction')
                  ) : (
                    <Trans
                      t={t}
                      i18nKey="stash.stashTooltip"
                      values={{ shortcut: stashShortcut }}
                      components={{ shortcut: <span className="opacity-60" /> }}
                    />
                  )}
                </TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    ref={newButtonRef}
                    type="button"
                    aria-label={t('stash.newPrompt')}
                    aria-pressed={creating}
                    onClick={handleStartCreate}
                    className={
                      creating
                        ? 'flex size-7 items-center justify-center rounded-md bg-selected text-foreground transition-colors duration-(--duration-fast) focus-ring'
                        : 'flex size-7 items-center justify-center rounded-md text-secondary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-foreground focus-ring'
                    }
                  />
                }
              >
                <Glyph icon={PlusSignIcon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{t('stash.newPrompt')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={t('stash.closeDrawer')}
                    onClick={() => setPromptStashDrawerOpen(false)}
                    className="flex size-7 items-center justify-center rounded-md text-secondary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-foreground focus-ring"
                  />
                }
              >
                <Glyph icon={ArrowRight01Icon} size={15} />
              </TooltipTrigger>
              <TooltipContent>
                {phone ? (
                  t('stash.closeDrawer')
                ) : (
                  <Trans
                    t={t}
                    i18nKey="stash.closeDrawerTooltip"
                    values={{ shortcut: toggleShortcut }}
                    components={{ shortcut: <span className="opacity-60" /> }}
                  />
                )}
              </TooltipContent>
            </Tooltip>
          </div>
        </header>

        {count > 0 && (
          <div className="kps-drawer__search-wrap">
            <label className="kps-drawer__search">
              <Glyph icon={Search01Icon} size={13} className="shrink-0" />
              <input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('stash.searchPlaceholder')}
                aria-label={t('stash.searchPlaceholder')}
              />
              {query.trim().length > 0 && (
                <>
                  <span className="shrink-0 text-caption text-tertiary tabular-nums">
                    {filtered.length}/{count}
                  </span>
                  <button
                    type="button"
                    aria-label={t('stash.clearSearch')}
                    onClick={() => {
                      setQuery('')
                      searchInputRef.current?.focus()
                    }}
                    className="flex size-4.5 shrink-0 items-center justify-center rounded text-tertiary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-foreground focus-ring"
                  >
                    <Glyph icon={Cancel01Icon} size={12} />
                  </button>
                </>
              )}
            </label>
          </div>
        )}

        <div className="kps-drawer__body">
          {creating && (
            <div className="kps-editor">
              <textarea
                ref={createTextareaRef}
                rows={4}
                value={createText}
                onChange={(event) => setCreateText(event.target.value)}
                onKeyDown={handleCreateKeyDown}
                placeholder={t('stash.createPlaceholder')}
                aria-label={t('stash.newPrompt')}
                dir="auto"
                className="kps-editor__textarea"
              />
              <div className="kps-editor__foot">
                <span className="text-caption text-tertiary">
                  {phone ? '' : formatShortcut('Mod+Enter')}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setCreating(false)
                      setCreateText('')
                    }}
                  >
                    {t('stash.cancel')}
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    size="xs"
                    disabled={!canSaveStashedPromptText(createText)}
                    onClick={handleSaveCreate}
                  >
                    {t('stash.save')}
                  </Button>
                </div>
              </div>
            </div>
          )}

          {open && count === 0 && !creating && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 py-10 text-center">
              <div className="flex size-10 items-center justify-center rounded-xl bg-subtle text-tertiary">
                <Glyph icon={Archive02Icon} size={20} />
              </div>
              <div className="flex flex-col gap-1">
                <p className="text-control font-medium text-foreground">{t('stash.emptyTitle')}</p>
                <p className="text-small text-tertiary">{t('stash.emptyHint')}</p>
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                {canStashCurrent && (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() => activeTarget?.stashCurrent()}
                  >
                    <Glyph icon={ArchiveArrowDownIcon} size={14} />
                    <span>{t('stash.stashAction')}</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant={canStashCurrent ? 'outline' : 'default'}
                  size="sm"
                  onClick={handleStartCreate}
                >
                  <Glyph icon={PlusSignIcon} size={14} />
                  <span>{t('stash.newPrompt')}</span>
                </Button>
              </div>
            </div>
          )}

          {open && count > 0 && filtered.length === 0 && (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-10 text-center">
              <p className="text-control text-tertiary">{t('stash.noMatch')}</p>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  setQuery('')
                  searchInputRef.current?.focus()
                }}
              >
                {t('stash.clearSearch')}
              </Button>
            </div>
          )}

          {open && filtered.length > 0 && (
            <StashedPromptCardList
              items={filtered}
              canInsert={canInsert}
              editingId={editingId}
              editText={editText}
              expandedIds={expandedIds}
              onEditTextChange={setEditText}
              onStartEdit={handleStartEdit}
              onCancelEdit={() => {
                setEditingId(null)
                setEditText('')
              }}
              onSaveEdit={handleSaveEdit}
              onToggleExpand={handleToggleExpand}
              onInsert={(id) => activeTarget?.restoreEntry(id)}
              onRemove={handleRemove}
            />
          )}
        </div>

        <footer className="kps-drawer__foot">
          <span className="min-w-0 truncate">
            {phone
              ? t('stash.drawerFooterCompact')
              : t('stash.drawerFooter', {
                  toggleShortcut,
                  stashShortcut,
                })}
          </span>
          {count > 1 && (
            <button
              type="button"
              onClick={handleClearAll}
              onBlur={() => setConfirmClear(false)}
              className={
                confirmClear
                  ? 'inline-flex h-6 shrink-0 items-center rounded-md bg-danger-tint px-2 text-small font-medium text-danger transition-colors duration-(--duration-fast) focus-ring'
                  : 'inline-flex h-6 shrink-0 items-center rounded-md px-2 text-small text-tertiary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-danger focus-ring'
              }
            >
              {confirmClear ? t('stash.confirmClearAll') : t('stash.clearAll')}
            </button>
          )}
        </footer>
      </aside>
    </div>
  )
}

function StashedPromptCardList({
  items,
  canInsert,
  editingId,
  editText,
  expandedIds,
  onEditTextChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onToggleExpand,
  onInsert,
  onRemove,
}: {
  items: readonly StashedPrompt[]
  canInsert: boolean
  editingId: string | null
  editText: string
  expandedIds: ReadonlySet<string>
  onEditTextChange: (text: string) => void
  onStartEdit: (entry: StashedPrompt) => void
  onCancelEdit: () => void
  onSaveEdit: (entry: StashedPrompt) => void
  onToggleExpand: (id: string) => void
  onInsert: (id: string) => void
  onRemove: (id: string) => void
}) {
  const { t } = useTranslation('composer')
  const now = useNow()

  return (
    <div role="list" aria-label={t('stash.title')} className="flex flex-col gap-2">
      {items.map((entry) => (
        <StashedPromptCard
          key={entry.id}
          entry={entry}
          now={now}
          canInsert={canInsert}
          editing={editingId === entry.id}
          editText={editingId === entry.id ? editText : ''}
          expanded={expandedIds.has(entry.id)}
          onEditTextChange={onEditTextChange}
          onStartEdit={() => onStartEdit(entry)}
          onCancelEdit={onCancelEdit}
          onSaveEdit={() => onSaveEdit(entry)}
          onToggleExpand={() => onToggleExpand(entry.id)}
          onInsert={() => onInsert(entry.id)}
          onRemove={() => onRemove(entry.id)}
        />
      ))}
    </div>
  )
}

function StashedPromptCard({
  entry,
  now,
  canInsert,
  editing,
  editText,
  expanded,
  onEditTextChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onToggleExpand,
  onInsert,
  onRemove,
}: {
  entry: StashedPrompt
  now: number
  canInsert: boolean
  editing: boolean
  editText: string
  expanded: boolean
  onEditTextChange: (text: string) => void
  onStartEdit: () => void
  onCancelEdit: () => void
  onSaveEdit: () => void
  onToggleExpand: () => void
  onInsert: () => void
  onRemove: () => void
}) {
  const { t } = useTranslation('composer')
  const phone = usePhoneWindow()
  const editRef = useRef<HTMLTextAreaElement>(null)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number>(0)

  useEffect(() => {
    if (!editing) return
    const frame = requestAnimationFrame(() => {
      const textarea = editRef.current
      if (!textarea) return
      textarea.focus()
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [editing])

  useEffect(
    () => () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    },
    [],
  )

  const fullText = formatStashedPromptFullText(entry)
  const mentionCount = countStashedMentions(entry)
  const attachmentCount = entry.attachments.length
  const extraRefsCount = entry.artifacts.length + entry.browserAnnotations.length
  const hasAttachmentsOrRefs = attachmentCount > 0 || extraRefsCount > 0
  const longText = isLongStashedPrompt(fullText)
  const expandable = longText || hasAttachmentsOrRefs
  const fallbackLabel =
    attachmentCount > 0
      ? t('stash.attachmentsOnly', { count: attachmentCount })
      : entry.artifacts.length > 0
        ? t('stash.artifactsOnly', { count: entry.artifacts.length })
        : t('stash.elementsOnly', { count: entry.browserAnnotations.length })

  const handleCopy = () => {
    const payload = fullText || fallbackLabel
    if (!payload || typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard
      .writeText(payload)
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500)
      })
      .catch(() => {})
  }

  if (editing) {
    const saveAllowed = canSaveStashedPromptText(editText, {
      attachmentCount,
      artifactCount: entry.artifacts.length,
      browserAnnotationCount: entry.browserAnnotations.length,
    })
    return (
      <div role="listitem" className="kps-editor">
        <textarea
          ref={editRef}
          rows={4}
          value={editText}
          onChange={(event) => onEditTextChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && isMod(event)) {
              event.preventDefault()
              onSaveEdit()
            }
          }}
          placeholder={t('stash.createPlaceholder')}
          aria-label={t('stash.edit')}
          dir="auto"
          className="kps-editor__textarea"
        />
        {hasAttachmentsOrRefs && (
          <p className="text-caption text-tertiary">{t('stash.editKeepsRefs')}</p>
        )}
        <div className="kps-editor__foot">
          <span className="text-caption text-tertiary">
            {phone ? '' : formatShortcut('Mod+Enter')}
          </span>
          <div className="flex items-center gap-1.5">
            <Button type="button" variant="ghost" size="xs" onClick={onCancelEdit}>
              {t('stash.cancel')}
            </Button>
            <Button
              type="button"
              variant="default"
              size="xs"
              disabled={!saveAllowed}
              onClick={onSaveEdit}
            >
              {t('stash.save')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div role="listitem" className="kps-card">
      <div className="flex flex-col gap-1.5">
        {expandable ? (
          <button
            type="button"
            onClick={onToggleExpand}
            aria-expanded={expanded}
            dir="auto"
            className={
              fullText
                ? `kps-card__preview rounded-md outline-none focus-ring ${expanded ? 'kps-card__preview--expanded' : 'kps-card__preview--clamped'}`
                : 'kps-card__preview kps-card__preview--fallback rounded-md outline-none focus-ring'
            }
          >
            {fullText || fallbackLabel}
          </button>
        ) : (
          <div
            dir="auto"
            className={
              fullText ? 'kps-card__preview' : 'kps-card__preview kps-card__preview--fallback'
            }
          >
            {fullText || fallbackLabel}
          </div>
        )}

        {expanded && hasAttachmentsOrRefs && (
          <div className="kps-card__chips">
            {entry.attachments.map((item) => (
              <span key={item.attachment.id} className="kps-card__chip">
                <Glyph icon={Attachment01Icon} size={11} className="shrink-0" />
                <span className="truncate">{item.attachment.name}</span>
              </span>
            ))}
            {entry.artifacts.map((item) => (
              <span key={item.id} className="kps-card__chip">
                <Glyph icon={StackStarIcon} size={11} className="shrink-0" />
                <span className="truncate">{item.title}</span>
              </span>
            ))}
            {entry.browserAnnotations.map((item) => (
              <span key={browserAnnotationKey(item)} className="kps-card__chip">
                <Glyph icon={StackStarIcon} size={11} className="shrink-0" />
                <span className="truncate">{browserAnnotationLabel(item)}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="kps-card__foot">
        <div className="kps-card__meta">
          <span>{mediumAgo(entry.createdAt, now)}</span>
          {mentionCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <Glyph icon={AtIcon} size={11} />
              <span>{mentionCount}</span>
            </span>
          )}
          {attachmentCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <Glyph icon={Attachment01Icon} size={11} />
              <span>{attachmentCount}</span>
            </span>
          )}
          {extraRefsCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <Glyph icon={StackStarIcon} size={11} />
              <span>{extraRefsCount}</span>
            </span>
          )}
          {expandable && (
            <button
              type="button"
              onClick={onToggleExpand}
              className="inline-flex items-center gap-0.5 rounded px-1 text-caption text-secondary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-foreground focus-ring"
            >
              <Glyph icon={expanded ? ArrowUp01Icon : ArrowDown01Icon} size={11} />
              <span>{expanded ? t('stash.collapsePreview') : t('stash.expandPreview')}</span>
            </button>
          )}
        </div>

        <div className="kps-card__actions">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={t('stash.edit')}
                  onClick={onStartEdit}
                  className="flex size-6 items-center justify-center rounded-md text-tertiary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-foreground focus-ring"
                />
              }
            >
              <Glyph icon={PencilEdit02Icon} size={13} />
            </TooltipTrigger>
            <TooltipContent>{t('stash.edit')}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={copied ? t('stash.copied') : t('stash.copy')}
                  onClick={handleCopy}
                  className="flex size-6 items-center justify-center rounded-md text-tertiary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-foreground focus-ring"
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
                  aria-label={t('stash.delete')}
                  onClick={onRemove}
                  className="flex size-6 items-center justify-center rounded-md text-tertiary transition-colors duration-(--duration-fast) hover:bg-danger-tint hover:text-danger focus-ring"
                />
              }
            >
              <Glyph icon={Delete02Icon} size={13} />
            </TooltipTrigger>
            <TooltipContent>{t('stash.delete')}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  disabled={!canInsert}
                  onClick={onInsert}
                  className="ml-0.5 inline-flex h-6 items-center gap-1 rounded-md bg-selected px-2 text-caption font-medium text-foreground transition-colors duration-(--duration-fast) hover:bg-hover focus-ring disabled:cursor-default disabled:opacity-40"
                />
              }
            >
              <Glyph icon={ArrowTurnBackwardIcon} size={12} />
              <span>{t('stash.insert')}</span>
            </TooltipTrigger>
            <TooltipContent>
              {canInsert ? t('stash.restoreHint') : t('stash.insertUnavailable')}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}
