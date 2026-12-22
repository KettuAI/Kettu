import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import {
  Archive02Icon,
  ArchiveArrowDownIcon,
  ArchiveArrowUpIcon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  Delete02Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MAX_STASH_MESSAGE_LENGTH,
  type ChangedFile,
  type GitStatus,
  type StashEntry,
} from '@shared/git'
import { resolveStashUntracked } from '@shared/git-counts'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Input } from '@renderer/components/ui/input'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { shortAgo } from '@renderer/lib/format'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { Count, ErrorRow } from '../rows'
import { runStep } from '../steps'
import { lastLine } from '../sync'
import { useStashes } from '../use-git-data'

const STASHES_GLIDE: GlideFillOptions = {
  // Only gaps lie between the entries, so the fill waits there.
  resolve: (target) => target.closest('[data-stash-row]') ?? undefined,
  ownsFill: (row) => row.matches('[data-popup-open]'),
}

function attachStashesGlide(el: HTMLDivElement | null): (() => void) | undefined {
  return el && supportsFineHover() ? attachGlideFill(el, STASHES_GLIDE) : undefined
}

/**
 * Compact collapsible Stash section inside the Git pane's Changes tab.
 * Supports listing stashes, creating a stash (optional message + include untracked),
 * applying, popping, and dropping with confirmation.
 */
