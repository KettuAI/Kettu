import { useId, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import {
  Folder01Icon,
  FolderAddIcon,
  Search01Icon,
  CursorTextIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { sameProjectPath } from '@shared/project-ownership'
import { GlideList } from '@renderer/components/glide-list'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { isProjectArchived, useProjectsStore } from '@renderer/stores/projects'
import { availableSuggestedFolders, validateAdditionalFolder } from './folders-model'
import { ErrorLine } from './parts'

const ITEM = '[data-add-folder-item]'

/** The one way to add a folder: another project, a workspace file's folder, or any other. */
export function AddFolderMenu({
  project,
  folders,
  trigger,
  onAdd,
}: {
  project: Project
  folders: readonly string[]
  trigger: ReactElement
  onAdd: (path: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [browsing, setBrowsing] = useState(false)
  const hostId = hostOfPath(project.path)

  const add = (path: string) => {
    setOpen(false)
    onAdd(path)
  }
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={trigger} />
        <PopoverContent align="end" sideOffset={6} className="kettu-ps-add">
          {open && (
            <Choices
              project={project}
              folders={folders}
              onAdd={add}
              onBrowse={() => {
                setOpen(false)
                setBrowsing(true)
              }}
            />
          )}
        </PopoverContent>
      </Popover>
      {hostId !== null && (
        <HostFolderDialog
          hostId={hostId}
          open={browsing}
          onOpenChange={setBrowsing}
          pickOnly
          onOpened={(path) => {
            setBrowsing(false)
            const checked = validateAdditionalFolder(path, project, folders)
            if (checked.ok) onAdd(checked.path)
          }}
        />
      )}
    </>
  )
}

function Choices({
  project,
  folders,
  onAdd,
  onBrowse,
}: {
  project: Project
  folders: readonly string[]
  onAdd: (path: string) => void
  onBrowse: () => void
}) {
  const { t } = useTranslation('sidebar')
  const headingId = useId()
  const list = useRef<HTMLDivElement>(null)
  const projects = useProjectsStore((s) => s.projects)
  const [query, setQuery] = useState('')
  const [path, setPath] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const hostId = hostOfPath(project.path)
  const others = projects.filter(
    (other) =>
      hostOfPath(other.path) === hostId &&
      !isProjectArchived(other) &&
      !other.missing &&
      !folders.some((folder) => sameProjectPath(folder, other.path)),
  )
  const wanted = query.trim().toLowerCase()
  const matching = others.filter(
    (other) =>
      other.name.toLowerCase().includes(wanted) ||
      (wanted.length > 2 && hostPath(other.path).toLowerCase().includes(wanted)),
  )
  const suggested = wanted ? [] : availableSuggestedFolders(project, folders)

  const add = (raw: string) => {
    const checked = validateAdditionalFolder(raw, project, folders)
    if (checked.ok) return onAdd(checked.path)
    setError(
      checked.error.kind === 'duplicate'
        ? t('projectSettings.folders.duplicate')
        : t('projectSettings.folders.badPath'),
    )
  }
  const choose = async () => {
    if (hostId !== null) return onBrowse()
    try {
      const picked = await window.kettu.dialogs.openProject()
      if (picked) add(picked)
    } catch (failure) {
      setError(errorMessage(failure))
    }
  }

  if (path !== null) {
    return (
      <>
        <form
          className="kettu-ps-add__path"
          onSubmit={(event) => {
            event.preventDefault()
            add(path)
          }}
        >
          <Input
            autoFocus
            value={path}
            placeholder="/path/to/folder"
            aria-label={t('projectSettings.folders.enterPath')}
            aria-invalid={error !== null || undefined}
            spellCheck={false}
            autoComplete="off"
            className="h-7 min-w-0 flex-1 font-mono text-code"
            onChange={(event) => {
              setPath(event.target.value)
              setError(null)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== 'Escape') return
              event.preventDefault()
              event.stopPropagation()
              setPath(null)
              setError(null)
            }}
          />
          <Button type="submit" size="md" disabled={path.trim() === ''}>
            {t('projectSettings.folders.addPath')}
          </Button>
        </form>
        {error && <ErrorLine>{error}</ErrorLine>}
      </>
    )
  }

  // The arrow keys go through the rows from the search field on, as in a menu.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    if (event.nativeEvent.isComposing) return
    const items = [...(list.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])]
    if (items.length === 0) return
    event.preventDefault()
    const at = items.indexOf(document.activeElement as HTMLElement)
    const step = event.key === 'ArrowDown' ? 1 : -1
    if (at === 0 && step === -1) list.current?.querySelector('input')?.focus()
    else items[at === -1 && step === -1 ? items.length - 1 : (at + step) % items.length]?.focus()
  }

  return (
    <div ref={list} onKeyDown={onKeyDown}>
      <GlideList rows={ITEM}>
        {others.length > 0 && (
          <>
            <label className="kettu-ps-add__search">
              <Glyph icon={Search01Icon} size={14} />
              <input
                autoFocus
                value={query}
                placeholder={t('projectSettings.folders.search')}
                aria-label={t('projectSettings.folders.search')}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  const [only] = matching
                  if (wanted && only) onAdd(only.path)
                }}
              />
            </label>
            <div className="kettu-ps-add__heading" id={headingId}>
              {t('projectSettings.folders.yours')}
            </div>
            {matching.length === 0 ? (
              <p className="kettu-ps-add__none">{t('projectSettings.folders.noProject')}</p>
            ) : (
              <div role="group" aria-labelledby={headingId} className="kettu-ps-add__projects">
                {matching.map((other) => (
                  <Item
                    key={other.path}
                    title={hostPath(other.path)}
                    icon={
                      <ProjectMark icon={other.icon} repo={isProjectRepository(other)} size={18} />
                    }
                    label={other.name}
                    onClick={() => onAdd(other.path)}
                  />
                ))}
              </div>
            )}
          </>
        )}
        {suggested.length > 0 && (
          <>
            <div className="kettu-ps-add__heading">
              {t('projectSettings.folders.fromWorkspace')}
            </div>
            {suggested.map((folder) => (
              <Item
                key={folder.path}
                title={hostPath(folder.path)}
                icon={<Glyph icon={Folder01Icon} size={16} />}
                label={folder.name}
                onClick={() => add(folder.path)}
              />
            ))}
          </>
        )}
        {(others.length > 0 || suggested.length > 0) && <hr />}
        {/* A browser has no folder dialog of the computer it is connected to. */}
        {(hostId !== null || !isWeb) && (
          <Item
            icon={<Glyph icon={FolderAddIcon} size={16} />}
            label={t('projectSettings.folders.choose')}
            onClick={() => void choose()}
          />
        )}
        <Item
          icon={<Glyph icon={CursorTextIcon} size={16} />}
          label={t('projectSettings.folders.enterPath')}
          onClick={() => {
            setPath('')
            setError(null)
          }}
        />
      </GlideList>
      {error && <ErrorLine>{error}</ErrorLine>}
    </div>
  )
}

function Item({
  icon,
  label,
  title,
  onClick,
}: {
  icon: ReactElement
  label: string
  title?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      data-add-folder-item=""
      className="kettu-ps-add__item"
      title={title}
      onClick={onClick}
    >
      <span className="kettu-ps__icon">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  )
}
