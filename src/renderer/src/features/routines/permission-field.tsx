// A routine's permission scope card plus optional session permission mode override and
// sub-session spawn toggle.

import { useId, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  Folder01Icon,
  FolderAddIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { harnessOf, type HarnessId } from '@shared/agents'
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
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { Row, Toggle } from './kit'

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
    desc: string
    danger?: boolean
  }[] = [
    { value: 'ask', label: t('permission.mode.ask'), desc: t('permission.mode.askDesc') },
    {
      value: 'accept-edits',
      label: t('permission.mode.acceptEdits'),
      desc: t('permission.mode.acceptEditsDesc'),
    },
    { value: 'auto', label: t('permission.mode.auto'), desc: t('permission.mode.autoDesc') },
    {
      value: 'full-access',
      label: t('permission.mode.fullAccess'),
      desc: t('permission.mode.fullAccessDesc'),
      danger: true,
    },
  ]

  const activeModeOption = modeOptions.find((opt) => opt.value === permissionMode) ?? null
  const modeButtonLabel = botBound
    ? t('permission.mode.botLockedLabel')
    : activeModeOption
      ? activeModeOption.label
      : t('permission.mode.followScope')
  const isFullAccess = !botBound && permissionMode === 'full-access'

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
                <input
                  autoFocus
                  type="text"
                  className="ui-sg-input k-mono k-roots__input"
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
              <ul className="k-roots__list" aria-label={t('permission.readRoots.name')}>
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
              <Row
                title={t('permission.mode.name')}
                note={
                  botBound
                    ? t('permission.mode.botLockedDescription')
                    : t('permission.mode.description')
                }
              >
                <DropdownMenu>
                  <DropdownMenuTrigger
                    disabled={botBound}
                    render={
                      <button
                        type="button"
                        disabled={botBound}
                        data-tone={isFullAccess ? 'danger' : undefined}
                        className="k-perm-select"
                        aria-label={t('permission.mode.name')}
                      />
                    }
                  >
                    <span className="truncate">{modeButtonLabel}</span>
                    <Icon icon={ArrowDown01Icon} size={14} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-60">
                    <DropdownMenuItem
                      onClick={() => onPermissionMode(null)}
                      className="flex items-center justify-between gap-3 py-1.5"
                    >
                      <span className="min-w-0">
                        <span className="block text-[12.5px] font-medium text-primary">
                          {t('permission.mode.followScope')}
                        </span>
                        <span className="block text-[11px] text-tertiary">
                          {t('permission.mode.followScopeDesc')}
                        </span>
                      </span>
                      {permissionMode === null && (
                        <span className="shrink-0 text-(--control-on)">
                          <Icon icon={Tick02Icon} size={14} />
                        </span>
                      )}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    {modeOptions.map((opt) => (
                      <DropdownMenuItem
                        key={opt.value}
                        onClick={() => onPermissionMode(opt.value)}
                        className="flex items-center justify-between gap-3 py-1.5"
                      >
                        <span className="min-w-0">
                          <span
                            className={
                              opt.danger
                                ? 'block text-[12.5px] font-medium text-(--danger)'
                                : 'block text-[12.5px] font-medium text-primary'
                            }
                          >
                            {opt.label}
                          </span>
                          <span className="block text-[11px] text-tertiary">{opt.desc}</span>
                        </span>
                        {permissionMode === opt.value && (
                          <span className="shrink-0 text-(--control-on)">
                            <Icon icon={Tick02Icon} size={14} />
                          </span>
                        )}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </Row>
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

      {caption && <p className="ui-sg-hint">{caption}</p>}
    </>
  )
}
