import {
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { GlideList } from '@renderer/components/glide-list'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowUp01Icon,
  Book02Icon,
  ComputerIcon,
  ComputerTerminal01Icon,
  Delete02Icon,
  Folder01Icon,
  FolderOpenIcon,
  Layers01Icon,
  PencilEdit02Icon,
  PlayIcon,
  PlusSignIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { EditorApp, EditorList } from '@shared/editors'
import {
  MAX_PROJECT_SCRIPTS,
  PROJECT_SCRIPT_COMMAND_MAX,
  PROJECT_SCRIPT_ICONS,
  PROJECT_SCRIPT_NAME_MAX,
  type ProjectScript,
  type ProjectScriptIcon,
} from '@shared/project-scripts'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { fileManagerName, isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  FILE_MANAGER_TARGET_ID,
  groupExternalApps,
  moveProjectScript,
  readPreferredOpenTarget,
  removeProjectScript,
  resolveDefaultOpenTarget,
  upsertProjectScript,
  writePreferredOpenTarget,
  type WorkspaceOpenTarget,
} from '@renderer/lib/workspace-popover'
import { useProjectsStore } from '@renderer/stores/projects'
import type { SteadySummary } from '@renderer/stores/session-nodes'
import { useHeaderChip } from './header-chip'
import { runProjectScriptInTerminal, SCRIPT_ICON_GLYPH, scriptFailed } from './project-scripts'
import { rowGlide } from '@renderer/lib/row-glide'
import type { SessionHead } from './session-head'
import { useSessionWorkspaceModel, type SessionWorkspaceModel } from './session-header-hooks'
import { TurnDots } from './turn-dots'
import { WORKTREE_ICON } from './worktree/worktree-icon'

const glideTargets = rowGlide('.ks-workspace-open-item')

function ScriptIcon({ icon, size = 14 }: { icon?: ProjectScriptIcon; size?: number }) {
  return (
    <Glyph
      icon={icon ? (SCRIPT_ICON_GLYPH[icon] ?? PlayIcon) : PlayIcon}
      size={size}
      className="shrink-0"
    />
  )
}

function ExternalAppIcon({ app, size = 14 }: { app: EditorApp; size?: number }) {
  if (app.icon) {
    return (
      <img
        src={app.icon}
        alt=""
        width={size}
        height={size}
        className="size-3.5 shrink-0 rounded-[3px]"
        draggable={false}
      />
    )
  }
  return (
    <Glyph
      icon={app.kind === 'terminal' ? ComputerTerminal01Icon : ComputerIcon}
      size={size}
      className="shrink-0"
    />
  )
}

/**
 * 会话顶栏紧凑工作区入口芯片：
 * 整合「在 ... 中打开」（文件管理器 / 编辑器 / 外部终端）、「项目级自定义一键脚本」与多目录授权详情，
 * 不额外堆叠顶栏按钮，并完整兼容 `#4560` 的紧凑档位与 `+N` 溢出菜单。
 */
export function SessionWorkspaceChip({
  summary,
  session,
  model: providedModel,
  open: controlledOpen,
  onOpenChange,
}: {
  summary: SteadySummary
  session: SessionHead | undefined
  model?: SessionWorkspaceModel | null
  /** Held by the top bar, whose More menu opens the same popover to manage project scripts. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('session')
  const chip = useHeaderChip()
  const [ownOpen, setOwnOpen] = useState(false)
  const open = controlledOpen ?? ownOpen
  const setOpen = onOpenChange ?? setOwnOpen
  const resolved = useSessionWorkspaceModel(summary, session)
  const model = providedModel !== undefined ? providedModel : resolved

  if (!model) return null

  const chipLabel = model.isMultiFolder
    ? t('workspace.chip', { name: model.cwdName, count: model.otherCount })
    : model.cwdName
  const chipHint = [
    `${chipLabel} · ${model.cwdLocation}`,
    model.worktreeBranch ? t('worktree.inWorktree', { branch: model.worktreeBranch }) : null,
    model.limitedToCwd ? t('workspace.cwdOnlyHint', { agent: model.agentLabel }) : null,
  ]
    .filter(Boolean)
    .join(' · ')

  // One icon says which: folders the agent cannot reach, a worktree, or several folders.
  const chipIcon = model.limitedToCwd
    ? Alert02Icon
    : model.worktreeBranch
      ? WORKTREE_ICON
      : model.isMultiFolder
        ? Layers01Icon
        : Folder01Icon

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={chip(
                <button
                  type="button"
                  data-session-workspace=""
                  data-workspace-limited={model.limitedToCwd ? '' : undefined}
                  aria-label={chipHint}
                  className={cn(
                    'ks-chip ks-chip--icon ks-workspace-chip app-region-no-drag',
                    model.limitedToCwd && 'ks-chip--warn',
                  )}
                />,
                {
                  id: 'workspace',
                  label: chipHint,
                  tone: model.limitedToCwd ? 'warning' : undefined,
                },
                (size = 14) => (
                  <Glyph icon={chipIcon} size={size} />
                ),
              )}
            />
          }
        >
          <Glyph icon={chipIcon} size={14} className="shrink-0" />
        </TooltipTrigger>
        <TooltipContent>{chipHint}</TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="ks-workspace-pop w-84 gap-0 p-0"
        data-session-workspace-popover=""
      >
        {open && (
          <SessionWorkspacePopoverContent
            model={model}
            summary={summary}
            onClose={() => setOpen(false)}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

/** The workspace popover with no chip of its own, under `anchor`: a single folder's scripts. */
export function SessionWorkspacePopover({
  summary,
  model,
  open,
  onOpenChange,
  anchor,
}: {
  summary: SteadySummary
  model: SessionWorkspaceModel
  open: boolean
  onOpenChange: (open: boolean) => void
  anchor: RefObject<Element | null>
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverContent
        anchor={anchor}
        align="start"
        sideOffset={6}
        className="ks-workspace-pop w-84 gap-0 p-0"
        data-session-workspace-popover=""
      >
        {open && (
          <SessionWorkspacePopoverContent
            model={model}
            summary={summary}
            onClose={() => onOpenChange(false)}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}

interface ScriptEditorState {
  mode: 'add' | 'edit'
  id?: string
  name: string
  command: string
  icon: ProjectScriptIcon
}

/** 工作区弹出面板主体，供顶栏工作区芯片与 `+N` 溢出菜单子视图复用。 */
export function SessionWorkspacePopoverContent({
  model,
  summary,
  showHeader = true,
  onClose,
}: {
  model: SessionWorkspaceModel
  summary?: SteadySummary
  showHeader?: boolean
  onClose?: () => void
}) {
  const { t } = useTranslation(['session', 'sidebar'])
  const [editorList, setEditorList] = useState<EditorList | null>(null)
  const [editorError, setEditorError] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [preferredTargetId, setPreferredTargetId] = useState<string | null>(() =>
    readPreferredOpenTarget(),
  )
  const [runningScriptId, setRunningScriptId] = useState<string | null>(null)
  const [savingScripts, setSavingScripts] = useState(false)
  const [editor, setEditor] = useState<ScriptEditorState | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (!model.canOpenExternal) return
    let cancelled = false
    window.kettu.editors.list().then(
      (next) => {
        if (!cancelled) {
          setEditorList(next)
          setEditorError(null)
        }
      },
      (failure: unknown) => {
        if (!cancelled) setEditorError(errorMessage(failure))
      },
    )
    return () => {
      cancelled = true
    }
  }, [model.canOpenExternal])

  const apps = useMemo(() => editorList?.editors ?? [], [editorList])
  const grouped = useMemo(() => groupExternalApps(apps), [apps])
  const defaultTarget = useMemo(
    () => resolveDefaultOpenTarget(apps, editorList?.last ?? null, preferredTargetId),
    [apps, editorList?.last, preferredTargetId],
  )
  const fmName = fileManagerName()

  const openWithTarget = async (target: WorkspaceOpenTarget) => {
    const externalPath = model.localExternalTarget
    if (!externalPath) return
    try {
      if (target.kind === 'file-manager') {
        await window.kettu.shell.showItem(externalPath)
        writePreferredOpenTarget(FILE_MANAGER_TARGET_ID)
        setPreferredTargetId(FILE_MANAGER_TARGET_ID)
      } else {
        await window.kettu.editors.open(target.app.id, externalPath)
        writePreferredOpenTarget(target.app.id)
        setPreferredTargetId(target.app.id)
        setEditorList((prev) => (prev ? { ...prev, last: target.app.id } : prev))
      }
      setPickerOpen(false)
      onClose?.()
    } catch (failure: unknown) {
      toast(errorMessage(failure))
    }
  }

  const chooseCustomApp = async () => {
    const externalPath = model.localExternalTarget
    if (!externalPath) return
    try {
      const picked = await window.kettu.editors.choose(externalPath)
      if (!picked) return
      writePreferredOpenTarget(picked.id)
      setPreferredTargetId(picked.id)
      setEditorList((prev) => {
        if (!prev) return { editors: [picked], last: picked.id }
        const exists = prev.editors.some((item) => item.id === picked.id)
        return {
          editors: exists ? prev.editors : [...prev.editors, picked],
          last: picked.id,
        }
      })
      setPickerOpen(false)
      onClose?.()
    } catch (failure: unknown) {
      toast(errorMessage(failure))
    }
  }

  const persistScripts = async (nextScripts: ProjectScript[]): Promise<boolean> => {
    if (!model.ownerProjectPath) return false
    setSavingScripts(true)
    try {
      await useProjectsStore.getState().update(model.ownerProjectPath, { scripts: nextScripts })
      return true
    } catch (failure: unknown) {
      toast(errorMessage(failure))
      return false
    } finally {
      setSavingScripts(false)
    }
  }

  const runScript = async (script: ProjectScript) => {
    if (!model.canRunScripts || runningScriptId !== null) return
    const projectPath = summary?.projectPath ?? model.targetFolder
    setRunningScriptId(script.id)
    try {
      await runProjectScriptInTerminal(model, projectPath, script)
      onClose?.()
    } catch (failure: unknown) {
      scriptFailed(script, failure)
    } finally {
      setRunningScriptId(null)
    }
  }

  const handleDeleteScript = async (script: ProjectScript) => {
    if (!model.canEditScripts || savingScripts) return
    const previous = model.scripts
    const next = removeProjectScript(previous, script.id)
    const ok = await persistScripts(next)
    if (!ok) return
    toast(t('session:workspace.scripts.deleted', { name: script.name }), {
      label: t('sidebar:row.undo'),
      onClick: () => {
        const owner = model.ownerProjectPath
        if (!owner) return
        // Only this script comes back; the others stay as they are by now.
        const store = useProjectsStore.getState()
        const now = store.projects.find((item) => item.path === owner)?.scripts ?? []
        if (now.some((item) => item.id === script.id)) return
        const scripts = now.toSpliced(
          previous.findIndex((item) => item.id === script.id),
          0,
          script,
        )
        void store
          .update(owner, { scripts })
          .catch((failure: unknown) => toast(errorMessage(failure)))
      },
    })
  }

  const handleMoveScript = async (scriptId: string, direction: 'up' | 'down') => {
    if (!model.canEditScripts || savingScripts) return
    const next = moveProjectScript(model.scripts, scriptId, direction)
    await persistScripts(next)
  }

  const openAddForm = () => {
    setFormError(null)
    setPickerOpen(false)
    setEditor({ mode: 'add', name: '', command: '', icon: 'play' })
  }

  const openEditForm = (script: ProjectScript) => {
    setFormError(null)
    setPickerOpen(false)
    setEditor({
      mode: 'edit',
      id: script.id,
      name: script.name,
      command: script.command,
      icon: script.icon ?? 'play',
    })
  }

  const submitForm = async () => {
    if (!editor || savingScripts) return
    const result = upsertProjectScript(model.scripts, {
      ...(editor.id ? { id: editor.id } : {}),
      name: editor.name,
      command: editor.command,
      icon: editor.icon,
    })
    if (!result.ok) {
      setFormError(result.reason)
      return
    }
    setFormError(null)
    const ok = await persistScripts(result.scripts)
    if (ok) setEditor(null)
  }

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault()
    void submitForm()
  }

  const handleCommandKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && isMod(event)) {
      event.preventDefault()
      void submitForm()
    }
  }

  if (editor) {
    return (
      <form className="ks-workspace-form" onSubmit={handleFormSubmit} data-workspace-script-form="">
        <div className="ks-workspace-pop__head">
          <button
            type="button"
            className="ks-overflow-sub__back"
            onClick={() => {
              setEditor(null)
              setFormError(null)
            }}
          >
            <Glyph icon={ArrowLeft01Icon} size={13} />
            <span>{t('session:headerOverflow.back')}</span>
          </button>
          <span className="ks-workspace-pop__title">
            {editor.mode === 'add'
              ? t('session:workspace.scripts.addTitle')
              : t('session:workspace.scripts.editTitle')}
          </span>
        </div>

        <div className="ks-workspace-form__body">
          <label className="ks-workspace-form__field">
            <span className="ks-workspace-form__label">
              {t('session:workspace.scripts.nameLabel')}
            </span>
            <Input
              autoFocus
              value={editor.name}
              maxLength={PROJECT_SCRIPT_NAME_MAX}
              placeholder={t('session:workspace.scripts.namePlaceholder')}
              onChange={(event) => {
                setEditor({ ...editor, name: event.target.value })
                if (formError) setFormError(null)
              }}
            />
          </label>

          <div className="ks-workspace-form__field">
            <span className="ks-workspace-form__label">
              {t('session:workspace.scripts.iconLabel')}
            </span>
            <div
              className="ks-workspace-icon-grid"
              role="group"
              aria-label={t('session:workspace.scripts.iconLabel')}
            >
              {PROJECT_SCRIPT_ICONS.map((iconName) => {
                const active = editor.icon === iconName
                return (
                  <button
                    key={iconName}
                    type="button"
                    aria-label={t(`session:workspace.scripts.icons.${iconName}`)}
                    aria-pressed={active}
                    title={t(`session:workspace.scripts.icons.${iconName}`)}
                    className={cn(
                      'ks-workspace-icon-btn',
                      active && 'ks-workspace-icon-btn--active',
                    )}
                    onClick={() => setEditor({ ...editor, icon: iconName })}
                  >
                    <ScriptIcon icon={iconName} size={14} />
                  </button>
                )
              })}
            </div>
          </div>

          <label className="ks-workspace-form__field">
            <span className="ks-workspace-form__label">
              {t('session:workspace.scripts.commandLabel')}
            </span>
            <Textarea
              rows={3}
              value={editor.command}
              maxLength={PROJECT_SCRIPT_COMMAND_MAX}
              placeholder={t('session:workspace.scripts.commandPlaceholder')}
              className="min-h-18 resize-none font-mono text-xs"
              onKeyDown={handleCommandKeyDown}
              onChange={(event) => {
                setEditor({ ...editor, command: event.target.value })
                if (formError) setFormError(null)
              }}
            />
          </label>

          {formError ? (
            <p role="alert" className="ks-workspace-form__error">
              {formError}
            </p>
          ) : (
            <p className="ks-workspace-form__hint">
              {t('session:workspace.scripts.runDirHint', { name: model.cwdName })}
            </p>
          )}
        </div>

        <div className="ks-workspace-form__foot">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={savingScripts}
            onClick={() => {
              setEditor(null)
              setFormError(null)
            }}
          >
            {t('session:workspace.scripts.cancel')}
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={savingScripts || editor.name.trim() === '' || editor.command.trim() === ''}
          >
            {editor.mode === 'add'
              ? t('session:workspace.scripts.saveAdd')
              : t('session:workspace.scripts.saveEdit')}
          </Button>
        </div>
      </form>
    )
  }

  const primaryOpenLabel =
    defaultTarget.kind === 'file-manager'
      ? t('session:workspace.openIn.fileManagerAction', { name: fmName })
      : t('session:workspace.openIn.appAction', { name: defaultTarget.app.name })

  return (
    <>
      {showHeader && (
        <div className="ks-workspace-pop__head">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="ks-workspace-pop__title truncate">
                {model.isMultiFolder ? t('session:workspace.title') : model.cwdName}
              </span>
              {model.worktreeBranch && (
                <span className="ks-workspace-pop__tag" title={model.worktreeBranch}>
                  worktree
                </span>
              )}
            </div>
            <div className="ks-workspace-pop__path font-mono" title={model.targetFolder}>
              {model.cwdLocation}
            </div>
            {model.worktreeBranch && (
              <div className="ks-workspace-pop__branch">
                <Glyph icon={WORKTREE_ICON} size={12} className="shrink-0" />
                <span className="truncate">
                  {t('session:worktree.inWorktree', { branch: model.worktreeBranch })}
                </span>
              </div>
            )}
          </div>
          {model.isMultiFolder && (
            <span
              className={cn(
                'ks-workspace-pop__mode shrink-0',
                model.readOnly
                  ? 'ks-workspace-pop__mode--readonly'
                  : 'ks-workspace-pop__mode--writable',
              )}
            >
              {model.readOnly ? t('session:workspace.readOnly') : t('session:workspace.writable')}
            </span>
          )}
        </div>
      )}

      {model.canOpenExternal && (
        <div className="ks-workspace-section" data-workspace-open-section="">
          <div className="ks-workspace-open-split">
            <button
              type="button"
              className="ks-workspace-open-split__main"
              onClick={() => void openWithTarget(defaultTarget)}
            >
              {defaultTarget.kind === 'file-manager' ? (
                <Glyph icon={FolderOpenIcon} size={14} className="shrink-0 text-icon" />
              ) : (
                <ExternalAppIcon app={defaultTarget.app} />
              )}
              <span className="min-w-0 flex-1 truncate">{primaryOpenLabel}</span>
            </button>
            <button
              type="button"
              aria-label={t('session:workspace.openIn.chooseTarget')}
              aria-expanded={pickerOpen}
              className="ks-workspace-open-split__toggle"
              onClick={() => setPickerOpen((prev) => !prev)}
            >
              <Glyph
                icon={pickerOpen ? ArrowUp01Icon : ArrowDown01Icon}
                size={12}
                className="shrink-0"
              />
            </button>
          </div>

          {pickerOpen && (
            <div ref={glideTargets} className="ks-workspace-open-list" data-workspace-open-list="">
              <div className="ks-workspace-open-list__group">
                <div className="ks-workspace-open-list__label">
                  {t('session:workspace.openIn.groupFileManager')}
                </div>
                <button
                  type="button"
                  className="ks-workspace-open-item"
                  onClick={() =>
                    void openWithTarget({ kind: 'file-manager', id: FILE_MANAGER_TARGET_ID })
                  }
                >
                  <Glyph icon={FolderOpenIcon} size={14} className="shrink-0 text-icon" />
                  <span className="min-w-0 flex-1 truncate">{fmName}</span>
                  {defaultTarget.id === FILE_MANAGER_TARGET_ID && (
                    <Glyph icon={Tick02Icon} size={12} className="ks-workspace-open-item__check" />
                  )}
                </button>
              </div>

              {editorError ? (
                <div className="ks-workspace-open-list__state">{editorError}</div>
              ) : editorList === null ? (
                <div className="ks-workspace-open-list__state">
                  {t('sidebar:row.findingEditors')}
                </div>
              ) : (
                <>
                  {grouped.editors.length > 0 && (
                    <div className="ks-workspace-open-list__group">
                      <div className="ks-workspace-open-list__label">
                        {t('session:workspace.openIn.groupEditors')}
                      </div>
                      {grouped.editors.map((app) => (
                        <button
                          key={app.id}
                          type="button"
                          className="ks-workspace-open-item"
                          onClick={() => void openWithTarget({ kind: 'app', id: app.id, app })}
                        >
                          <ExternalAppIcon app={app} />
                          <span className="min-w-0 flex-1 truncate">{app.name}</span>
                          {defaultTarget.id === app.id && (
                            <Glyph
                              icon={Tick02Icon}
                              size={12}
                              className="ks-workspace-open-item__check"
                            />
                          )}
                        </button>
                      ))}
                    </div>
                  )}

                  {grouped.terminals.length > 0 && (
                    <div className="ks-workspace-open-list__group">
                      <div className="ks-workspace-open-list__label">
                        {t('session:workspace.openIn.groupTerminals')}
                      </div>
                      {grouped.terminals.map((app) => (
                        <button
                          key={app.id}
                          type="button"
                          className="ks-workspace-open-item"
                          onClick={() => void openWithTarget({ kind: 'app', id: app.id, app })}
                        >
                          <ExternalAppIcon app={app} />
                          <span className="min-w-0 flex-1 truncate">{app.name}</span>
                          {defaultTarget.id === app.id && (
                            <Glyph
                              icon={Tick02Icon}
                              size={12}
                              className="ks-workspace-open-item__check"
                            />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}

              <div className="ks-workspace-open-list__footer">
                <button
                  type="button"
                  className="ks-workspace-open-item"
                  onClick={() => void chooseCustomApp()}
                >
                  <Glyph icon={FolderOpenIcon} size={14} className="shrink-0 text-icon" />
                  <span className="min-w-0 flex-1 truncate">{t('sidebar:row.chooseApp')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {model.ownerProjectPath !== null && (
        <div className="ks-workspace-section" data-workspace-scripts-section="">
          <div className="ks-workspace-section__head">
            <span className="ks-workspace-section__title">
              {t('session:workspace.scripts.title')}
              {model.scripts.length > 0 && (
                <span className="ks-workspace-section__count tabular">{model.scripts.length}</span>
              )}
            </span>
            {model.canEditScripts && model.scripts.length < MAX_PROJECT_SCRIPTS && (
              <button
                type="button"
                className="ks-workspace-section__add"
                disabled={savingScripts}
                onClick={openAddForm}
              >
                <Glyph icon={PlusSignIcon} size={12} />
                <span>{t('session:workspace.scripts.addShort')}</span>
              </button>
            )}
          </div>

          {model.scripts.length === 0 ? (
            <div className="ks-workspace-scripts-empty">
              <p className="ks-workspace-scripts-empty__text">
                {t('session:workspace.scripts.empty')}
              </p>
              {model.canEditScripts && (
                <button
                  type="button"
                  className="ks-workspace-scripts-empty__btn"
                  disabled={savingScripts}
                  onClick={openAddForm}
                >
                  <Glyph icon={PlusSignIcon} size={12} />
                  <span>{t('session:workspace.scripts.addButton')}</span>
                </button>
              )}
            </div>
          ) : (
            <GlideList rows=".ks-workspace-script-row" className="ks-workspace-scripts-list">
              {model.scripts.map((script, index) => {
                const running = runningScriptId === script.id
                return (
                  <div key={script.id} className="ks-workspace-script-row">
                    <button
                      type="button"
                      className="ks-workspace-script-row__run"
                      disabled={!model.canRunScripts || runningScriptId !== null}
                      title={
                        model.canRunScripts
                          ? `${script.name} · ${script.command}`
                          : t('session:workspace.scripts.runDisabled')
                      }
                      onClick={() => void runScript(script)}
                    >
                      <span className="ks-workspace-script-row__icon">
                        {running ? (
                          <TurnDots phase="working" className="size-3" />
                        ) : (
                          <ScriptIcon icon={script.icon} size={13} />
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="ks-workspace-script-row__name">{script.name}</span>
                        <span className="ks-workspace-script-row__cmd font-mono">
                          {script.command}
                        </span>
                      </span>
                    </button>

                    {model.canEditScripts && (
                      <div className="ks-workspace-script-row__actions">
                        {model.scripts.length > 1 && (
                          <>
                            <button
                              type="button"
                              className="ks-workspace-script-act"
                              aria-label={t('session:workspace.scripts.moveUp')}
                              title={t('session:workspace.scripts.moveUp')}
                              disabled={index === 0 || savingScripts}
                              onClick={() => void handleMoveScript(script.id, 'up')}
                            >
                              <Glyph icon={ArrowUp01Icon} size={12} />
                            </button>
                            <button
                              type="button"
                              className="ks-workspace-script-act"
                              aria-label={t('session:workspace.scripts.moveDown')}
                              title={t('session:workspace.scripts.moveDown')}
                              disabled={index === model.scripts.length - 1 || savingScripts}
                              onClick={() => void handleMoveScript(script.id, 'down')}
                            >
                              <Glyph icon={ArrowDown01Icon} size={12} />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="ks-workspace-script-act"
                          aria-label={t('session:workspace.scripts.edit')}
                          title={t('session:workspace.scripts.edit')}
                          disabled={savingScripts}
                          onClick={() => openEditForm(script)}
                        >
                          <Glyph icon={PencilEdit02Icon} size={12} />
                        </button>
                        <button
                          type="button"
                          className="ks-workspace-script-act ks-workspace-script-act--danger"
                          aria-label={t('session:workspace.scripts.delete')}
                          title={t('session:workspace.scripts.delete')}
                          disabled={savingScripts}
                          onClick={() => void handleDeleteScript(script)}
                        >
                          <Glyph icon={Delete02Icon} size={12} />
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </GlideList>
          )}
        </div>
      )}

      {model.isMultiFolder && (
        <div className="ks-workspace-section ks-workspace-section--folders">
          <div className="ks-workspace-section__head">
            <span className="ks-workspace-section__title">
              {t('session:workspace.foldersTitle')}
            </span>
          </div>

          {model.limitedToCwd && (
            <div role="status" className="ks-workspace-pop__warn" data-workspace-warning="">
              <Glyph icon={Alert02Icon} size={14} className="mt-0.5 shrink-0" />
              <span>{t('session:workspace.cwdOnlyHint', { agent: model.agentLabel })}</span>
            </div>
          )}

          {model.unverifiedAcp && (
            <div role="status" className="ks-workspace-pop__note">
              <span>{t('session:workspace.acpDependsHint', { agent: model.agentLabel })}</span>
            </div>
          )}

          <div className="ks-workspace-pop__list">
            {model.rows.map((row) => {
              const accessTag =
                row.kind === 'primary'
                  ? t('session:workspace.primary')
                  : row.kind === 'subdir'
                    ? t('session:workspace.insideCwd')
                    : model.limitedToCwd
                      ? t('session:workspace.notGranted')
                      : t('session:workspace.granted')
              return (
                <div
                  key={row.path}
                  className={cn(
                    'ks-workspace-pop__row',
                    row.kind === 'extra' && model.limitedToCwd && 'ks-workspace-pop__row--dim',
                  )}
                >
                  <Glyph
                    icon={row.git ? Book02Icon : Folder01Icon}
                    size={13}
                    className="mt-0.5 shrink-0 text-tertiary"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="ks-workspace-pop__name-line">
                      <span className="ks-workspace-pop__name" title={row.name}>
                        {row.name}
                      </span>
                      <span
                        className={cn(
                          'ks-workspace-pop__tag',
                          row.kind === 'primary' && 'ks-workspace-pop__tag--primary',
                          row.kind === 'extra' &&
                            model.limitedToCwd &&
                            'ks-workspace-pop__tag--warn',
                        )}
                      >
                        {accessTag}
                      </span>
                    </div>
                    <div className="ks-workspace-pop__path font-mono" title={row.path}>
                      {row.location}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </>
  )
}
