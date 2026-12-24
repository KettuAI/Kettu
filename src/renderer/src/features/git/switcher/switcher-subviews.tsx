import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import {
  ArchiveArrowDownIcon,
  Comment01Icon,
  GitBranchIcon,
  PencilEdit02Icon,
} from '@hugeicons/core-free-icons'
import { MAX_BRANCH_LENGTH } from '@shared/branch-name'
import {
  formatWorktreeDisplayPath,
  type SwitcherWorktreeActions,
} from '@shared/branch-switcher-model'
import { MAX_BRANCH_NAME_LENGTH } from '@shared/git'
import { validateNewBranchName, type SwitchOverwriteFile } from '@shared/git-switch'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { Glyph } from '@renderer/features/shell/glyph'
import { rowGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import type { SwitcherCopy } from './switcher-copy'

const attachWorktreeRowsGlide = rowGlide(
  '[data-worktree-row]:not(:disabled)',
  '[data-active="true"]',
)

/** In-place Create branch form: name with live validation, two options, Back and Create and switch. */
export function CreateBranchSubView({
  initialName,
  existingBranches,
  hasChanges,
  unborn,
  canCreateWorktree,
  busy,
  error,
  copy,
  onBack,
  onSubmit,
}: {
  initialName: string
  existingBranches: readonly string[]
  hasChanges: boolean
  unborn: boolean
  canCreateWorktree: boolean
  busy: boolean
  error: string | null
  copy: SwitcherCopy
  onBack: () => void
  onSubmit: (params: { branch: string; bringChanges: boolean; newWorktree: boolean }) => void
}) {
  const inputId = useId()
  const bringId = useId()
  const worktreeId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [name, setName] = useState(initialName)
  const [bringChanges, setBringChanges] = useState(hasChanges)
  const [newWorktree, setNewWorktree] = useState(false)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  const typed = name.trim()
  const maxLength = newWorktree ? MAX_BRANCH_LENGTH : MAX_BRANCH_NAME_LENGTH
  const check = useMemo(
    () => validateNewBranchName(name, existingBranches, { newWorktree, maxLength }),
    [name, existingBranches, newWorktree, maxLength],
  )
  const showValidation = typed !== '' && !check.ok
  const worktreeDisabled = unborn || !canCreateWorktree || busy

  const submitForm = (event: FormEvent): void => {
    event.preventDefault()
    if (!check.ok || busy) return
    onSubmit({
      branch: typed,
      bringChanges: hasChanges ? bringChanges : false,
      newWorktree: worktreeDisabled ? false : newWorktree,
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && !busy) {
      event.preventDefault()
      event.stopPropagation()
      onBack()
    }
  }

  return (
    <form className="flex flex-col p-1.5" onSubmit={submitForm} onKeyDown={onKeyDown}>
      <div className="flex h-6 items-center px-2 text-caption font-semibold text-tertiary select-none">
        {copy.text('createTitle')}
      </div>
      <div className="px-1 pb-1">
        <div
          className={cn(
            'flex h-7.5 items-center gap-1.5 rounded-[7px] border bg-raised px-2',
            showValidation
              ? 'border-danger ring-2 ring-danger/20'
              : 'border-subtle focus-within:border-control-on focus-within:ring-2 focus-within:ring-control-on/20',
          )}
        >
          <Glyph icon={GitBranchIcon} size={13} className="shrink-0 text-tertiary" />
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            value={name}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
            placeholder={copy.text('branchNameLabel')}
            aria-label={copy.text('branchNameLabel')}
            aria-invalid={showValidation || undefined}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (
                (event.nativeEvent.isComposing || event.keyCode === 229) &&
                event.key === 'Enter'
              ) {
                event.preventDefault()
              }
            }}
            className="min-w-0 flex-1 bg-transparent font-mono text-code-sm text-primary outline-none placeholder:font-sans placeholder:text-tertiary"
          />
        </div>

        {showValidation && (
          <p
            role="alert"
            className="mt-1.5 px-1 text-caption leading-snug text-danger [overflow-wrap:anywhere]"
          >
            {copy.branchProblemText(check, maxLength)}
          </p>
        )}

        <div className="mt-2.5 flex flex-col gap-2.5 px-1">
          <OptionCheckbox
            id={bringId}
            checked={hasChanges && bringChanges}
            disabled={!hasChanges || busy}
            reason={!hasChanges ? copy.text('noChangesToBring') : null}
            label={copy.text('bringChanges')}
            onCheckedChange={setBringChanges}
          />
          <OptionCheckbox
            id={worktreeId}
            checked={!worktreeDisabled && newWorktree}
            disabled={worktreeDisabled}
            reason={unborn ? copy.text('worktreeNeedsCommit') : null}
            label={copy.text('putInNewWorktree')}
            onCheckedChange={setNewWorktree}
          />
        </div>

        {error && (
          <p
            role="alert"
            className="mt-2.5 px-1 text-small leading-snug text-danger [overflow-wrap:anywhere]"
          >
            {error}
          </p>
        )}

        <div className="mt-3 flex items-center justify-end gap-1.5">
          <Button type="button" variant="quiet" size="sm" disabled={busy} onClick={onBack}>
            {copy.text('back')}
          </Button>
          <Button type="submit" variant="default" size="sm" disabled={!check.ok || busy}>
            {busy && <Spinner className="size-3.5" />}
            {copy.text('createAndSwitch')}
          </Button>
        </div>
      </div>
    </form>
  )
}

