import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  ArchiveArrowDownIcon,
  Comment01Icon,
  GitBranchIcon,
  PencilEdit02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MAX_BRANCH_LENGTH } from '@shared/branch-name'
import {
  formatWorktreeDisplayPath,
  type SwitcherWorktreeActions,
} from '@shared/branch-switcher-model'
import { MAX_BRANCH_NAME_LENGTH } from '@shared/git'
import { validateNewBranchName, type SwitchOverwriteFile } from '@shared/git-switch'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { GitSection } from '../parts/bar'
import { GitButton } from '../parts/button'
import { LineCounts } from '../parts/counts'
import { GitFileLabel, GitRowMain } from '../parts/list'
import { gitRowsGlide, moveInGitList } from '../parts/list-rows'

/** Commit metadata when cutting a new branch from a specific commit in History. */
export interface BranchFromCommit {
  oid: string
  shortOid: string
  subject?: string
}

/** In-place Create branch form: name with live validation, two options, Back and Create and switch. */
export function CreateBranchSubView({
  initialName,
  existingBranches,
  fromCommit,
  cancelLabel,
  hasChanges,
  unborn,
  canCreateWorktree,
  busy,
  error,
  onBack,
  onSubmit,
}: {
  initialName: string
  existingBranches: readonly string[]
  /** When set, cuts the new branch from this commit instead of HEAD. */
  fromCommit?: BranchFromCommit
  /** Overrides the Back button label (e.g. Cancel when opened standalone from History). */
  cancelLabel?: string
  hasChanges: boolean
  unborn: boolean
  canCreateWorktree: boolean
  busy: boolean
  error: string | null
  onBack: () => void
  onSubmit: (params: { branch: string; bringChanges: boolean; newWorktree: boolean }) => void
}) {
  const { t } = useTranslation('git')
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
  const worktreeDisabled = (unborn && !fromCommit) || !canCreateWorktree || busy

  const validationText = !check.ok
    ? check.problem === 'refConflict'
      ? t('switcher.problem.refConflict', { conflict: check.conflictBranch })
      : t(`switcher.problem.${check.problem}`, { max: maxLength })
    : null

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
      <GitSection className="text-tertiary" title={fromCommit?.subject}>
        {fromCommit
          ? t('switcher.createFromCommitTitle', { oid: fromCommit.shortOid })
          : t('switcher.createTitle')}
      </GitSection>
      <div className="px-1 pb-1">
        <div
          className={cn(
            'flex h-7.5 items-center gap-1.5 rounded-(--git-button-radius) border bg-(--git-well) px-2',
            showValidation
              ? 'border-danger ring-[3px] ring-danger/20'
              : 'border-(--git-button-line) focus-within:border-control-on focus-within:ring-[3px] focus-within:ring-control-on/22',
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
            placeholder={t('switcher.branchNameLabel')}
            aria-label={t('switcher.branchNameLabel')}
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

        {showValidation && validationText && (
          <p
            role="alert"
            className="mt-1.5 px-1 text-caption leading-snug text-danger [overflow-wrap:anywhere]"
          >
            {validationText}
          </p>
        )}

        <div className="mt-2.5 flex flex-col gap-2.5 px-1">
          <OptionCheckbox
            id={bringId}
            checked={hasChanges && bringChanges}
            disabled={!hasChanges || busy}
            reason={!hasChanges ? t('switcher.noChangesToBring') : null}
            label={t('switcher.bringChanges')}
            onCheckedChange={setBringChanges}
          />
          <OptionCheckbox
            id={worktreeId}
            checked={!worktreeDisabled && newWorktree}
            disabled={worktreeDisabled}
            reason={unborn ? t('switcher.worktreeNeedsCommit') : null}
            label={t('switcher.putInNewWorktree')}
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
          <Button
            type="button"
            variant="quiet"
            size="sm"
            disabled={busy}
            onClick={onBack}
            className="rounded-(--git-button-radius) shadow-none hover:shadow-none"
          >
            {cancelLabel ?? t('switcher.back')}
          </Button>
          <GitButton
            type="submit"
            primary
            busy={busy}
            disabled={!check.ok || busy}
            label={t('switcher.createAndSwitch')}
          />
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
  homeDir,
  actions,
  onBack,
  onOpenSession,
  onNewSession,
}: {
  branchName: string
  worktreePath: string
  homeDir?: string | null
  actions: SwitcherWorktreeActions
  onBack: () => void
  onOpenSession: () => void
  onNewSession: () => void
}) {
  const { t } = useTranslation('git')
  const openRef = useRef<HTMLButtonElement>(null)
  const newRef = useRef<HTMLButtonElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const canOpen = actions.openSession !== null
  const canNew = actions.newSession !== null

  useEffect(() => {
    const target = canOpen ? openRef.current : canNew ? newRef.current : containerRef.current
    target?.focus({ preventScroll: true })
  }, [canOpen, canNew])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      event.preventDefault()
      event.stopPropagation()
      onBack()
      return
    }
    moveInGitList(event)
  }

  const displayFolder = formatWorktreeDisplayPath(worktreePath, homeDir)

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
          {t('switcher.inFolder', { folder: displayFolder })}
        </div>
      </div>

      <div ref={gitRowsGlide} className="kg-list flex flex-col">
        <WorktreeActionRow
          buttonRef={openRef}
          icon={Comment01Icon}
          label={t('switcher.openWorktreeSession')}
          disabled={!canOpen}
          reason={!canOpen ? t('switcher.noOpenSession') : null}
          onClick={onOpenSession}
        />
        <WorktreeActionRow
          buttonRef={newRef}
          icon={PencilEdit02Icon}
          label={t('switcher.newSessionInWorktree')}
          disabled={!canNew}
          reason={!canNew ? t('switcher.newSessionUnavailable') : null}
          onClick={onNewSession}
        />
      </div>
    </div>
  )
}

