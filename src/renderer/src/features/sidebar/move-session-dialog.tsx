import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@renderer/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { InputGroupAddon } from '@renderer/components/ui/input-group'
import { Glyph } from '@renderer/features/shell/glyph'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { hostPath } from '@renderer/lib/host-paths'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { formatImportCwd } from './import-sessions-model'
import {
  closeMoveSession,
  currentProjectOf,
  moveBlockOf,
  moveBlockReason,
  moveSession,
  moveTargets,
  useMoveSessionStore,
  type MoveSessionRequest,
} from './move-session-model'

/** The row of No project; no folder path is empty. */
const NO_PROJECT = ''

/** Where a session can move, mounted once for the window. */
export function MoveSessionDialog() {
  const { t } = useTranslation('sidebar')
  const request = useMoveSessionStore((s) => s.request)
  // The last request stays drawn while the dialog closes.
  const [shown, setShown] = useState<MoveSessionRequest | null>(null)
  if (request && request !== shown) setShown(request)
  const summary = useSessionsStore((s) => (shown ? s.byId[shown.sessionId] : undefined))
  const projects = useProjectsStore((s) => s.projects)
  const current = summary ? currentProjectOf(summary, projects) : null
  const popup = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!request) return
    // The menu that asked gives the focus back to its row as it closes, after the dialog took it:
    // the search field takes it back once, until the user acts.
    const stop = () => {
      document.removeEventListener('focusin', back)
      document.removeEventListener('pointerdown', stop, true)
      document.removeEventListener('keydown', stop, true)
    }
    const back = (event: FocusEvent) => {
      const own = popup.current
      if (!own || own.contains(event.target as Node)) return
      stop()
      own.querySelector<HTMLInputElement>('input')?.focus()
    }
    document.addEventListener('focusin', back)
    document.addEventListener('pointerdown', stop, true)
    document.addEventListener('keydown', stop, true)
    return stop
  }, [request])
  return (
    <Dialog
      open={!!request && !!summary}
      onOpenChange={(open) => !open && shown && closeMoveSession(shown)}
    >
      <DialogContent
        ref={popup}
        // The search field takes the focus, so typing narrows the list and Enter moves.
        initialFocus={() => popup.current?.querySelector<HTMLInputElement>('input') ?? true}
        showCloseButton
        className="flex max-h-[min(560px*var(--ui-scale),85svh,var(--dialog-room))] flex-col"
      >
        <DialogHeader>
          <DialogTitle>{t('move.title')}</DialogTitle>
          <DialogDescription className="truncate">
            {summary ? sessionTitle(summary) : ''}
          </DialogDescription>
          {summary && (
            <p
              className="truncate text-xs text-muted-foreground"
              title={summary.scratch ? undefined : hostPath(summary.projectPath)}
            >
              {t('move.current', {
                project:
                  current?.name ??
                  (summary.scratch ? t('project.noProject') : hostPath(summary.projectPath)),
              })}
            </p>
          )}
        </DialogHeader>
        {shown && summary && <MoveTargetList key={shown.sessionId} request={shown} />}
      </DialogContent>
    </Dialog>
  )
}

