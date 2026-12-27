// A routine's permission scope card plus optional session permission mode override and
// sub-session spawn toggle.

import { Fragment, useId, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  Folder01Icon,
  FolderAddIcon,
  Link01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { harnessOf, type HarnessId } from '@shared/agents'
import {
  botRoutinePermissionAllowed,
  capBotRoutinePermissionMode,
  workflowPermissionOfGrantLevel,
} from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import { ROUTINE_READ_ROOTS_LIMIT, type PermissionScope } from '@shared/routines'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { SheetInput } from '@renderer/components/ui/themed-field'
import { MODE_GLYPH, modeLook } from '@renderer/features/session/composer/modes'
import { Glyph } from '@renderer/features/shell/glyph'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { pageGlide } from '@renderer/lib/row-glide'
import { isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { Row, Toggle } from './kit'

const glideRoots = pageGlide('.k-roots__item:not([data-disabled])')

const LEVELS: readonly PermissionScope['level'][] = ['read', 'edit', 'commands']

const CAPTIONS = {
  'claude-code': true,
  codex: true,
  antigravity: true,
  grok: true,
  deepseek: true,
  opencode: true,
  pi: true,
} satisfies Partial<Record<HarnessId, true>>

function captionKeyOf(agentId: AgentId): keyof typeof CAPTIONS | 'other' {
  const harness = harnessOf(agentId)
  return harness in CAPTIONS ? (harness as keyof typeof CAPTIONS) : 'other'
}

export function PermissionField({
  scope,
  agentId,
  onChange,
  readRoots = [],
  onReadRoots,
  onReadRootsError,
  hostId = null,
  permissionMode = null,
  onPermissionMode,
  allowSubsessions = false,
  onAllowSubsessions,
  botBound = false,
  botGrantLevel = null,
}: {
  scope: PermissionScope
  agentId: AgentId | null
  onChange: (scope: PermissionScope) => void
  readRoots?: readonly string[]
  onReadRoots?: (roots: string[]) => void
  onReadRootsError?: (message: string | null) => void
  hostId?: string | null
  permissionMode?: WorkflowPermissionMode | null
  onPermissionMode?: (mode: WorkflowPermissionMode | null) => void
  allowSubsessions?: boolean
  onAllowSubsessions?: (allow: boolean) => void
  botBound?: boolean
  botGrantLevel?: BotGrantLevel | null
}) {
  const { t } = useTranslation('routines')
  const name = useId()
  const [addingPath, setAddingPath] = useState(false)
  const [draftPath, setDraftPath] = useState('')
  const [picking, setPicking] = useState(false)
  const caption = agentId !== null ? t(`permission.caption.${captionKeyOf(agentId)}`) : null
  const nativePicker = hostId === null && !isWeb
  const atRootLimit = readRoots.length >= ROUTINE_READ_ROOTS_LIMIT

  const appendRoot = (raw: string) => {
    if (!onReadRoots || botBound) return
    const next = raw.trim()
    if (!next) return
    onReadRootsError?.(null)
    if (readRoots.includes(next)) {
      setDraftPath('')
      setAddingPath(false)
      return
    }
    onReadRoots([...readRoots, next])
    setDraftPath('')
    setAddingPath(false)
  }

  const removeRoot = (target: string) => {
    if (!onReadRoots || botBound) return
    onReadRootsError?.(null)
    onReadRoots(readRoots.filter((item) => item !== target))
  }

  const pickFolder = async () => {
    if (!onReadRoots || botBound || atRootLimit || picking) return
    if (!nativePicker) {
      setAddingPath((open) => !open)
      return
    }
    setPicking(true)
    onReadRootsError?.(null)
    try {
      const picked = await window.kettu.dialogs.openProject()
      if (picked) appendRoot(picked)
    } catch (failure) {
      onReadRootsError?.(errorMessage(failure))
    } finally {
      setPicking(false)
    }
  }

  const modeOptions: readonly {
    value: WorkflowPermissionMode
    label: string
    danger?: boolean
  }[] = [
    { value: 'ask', label: t('permission.mode.ask') },
    { value: 'accept-edits', label: t('permission.mode.acceptEdits') },
    { value: 'auto', label: t('permission.mode.auto') },
    { value: 'full-access', label: t('permission.mode.fullAccess'), danger: true },
  ]

  const effectivePermissionMode = botBound
    ? capBotRoutinePermissionMode(permissionMode, botGrantLevel)
    : permissionMode
  const maxBotMode =
    botBound && botGrantLevel !== null ? workflowPermissionOfGrantLevel(botGrantLevel) : null
  const maxBotModeOption =
    maxBotMode !== null ? (modeOptions.find((opt) => opt.value === maxBotMode) ?? null) : null
  const activeModeOption = modeOptions.find((opt) => opt.value === permissionMode) ?? null
  const effectiveModeOption =
    modeOptions.find((opt) => opt.value === effectivePermissionMode) ?? null
  const modeCapped =
    botBound && permissionMode !== null && effectivePermissionMode !== permissionMode
  const modeDisabled = botBound && botGrantLevel === null && permissionMode === null
  const modeButtonLabel =
    permissionMode === null
      ? modeDisabled
        ? t('permission.mode.botNoGrantLabel')
        : t('permission.mode.followScope')
      : (effectiveModeOption?.label ??
        activeModeOption?.label ??
        t('permission.mode.botNoGrantLabel'))
  const modeDescription = !botBound
    ? t('permission.mode.description')
    : botGrantLevel === 'full'
      ? t('permission.mode.botFullDescription')
      : botGrantLevel !== null && maxBotModeOption
        ? t('permission.mode.botCappedDescription', { max: maxBotModeOption.label })
        : t('permission.mode.botNoGrantDescription')
  const isFullAccess = effectivePermissionMode === 'full-access'

  return (
    <>
      <div className="ui-sg-card" role="radiogroup" aria-label={t('permission.levels')}>
        {LEVELS.map((level) => (
          <label
            key={level}
            className="ui-sg-row k-radio"
            data-on={scope.level === level || undefined}
          >
            <span className="ui-sg-label">
              <b>{t(`permission.level.${level}.name`)}</b>
              <small>{t(`permission.level.${level}.description`)}</small>
            </span>
            <input
              type="radio"
              name={name}
              checked={scope.level === level}
              onChange={() => onChange({ ...scope, level })}
            />
            <span className="k-radio__mark" aria-hidden="true" />
          </label>
        ))}
        <Row title={t('permission.web.name')} note={t('permission.web.description')}>
          <Toggle
            on={scope.web}
            label={t('permission.web.name')}
            onChange={(web) => onChange({ ...scope, web })}
          />
        </Row>
        {onReadRoots && (
          <>
            <Row
              title={t('permission.readRoots.name')}
              note={
                botBound
                  ? t('permission.readRoots.botLockedDescription')
                  : t('permission.readRoots.description')
              }
            >
              <button
                type="button"
                className="k-roots__add"
                disabled={botBound || atRootLimit || picking}
                onClick={() => void pickFolder()}
              >
                <Icon icon={FolderAddIcon} size={14} />
                <span>{t('permission.readRoots.add')}</span>
              </button>
            </Row>
            {!nativePicker && addingPath && !botBound && (
              <form
                className="k-roots__form"
                onSubmit={(event) => {
                  event.preventDefault()
                  appendRoot(draftPath)
                }}
              >
                <SheetInput
                  autoFocus
                  type="text"
                  className="k-mono k-roots__input"
                  value={draftPath}
                  placeholder={t('permission.readRoots.pathPlaceholder')}
                  aria-label={t('permission.readRoots.name')}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(event) => setDraftPath(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      setAddingPath(false)
                      setDraftPath('')
                    } else if (event.key === 'Enter' && event.nativeEvent.isComposing) {
                      event.preventDefault()
                    }
                  }}
                />
                <Button size="sm" variant="secondary" type="submit" disabled={!draftPath.trim()}>
                  {t('permission.readRoots.confirmAdd')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  onClick={() => {
                    setAddingPath(false)
                    setDraftPath('')
                  }}
                >
                  {t('permission.readRoots.cancelAdd')}
                </Button>
              </form>
            )}
            {readRoots.length > 0 && (
              <ul
                ref={glideRoots}
                className="k-roots__list"
                aria-label={t('permission.readRoots.name')}
              >
                {readRoots.map((folder) => {
                  const label = basename(folder) || folder
                  return (
                    <li
                      key={folder}
                      className="k-roots__item"
                      data-disabled={botBound || undefined}
                    >
                      <span className="k-roots__icon" aria-hidden>
                        <Icon icon={Folder01Icon} size={14} />
                      </span>
                      <span className="k-roots__text">
                        <b>{label}</b>
                        <small className="k-mono" title={folder}>
                          {folder}
                        </small>
                      </span>
                      <button
                        type="button"
                        className="k-roots__remove"
                        disabled={botBound}
                        aria-label={t('permission.readRoots.remove', { folder })}
                        title={t('permission.readRoots.remove', { folder })}
                        onClick={() => removeRoot(folder)}
                      >
                        <Icon icon={Cancel01Icon} size={13} />
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}
      </div>

      {(onPermissionMode || onAllowSubsessions) && (
        <div className="ui-sg-card k-perm-extra">
          {onPermissionMode && (
            <>
              <Row title={t('permission.mode.name')} note={modeDescription}>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    disabled={modeDisabled}
                    render={
                      <button
                        type="button"
                        disabled={modeDisabled}
                        data-tone={isFullAccess ? 'danger' : undefined}
                        className="k-perm-select"
                        aria-label={t('permission.mode.name')}
                      />
                    }
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Glyph
                        icon={
                          effectivePermissionMode !== null
                            ? MODE_GLYPH[modeLook(effectivePermissionMode)]
                            : Link01Icon
                        }
                        size={14}
                        className={cn('shrink-0', isFullAccess ? 'text-danger' : 'text-icon')}
                      />
                      <span className="truncate">{modeButtonLabel}</span>
                    </span>
                    <Icon icon={ArrowDown01Icon} size={14} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-52">
                    <DropdownMenuItem
                      onClick={() => onPermissionMode(null)}
                      className="flex items-center justify-between gap-3 py-1.5"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Glyph icon={Link01Icon} size={14} className="shrink-0 text-icon" />
                        <span className="truncate text-[calc(12.5px*var(--ui-scale))] font-medium text-primary">
                          {t('permission.mode.followScope')}
                        </span>
                      </span>
                      {permissionMode === null && (
                        <span className="shrink-0 text-(--control-on)">
                          <Icon icon={Tick02Icon} size={14} />
                        </span>
                      )}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    {modeOptions.map((opt) => {
                      const optionDisabled =
                        botBound && !botRoutinePermissionAllowed(opt.value, botGrantLevel)
                      const showDanger = Boolean(opt.danger && !optionDisabled)
                      return (
                        <Fragment key={opt.value}>
                          {opt.value === 'full-access' && <DropdownMenuSeparator />}
                          <DropdownMenuItem
                            disabled={optionDisabled}
                            onClick={() => {
                              if (!optionDisabled) onPermissionMode(opt.value)
                            }}
                            className="flex items-center justify-between gap-3 py-1.5"
                          >
                            <span
                              className={cn(
                                'flex min-w-0 gap-2',
                                optionDisabled ? 'items-start' : 'items-center',
                              )}
                            >
                              <Glyph
                                icon={MODE_GLYPH[modeLook(opt.value)]}
                                size={14}
                                className={cn(
                                  'shrink-0',
                                  optionDisabled && 'mt-0.5',
                                  showDanger ? 'text-danger' : 'text-icon',
                                )}
                              />
                              <span className="min-w-0">
                                <span
                                  className={
                                    showDanger
                                      ? 'block truncate text-[calc(12.5px*var(--ui-scale))] font-medium text-(--danger)'
                                      : 'block truncate text-[calc(12.5px*var(--ui-scale))] font-medium text-primary'
                                  }
                                >
                                  {opt.label}
                                </span>
                                {optionDisabled && (
                                  <span className="block text-[calc(11px*var(--ui-scale))] text-tertiary">
                                    {t('permission.mode.botOptionExceedsGrant')}
                                  </span>
                                )}
                              </span>
                            </span>
                            {permissionMode === opt.value && (
                              <span className="shrink-0 text-(--control-on)">
                                <Icon icon={Tick02Icon} size={14} />
                              </span>
                            )}
                          </DropdownMenuItem>
                        </Fragment>
                      )
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              </Row>
              {modeCapped && activeModeOption && (
                <div className="k-perm-notice" role="note">
                  <Icon icon={Alert02Icon} size={15} />
                  <span>
                    {effectiveModeOption
                      ? t('permission.mode.botCappedNotice', {
                          configured: activeModeOption.label,
                          effective: effectiveModeOption.label,
                        })
                      : t('permission.mode.botNoGrantNotice', {
                          configured: activeModeOption.label,
                        })}
                  </span>
                </div>
              )}
              {isFullAccess && (
                <div className="k-perm-danger" role="note">
                  <Icon icon={Alert02Icon} size={15} />
                  <span>{t('permission.mode.fullAccessWarning')}</span>
                </div>
              )}
            </>
          )}
          {onAllowSubsessions && (
            <Row
              title={t('permission.allowSubsessions.name')}
              note={t('permission.allowSubsessions.description')}
            >
              <Toggle
                on={allowSubsessions}
                label={t('permission.allowSubsessions.name')}
                onChange={onAllowSubsessions}
              />
            </Row>
          )}
        </div>
      )}

      {caption && permissionMode === null && <p className="ui-sg-hint">{caption}</p>}
    </>
  )
}