function OptionCheckbox({
  id,
  checked,
  disabled,
  reason,
  label,
  onCheckedChange,
}: {
  id: string
  checked: boolean
  disabled: boolean
  reason: string | null
  label: string
  onCheckedChange: (checked: boolean) => void
}) {
  const row = (
    <label
      htmlFor={id}
      className={cn(
        'flex items-center gap-2 text-ui text-primary select-none',
        disabled && 'text-tertiary opacity-60',
      )}
    >
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        className="size-3.5 rounded-[4px]"
      />
      <span className="min-w-0 truncate">{label}</span>
    </label>
  )
  if (!disabled || !reason) return row
  return (
    <Tooltip>
      <TooltipTrigger render={<div className="w-fit max-w-full" />}>{row}</TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  )
}

/** In-place options for a branch checked out in another worktree. */
export function WorktreeBranchSubView({
  branchName,
  worktreePath,
  actions,
  copy,
  onBack,
  onOpenSession,
  onNewSession,
}: {
  branchName: string
  worktreePath: string
  actions: SwitcherWorktreeActions
  copy: SwitcherCopy
  onBack: () => void
  onOpenSession: () => void
  onNewSession: () => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const canOpen = actions.openSession !== null
  const canNew = actions.newSession !== null
  const enabledKeys = useMemo(() => {
    const keys: ('open' | 'new')[] = []
    if (canOpen) keys.push('open')
    if (canNew) keys.push('new')
    return keys
  }, [canOpen, canNew])
  const [active, setActive] = useState<'open' | 'new' | null>(() => enabledKeys[0] ?? null)

  useEffect(() => {
    containerRef.current?.focus({ preventScroll: true })
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      event.preventDefault()
      event.stopPropagation()
      onBack()
      return
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && enabledKeys.length > 0) {
      event.preventDefault()
      const idx = active ? enabledKeys.indexOf(active) : -1
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const next = Math.max(0, Math.min(enabledKeys.length - 1, (idx === -1 ? 0 : idx) + delta))
      setActive(enabledKeys[next]!)
      return
    }
    if (event.key === 'Enter' && active !== null) {
      event.preventDefault()
      if (active === 'open' && canOpen) onOpenSession()
      else if (active === 'new' && canNew) onNewSession()
    }
  }

  const displayFolder = formatWorktreeDisplayPath(worktreePath)

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex flex-col p-1.5 outline-none"
    >
      <div className="px-2 pt-1 pb-2">
        <div className="truncate text-ui font-semibold text-primary" title={branchName}>
          {branchName}
        </div>
        <div className="truncate text-small text-tertiary" title={worktreePath}>
          {copy.text('inFolder', { folder: displayFolder })}
        </div>
      </div>

      <div
        ref={attachWorktreeRowsGlide}
        className="relative isolate flex flex-col [--glide-fill-bg:var(--bg-hover)]"
      >
        <WorktreeActionRow
          icon={Comment01Icon}
          label={copy.text('openSession')}
          disabled={!canOpen}
          reason={!canOpen ? copy.text('noOpenSession') : null}
          active={active === 'open' && canOpen}
          onHover={() => canOpen && setActive('open')}
          onClick={onOpenSession}
        />
        <WorktreeActionRow
          icon={PencilEdit02Icon}
          label={copy.text('newSessionThere')}
          disabled={!canNew}
          reason={!canNew ? copy.text('newSessionUnavailable') : null}
          active={active === 'new' && canNew}
          onHover={() => canNew && setActive('new')}
          onClick={onNewSession}
        />
      </div>
    </div>
  )
}