function MoveTargetList({ request }: { request: MoveSessionRequest }) {
  const { t } = useTranslation('sidebar')
  const summary = useSessionsStore((s) => s.byId[request.sessionId])
  // Recomputed with the sessions, so a turn that starts while the dialog is open blocks the move.
  const block = useSessionsStore(() => (summary ? moveBlockOf(summary) : null))
  const projects = useProjectsStore((s) => s.projects)
  const [query, setQuery] = useState('')
  const [moving, setMoving] = useState(false)
  const highlighted = useRef<string | undefined>(undefined)

  const targets = useMemo(
    () => (summary ? moveTargets(summary, projects) : []),
    [summary, projects],
  )
  const byPath = useMemo(() => new Map(targets.map((p) => [p.path, p])), [targets])
  const values = useMemo(() => {
    const paths = targets.map((p) => p.path)
    const rest = summary?.scratch ? paths : [...paths, NO_PROJECT]
    const first = request.droppedOn === null ? NO_PROJECT : request.droppedOn
    // The project a drag let go on leads, so Enter moves it there.
    return first !== undefined && rest.includes(first)
      ? [first, ...rest.filter((value) => value !== first)]
      : rest
  }, [targets, summary?.scratch, request.droppedOn])

  if (!summary) return null
  const label = (value: string): string =>
    value === NO_PROJECT ? t('project.noProject') : (byPath.get(value)?.name ?? '')
  const needleOf = (typed: string): string => typed.trim().toLowerCase()
  const spellings = (path: string): string => `${hostPath(path)} ${formatImportCwd(path)}`
  const ownMatch = (value: string, needle: string): boolean =>
    `${label(value)} ${value === NO_PROJECT ? '' : spellings(value)}`.toLowerCase().includes(needle)
  // Another spelling of a project's folder, as a link gives it, finds that project: the row then
  // shows that spelling, so the user sees why it matched.
  const aliasMatch = (value: string, needle: string): string | undefined =>
    !needle || ownMatch(value, needle)
      ? undefined
      : byPath.get(value)?.aliases?.find((alias) => spellings(alias).toLowerCase().includes(needle))
  const matches = (value: string, typed: string): boolean => {
    const needle = needleOf(typed)
    return ownMatch(value, needle) || aliasMatch(value, needle) !== undefined
  }
  const choose = (value: string | null) => {
    if (value === null || moving || block) return
    const project: Project | null = value === NO_PROJECT ? null : (byPath.get(value) ?? null)
    if (value !== NO_PROJECT && !project) return
    setMoving(true)
    void moveSession(summary.id, project).then((moved) => {
      if (moved) closeMoveSession(request)
      else setMoving(false)
    })
  }
  // Nothing is highlighted before the first key, so Enter on an untouched list takes the first
  // target that can be picked: the project a drag let go on, when there was one.
  const enterFirst = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (highlighted.current !== undefined) return
    const first = values.find(
      (value) =>
        matches(value, query) && (value === NO_PROJECT || byPath.get(value)?.missing !== true),
    )
    if (first === undefined) return
    event.preventDefault()
    choose(first)
  }

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <Combobox
        inline
        open
        autoHighlight
        onItemHighlighted={(value) => (highlighted.current = value)}
        items={values}
        value={null}
        inputValue={query}
        onInputValueChange={setQuery}
        onValueChange={choose}
        itemToStringLabel={label}
        filter={matches}
        disabled={moving}
      >
        <ComboboxInput
          showTrigger={false}
          placeholder={t('move.search')}
          aria-label={t('move.search')}
          spellCheck={false}
          onKeyDown={enterFirst}
          className="h-8 shrink-0 rounded-md border-0 bg-subtle shadow-none data-[control-focus-visible]:shadow-none"
        >
          <InputGroupAddon>
            <Glyph icon={Search01Icon} className="size-3.5" />
          </InputGroupAddon>
        </ComboboxInput>
        <ComboboxEmpty className="flex justify-center py-6 text-tertiary empty:hidden">
          {values.length === 0 ? t('move.empty') : t('move.noMatch', { query: query.trim() })}
        </ComboboxEmpty>
        <ComboboxList
          aria-label={t('move.title')}
          aria-busy={moving}
          className="-mx-1 max-h-[min(320px*var(--ui-scale),50svh)] p-0 data-empty:hidden"
        >
          {(value: string) => {
            if (value === NO_PROJECT) {
              return (
                <ComboboxItem key={value} value={value} disabled={!!block} className="pr-2">
                  <Glyph icon={NO_PROJECT_ICON} className="kettu-menu-mark" />
                  <span className="min-w-0 flex-1 truncate">{t('project.noProject')}</span>
                </ComboboxItem>
              )
            }
            const project = byPath.get(value)
            if (!project) return null
            const alias = aliasMatch(value, needleOf(query))
            const shown = alias ?? value
            return (
              <ComboboxItem
                key={value}
                value={value}
                disabled={!!block || project.missing}
                title={alias ? `${hostPath(alias)}\n${hostPath(value)}` : hostPath(value)}
                className="pr-2"
              >
                <span className="kettu-menu-mark">
                  <ProjectMark
                    icon={project.icon}
                    repo={isProjectRepository(project)}
                    folderSize={17}
                  />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{project.name}</span>
                  <span className="truncate font-mono text-xs text-tertiary">
                    {formatImportCwd(shown)}
                  </span>
                </span>
                {project.missing && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t('move.missing')}
                  </span>
                )}
              </ComboboxItem>
            )
          }}
        </ComboboxList>
      </Combobox>
      {block ? (
        <DialogNote tone="warn">{moveBlockReason(block)}</DialogNote>
      ) : (
        <p className="text-hint text-secondary">{t('move.note')}</p>
      )}
    </div>
  )
}