function WorktreeActionRow({
  buttonRef,
  icon,
  label,
  disabled,
  reason,
  onClick,
}: {
  buttonRef: RefObject<HTMLButtonElement | null>
  icon: typeof Comment01Icon
  label: string
  disabled: boolean
  reason: string | null
  onClick: () => void
}) {
  const row = (
    <div className={cn('kg-row', disabled && 'opacity-45')}>
      <GitRowMain
        ref={buttonRef}
        disabled={disabled}
        onClick={onClick}
        className="cursor-default text-ui text-primary disabled:pointer-events-none"
      >
        <Glyph icon={icon} size={14} className="shrink-0 text-icon" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </GitRowMain>
    </div>
  )
  if (!disabled || !reason) return row
  return (
    <Tooltip>
      <TooltipTrigger render={<div className="w-full" />}>{row}</TooltipTrigger>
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
  onCancel,
  onStashAndSwitch,
}: {
  branch: string
  files: readonly SwitchOverwriteFile[]
  busy: boolean
  error: string | null
  onCancel: () => void
  onStashAndSwitch: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const actionsRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const primary = actionsRef.current?.querySelector<HTMLButtonElement>('[data-stash-switch]')
    primary?.focus({ preventScroll: true })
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
        {t('switcher.overwriteTitle', { branch, count: files.length })}
      </h3>

      <div className="kg-list mt-2 flex max-h-52 flex-col overflow-y-auto">
        {files.map((file) => (
          <div key={file.path} title={file.path} className="kg-row">
            <GitFileLabel path={file.path} status={file.status} />
            <LineCounts insertions={file.insertions} deletions={file.deletions} columns />
          </div>
        ))}
      </div>

      {error && (
        <p
          role="alert"
          className="mt-2.5 text-small leading-snug text-danger [overflow-wrap:anywhere]"
        >
          {error}
        </p>
      )}

      <div ref={actionsRef} className="mt-3.5 flex items-center justify-end gap-1.5">
        <Button
          type="button"
          variant="quiet"
          size="sm"
          disabled={busy}
          onClick={onCancel}
          className="rounded-(--git-button-radius) shadow-none hover:shadow-none"
        >
          {t('common:actions.cancel')}
        </Button>
        <GitButton
          primary
          data-stash-switch=""
          icon={ArchiveArrowDownIcon}
          busy={busy}
          disabled={busy}
          label={t('switcher.stashAndSwitch')}
          onClick={onStashAndSwitch}
        />
      </div>
    </div>
  )
}