function WorktreeActionRow({
  icon,
  label,
  disabled,
  reason,
  active,
  onHover,
  onClick,
}: {
  icon: typeof Comment01Icon
  label: string
  disabled: boolean
  reason: string | null
  active: boolean
  onHover: () => void
  onClick: () => void
}) {
  const button = (
    <button
      type="button"
      data-worktree-row=""
      data-active={active ? 'true' : undefined}
      disabled={disabled}
      onMouseEnter={onHover}
      onClick={onClick}
      className={cn(
        'flex h-6.5 w-full min-w-0 cursor-default items-center gap-2 rounded-[5px] px-2 text-left text-ui text-primary outline-none select-none disabled:pointer-events-none disabled:opacity-45',
        active && 'bg-hover',
      )}
    >
      <Glyph icon={icon} size={14} className="shrink-0 text-icon" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  )
  if (!disabled || !reason) return button
  return (
    <Tooltip>
      <TooltipTrigger render={<div className="w-full" />}>{button}</TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  )
}

/** In-place confirmation when switching branches would overwrite uncommitted files. */
export function OverwriteConflictSubView({
  branch,
  files,
  busy,
  error,
  copy,
  onCancel,
  onStashAndSwitch,
}: {
  branch: string
  files: readonly SwitchOverwriteFile[]
  busy: boolean
  error: string | null
  copy: SwitcherCopy
  onCancel: () => void
  onStashAndSwitch: () => void
}) {
  const primaryRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    primaryRef.current?.focus({ preventScroll: true })
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' && !busy) {
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
  }

  return (
    <div className="flex flex-col p-3.5" onKeyDown={onKeyDown}>
      <h3 className="text-ui font-semibold text-primary">
        {copy.overwriteTitle(branch, files.length)}
      </h3>

      <div className="mt-2 flex max-h-52 flex-col overflow-y-auto">
        {files.map((file) => {
          const slash = file.path.replace(/\/$/, '').lastIndexOf('/')
          const fileName = file.path.slice(slash + 1)
          const folder = slash < 0 ? '' : file.path.slice(0, slash).split('/').slice(-2).join('/')
          return (
            <div
              key={file.path}
              title={file.path}
              className="flex h-6.5 min-w-0 items-center gap-2 rounded-[5px] px-2 text-ui select-none"
            >
              <FileTypeIcon
                path={file.path}
                folder={file.path.endsWith('/')}
                className="size-4 shrink-0"
              />
              <span className="min-w-0 shrink truncate text-primary">{fileName}</span>
              {folder && (
                <span className="min-w-0 flex-1 truncate text-small text-tertiary">{folder}</span>
              )}
              {!folder && <span className="flex-1" />}
              {(!!file.insertions || !!file.deletions) && (
                <span className="inline-flex shrink-0 gap-1.5 font-mono text-code-sm tabular">
                  {!!file.insertions && <span className="text-success">+{file.insertions}</span>}
                  {!!file.deletions && <span className="text-danger">-{file.deletions}</span>}
                </span>
              )}
            </div>
          )
        })}
      </div>

      {error && (
        <p
          role="alert"
          className="mt-2.5 text-small leading-snug text-danger [overflow-wrap:anywhere]"
        >
          {error}
        </p>
      )}

      <div className="mt-3.5 flex items-center justify-end gap-1.5">
        <Button type="button" variant="quiet" size="sm" disabled={busy} onClick={onCancel}>
          {copy.text('cancel')}
        </Button>
        <Button
          ref={primaryRef}
          type="button"
          variant="default"
          size="sm"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={onStashAndSwitch}
        >
          {busy ? (
            <Spinner className="size-3.5" />
          ) : (
            <Glyph icon={ArchiveArrowDownIcon} size={14} />
          )}
          {copy.text('stashAndSwitch')}
        </Button>
      </div>
    </div>
  )
}