export function StashSection({
  status,
  files,
  changesError,
  saveTrigger,
}: {
  status: GitStatus
  /** Working-tree file list from `useChanges` for accurate individual untracked file counting. */
  files?: readonly ChangedFile[] | null
  /** Present when `files` failed to refresh and may be stale. */
  changesError?: string | null
  /** Monotonic counter incremented when another button asks to open the inline Save Stash form. */
  saveTrigger: number
}) {
  const { t } = useTranslation(['git', 'common'])
  const { projectPath, changes, head, operation } = status
  const running = useGitStore((s) => s.running[projectPath] ?? null)
  const stashes = useStashes(projectPath, !!status.repo)
  const [open, setOpen] = useState(false)
  const [composing, setComposing] = useState(false)
  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [activeRef, setActiveRef] = useState<{ ref: string; kind: 'apply' | 'pop' } | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const lastTrigger = useRef(saveTrigger)
  const untrackedCheckboxId = useId()

  const blocked = !!operation || changes.conflicted > 0
  const unborn = head.oid === null
  const trackedCount = changes.staged + changes.unstaged
  const untracked = resolveStashUntracked(changes, files, changesError)
  const hasUntracked = untracked.hasUntracked
  const hasAnyChanges = trackedCount > 0 || hasUntracked
  const hasEligibleChanges = trackedCount > 0 || (includeUntracked && hasUntracked)
  const canOpenSave = !blocked && !unborn && hasAnyChanges
  const entries = stashes.data ?? []
  const isStashing = running?.kind === 'stashPush'

  const openComposer = (): void => {
    if (!canOpenSave) return
    setOpen(true)
    setComposing(true)
    setSaveError(null)
    setIncludeUntracked(trackedCount === 0 && hasUntracked)
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  useEffect(() => {
    if (saveTrigger === lastTrigger.current) return
    lastTrigger.current = saveTrigger
    if (!canOpenSave) return
    // Triggered externally from the Changes header bar's Stash button.
    const frame = requestAnimationFrame(() => {
      setOpen(true)
      setComposing(true)
      setSaveError(null)
      setIncludeUntracked(trackedCount === 0 && hasUntracked)
      requestAnimationFrame(() => inputRef.current?.focus())
    })
    return () => cancelAnimationFrame(frame)
  }, [saveTrigger, canOpenSave, trackedCount, hasUntracked])

  const closeComposer = (): void => {
    setComposing(false)
    setMessage('')
    setSaveError(null)
  }

  const submitStash = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!canOpenSave || !hasEligibleChanges || running !== null) return
    setSaveError(null)
    const trimmed = message.trim()
    const result = await runStep(
      projectPath,
      {
        kind: 'stashPush',
        ...(trimmed !== '' ? { message: trimmed } : {}),
        ...(includeUntracked ? { includeUntracked: true } : {}),
      },
      { quietFailure: true },
    )
    if (result) {
      closeComposer()
      setOpen(true)
      stashes.refresh()
    } else {
      setSaveError(useGitStore.getState().failed[projectPath]?.log ?? '')
    }
  }

  const applyOrPop = async (entry: StashEntry, kind: 'apply' | 'pop'): Promise<void> => {
    if (blocked || running !== null) return
    setActiveRef({ ref: entry.ref, kind })
    try {
      await runStep(projectPath, {
        kind: kind === 'apply' ? 'stashApply' : 'stashPop',
        ref: entry.ref,
        oid: entry.oid,
      })
      stashes.refresh()
    } finally {
      setActiveRef(null)
    }
  }

  const saveTooltip = blocked
    ? t('pane.changes.discardBlocked')
    : unborn
      ? t('pane.stash.noCommits')
      : !hasAnyChanges
        ? t('pane.stash.noChanges')
        : running !== null
          ? t('sync.waiting')
          : t('pane.stash.saveTooltip')

  return (
    <section
      data-git-stash=""
      className="mt-1.5 shrink-0 border-t border-subtle pt-1.5"
      aria-label={t('pane.stash.title')}
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex h-7 items-center gap-1 px-1">
          <CollapsibleTrigger
            render={
              <button
                type="button"
                data-stash-toggle=""
                className="mr-auto inline-flex h-6.5 min-w-0 flex-[0_1_auto] items-center gap-1.5 rounded-lg pr-2 pl-1.5 text-left text-small font-medium text-secondary transition-[background-color,color,transform,scale] duration-(--duration-xs) outline-none select-none hover:bg-hover hover:text-primary active:bg-selected focus-visible:focus-ring motion-safe:active:scale-[0.985] motion-reduce:transition-none"
              />
            }
          >
            <Glyph
              icon={ArrowRight01Icon}
              size={12}
              className={cn(
                'shrink-0 text-placeholder transition-transform duration-(--duration-fast) motion-reduce:transition-none',
                open && 'rotate-90 text-secondary',
              )}
            />
            <Glyph icon={Archive02Icon} size={13} className="shrink-0 text-tertiary" />
            <span className="truncate">{t('pane.stash.title')}</span>
            {entries.length > 0 && <Count>{entries.length}</Count>}
          </CollapsibleTrigger>
          {open && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="quiet"
                    size="icon-xs"
                    aria-label={t('pane.stash.refresh')}
                    onClick={stashes.refresh}
                    className="text-tertiary"
                  />
                }
              >
                <Glyph icon={RefreshIcon} size={13} />
              </TooltipTrigger>
              <TooltipContent>{t('pane.stash.refresh')}</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Button
                variant="quiet"
                size="xs"
                data-stash-save-open=""
                disabled={!canOpenSave || running !== null}
                onClick={() => (composing ? closeComposer() : openComposer())}
                className="gap-1 text-secondary hover:text-primary"
              >
                <Glyph icon={ArchiveArrowDownIcon} size={13} />
                {t('pane.stash.save')}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{saveTooltip}</TooltipContent>
          </Tooltip>
        </div>

        <CollapsibleContent className="pt-1">
          {composing && (
            <form
              data-stash-composer=""
              onSubmit={(event) => void submitStash(event)}
              className="mb-1.5 rounded-xl border border-subtle bg-card p-2 shadow-card"
            >
              <Input
                ref={inputRef}
                value={message}
                maxLength={MAX_STASH_MESSAGE_LENGTH}
                placeholder={t('pane.stash.messagePlaceholder')}
                aria-label={t('pane.stash.messageLabel')}
                disabled={isStashing}
                onChange={(event) => {
                  setMessage(event.target.value)
                  if (saveError !== null) setSaveError(null)
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    if (event.key === 'Enter') event.preventDefault()
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    closeComposer()
                  }
                }}
                className="h-7.5 text-control"
              />
              {saveError !== null && (
                <p
                  role="alert"
                  title={saveError}
                  className="mt-1.5 text-caption leading-normal text-danger [overflow-wrap:anywhere]"
                >
                  {lastLine(saveError)}
                </p>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <label
                  htmlFor={untrackedCheckboxId}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.75 text-small text-secondary select-none"
                >
                  <Checkbox
                    id={untrackedCheckboxId}
                    checked={includeUntracked}
                    disabled={isStashing}
                    onCheckedChange={(checked) => setIncludeUntracked(checked === true)}
                  />
                  <span className="truncate">
                    {untracked.exactCount !== null && untracked.exactCount > 0
                      ? t('pane.stash.includeUntrackedCount', { count: untracked.exactCount })
                      : t('pane.stash.includeUntracked')}
                  </span>
                </label>
                <Button
                  type="button"
                  variant="quiet"
                  size="xs"
                  disabled={isStashing}
                  onClick={closeComposer}
                >
                  {t('common:actions.cancel')}
                </Button>
                <Tooltip>
                  <TooltipTrigger render={<span className="inline-flex" />}>
                    <Button
                      type="submit"
                      size="xs"
                      data-stash-submit=""
                      disabled={!hasEligibleChanges || running !== null}
                    >
                      {isStashing && <Spinner className="size-3" />}
                      {t('pane.stash.saveAction')}
                    </Button>
                  </TooltipTrigger>
                  {!hasEligibleChanges && hasUntracked && (
                    <TooltipContent>{t('pane.stash.needUntracked')}</TooltipContent>
                  )}
                </Tooltip>
              </div>
            </form>
          )}

          <div
            ref={attachStashesGlide}
            className="relative isolate max-h-44 overflow-y-auto overscroll-contain [--glide-fill-bg:var(--bg-hover)]"
          >
            {stashes.data === null ? (
              stashes.error ? (
                <div className="flex flex-col gap-1.5 px-2 py-1">
                  <ErrorRow message={stashes.error} />
                  <div>
                    <Button variant="outline" size="xs" onClick={stashes.refresh}>
                      {t('pane.changes.retry')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-1.5 px-2 py-1" aria-busy="true">
                  <Skeleton className="h-4 w-3/4" />
                  <Skeleton className="h-4 w-1/2" />
                </div>
              )
            ) : entries.length === 0 ? (
              !composing && (
                <p className="px-2.5 py-2 text-small text-tertiary">{t('pane.stash.empty')}</p>
              )
            ) : (
              <ul className="flex flex-col gap-0.5">
                {entries.map((entry) => (
                  <StashRow
                    key={`${entry.ref}:${entry.oid}`}
                    entry={entry}
                    blocked={blocked}
                    busy={running !== null}
                    activeKind={activeRef?.ref === entry.ref ? activeRef.kind : null}
                    onApply={() => void applyOrPop(entry, 'apply')}
                    onPop={() => void applyOrPop(entry, 'pop')}
                    onDrop={() => openGitDialog(projectPath, { kind: 'dropStash', entry })}
                  />
                ))}
              </ul>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}

function StashRow({
  entry,
  blocked,
  busy,
  activeKind,
  onApply,
  onPop,
  onDrop,
}: {
  entry: StashEntry
  blocked: boolean
  busy: boolean
  activeKind: 'apply' | 'pop' | null
  onApply: () => void
  onPop: () => void
  onDrop: () => void
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const applyDisabled = blocked || busy
  const applyReason = blocked ? t('pane.changes.discardBlocked') : busy ? t('sync.waiting') : null

  return (
    <li data-stash-entry={entry.ref}>
      <ContextMenu>
        <ContextMenuTrigger
          render={
            <div
              data-stash-row=""
              className="group/stash flex items-center gap-1.5 rounded-xl px-2 py-1.5 transition-colors duration-(--duration-fast) has-[:focus-visible]:bg-hover data-popup-open:bg-hover"
            />
          }
        >
          <div className="min-w-0 flex-1">
            <p className="truncate text-ui leading-snug text-primary" title={entry.message}>
              {entry.message}
            </p>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-caption text-tertiary">
              <code className="shrink-0 font-mono text-code-sm text-secondary">{entry.ref}</code>
              {entry.branch && (
                <>
                  <span aria-hidden>·</span>
                  <span className="min-w-0 truncate" title={entry.branch}>
                    {entry.branch}
                  </span>
                </>
              )}
              {entry.createdAt > 0 && (
                <>
                  <span aria-hidden>·</span>
                  <span className="shrink-0 tabular">{shortAgo(entry.createdAt, now)}</span>
                </>
              )}
            </div>
          </div>
          <span
            className={cn(
              'hidden shrink-0 items-center gap-0.5 group-focus-within/stash:flex group-hover/stash:flex',
              activeKind !== null && 'flex',
            )}
          >
            <StashRowButton
              label={t('pane.stash.apply')}
              tooltip={applyReason ?? t('pane.stash.applyTooltip')}
              icon={ArrowTurnBackwardIcon}
              busy={activeKind === 'apply'}
              disabled={applyDisabled}
              onClick={onApply}
            />
            <StashRowButton
              label={t('pane.stash.pop')}
              tooltip={applyReason ?? t('pane.stash.popTooltip')}
              icon={ArchiveArrowUpIcon}
              busy={activeKind === 'pop'}
              disabled={applyDisabled}
              onClick={onPop}
            />
            <StashRowButton
              label={t('pane.stash.drop')}
              tooltip={busy ? t('sync.waiting') : t('pane.stash.dropTooltip')}
              icon={Delete02Icon}
              busy={false}
              disabled={busy}
              destructive
              onClick={onDrop}
            />
          </span>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem disabled={applyDisabled} onClick={onApply}>
            <Glyph icon={ArrowTurnBackwardIcon} size={14} />
            {t('pane.stash.apply')}
          </ContextMenuItem>
          <ContextMenuItem disabled={applyDisabled} onClick={onPop}>
            <Glyph icon={ArchiveArrowUpIcon} size={14} />
            {t('pane.stash.pop')}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" disabled={busy} onClick={onDrop}>
            <Glyph icon={Delete02Icon} size={14} />
            {t('pane.stash.drop')}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </li>
  )
}

function StashRowButton({
  label,
  tooltip,
  icon,
  busy,
  disabled,
  destructive,
  onClick,
}: {
  label: string
  tooltip: string
  icon: typeof Delete02Icon
  busy: boolean
  disabled: boolean
  destructive?: boolean
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>
        <Button
          variant="quiet"
          size="icon-xs"
          aria-label={label}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation()
            onClick()
          }}
          className={cn('text-tertiary hover:text-primary', destructive && 'hover:text-danger')}
        >
          {busy ? <Spinner className="size-3" /> : <Glyph icon={icon} size={13} />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}
