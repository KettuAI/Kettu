import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Folder01Icon,
  FolderAddIcon,
  FolderRemoveIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { ARTIFACT_FOLDER_NAME_CHARS, artifactFolderName } from '@shared/artifact-shelf'
import { Icon } from '@renderer/components/affect/app-shell'
import { rowGlide } from '@renderer/lib/row-glide'
import { foldForMatch } from './model'
import { createFolder, moveArtifacts } from './shelf-actions'
import { folderNamed } from './shelf-model'
import { useShelved } from './use-shelved'
import './shelf.css'

const ROW = '.k-af-pick__row'
const glide = rowGlide(ROW)

/** From this many folders on, the list has a search field. */
const SEARCH_FROM = 6

/**
 * Where to put artifacts: the folders, out of theirs, or a new one, which is named here. In a
 * card's menus, over the selection's bar and where dragged cards are dropped.
 */
export function FolderPicker({
  ids,
  naming: startNaming = false,
  focus = false,
  onDone,
  onMoved,
}: {
  ids: readonly string[]
  /** Opens on the new folder's name. */
  naming?: boolean
  /** Takes the focus as it opens, where no menu leads into it. */
  focus?: boolean
  onDone: () => void
  /** After they went somewhere, not when nothing was picked. */
  onMoved?: () => void
}) {
  const { t } = useTranslation('artifacts')
  const { folders, folderOf } = useShelved()
  const box = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [naming, setNaming] = useState(startNaming)
  const wanted = foldForMatch(query.trim())
  const shown = wanted
    ? folders.filter((folder) => foldForMatch(folder.name).includes(wanted))
    : folders
  const inside = ids.some((id) => folderOf.has(id))
  const [first] = ids
  const only = first !== undefined && ids.every((id) => folderOf.get(id) === folderOf.get(first))
  const current = only ? folderOf.get(first) : undefined

  const pick = (run: () => void) => (): void => {
    onDone()
    run()
    onMoved?.()
  }
  // The arrow keys go through the rows from the search field on, as in a menu.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const inField = event.target instanceof HTMLInputElement
    // The menu around it has keys of its own for letters and arrows.
    if (inField && event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation()
    if (event.key === 'ArrowLeft' && !inField) {
      // Back to the menu's own row, which this opened from.
      const row = box.current?.closest('.ui-as-menu__sub')?.querySelector<HTMLElement>('button')
      if (!row) return
      event.preventDefault()
      event.stopPropagation()
      row.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const rows = [...(box.current?.querySelectorAll<HTMLElement>(ROW) ?? [])]
    if (rows.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const at = rows.indexOf(document.activeElement as HTMLElement)
    const step = event.key === 'ArrowDown' ? 1 : -1
    const field = box.current?.querySelector('input')
    if (at === 0 && step === -1 && field) field.focus()
    else rows[at === -1 && step === -1 ? rows.length - 1 : (at + step) % rows.length]?.focus()
  }

  if (naming) {
    return (
      <div className="k-af-pick" onKeyDown={onKeyDown}>
        <FolderNameField
          className="k-af-pick__name"
          value={wanted && shown.length === 0 ? query.trim() : ''}
          folders={folders}
          onSave={(name) => pick(() => void createFolder(name, ids))()}
          onCancel={startNaming ? onDone : () => setNaming(false)}
        />
        <p className="k-af-pick__hint">{t('folder.nameHint')}</p>
      </div>
    )
  }
  return (
    <div ref={box} className="k-af-pick" role="menu" onKeyDown={onKeyDown}>
      {folders.length >= SEARCH_FROM && (
        <label className="k-af-pick__search">
          <Icon icon={Search01Icon} size={14} />
          <input
            type="text"
            autoFocus={focus}
            value={query}
            placeholder={t('folder.search')}
            aria-label={t('folder.search')}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
              event.preventDefault()
              const [best] = shown
              if (wanted && best) pick(() => moveArtifacts(ids, best))()
            }}
          />
        </label>
      )}
      <div ref={glide} className="k-af-pick__rows">
        {shown.length > 0 && (
          <div className="k-af-pick__folders">
            {shown.map((folder) => (
              <Row
                key={folder.id}
                icon={<Icon icon={Folder01Icon} size={15} />}
                label={folder.name}
                end={
                  folder === current ? (
                    <Icon icon={Tick02Icon} size={14} />
                  ) : (
                    <span className="k-af-pick__n">{folder.artifacts.length}</span>
                  )
                }
                checked={folder === current}
                onClick={pick(() => {
                  if (folder !== current) moveArtifacts(ids, folder)
                })}
              />
            ))}
          </div>
        )}
        {wanted && shown.length === 0 && (
          <p className="k-af-pick__hint">{t('folder.noMatch', { query: query.trim() })}</p>
        )}
        {folders.length > 0 && <span className="k-af-pick__sep" role="separator" />}
        {inside && (
          <Row
            icon={<Icon icon={FolderRemoveIcon} size={15} />}
            label={t('folder.moveOut')}
            onClick={pick(() => moveArtifacts(ids, null))}
          />
        )}
        <Row
          icon={<Icon icon={FolderAddIcon} size={15} />}
          label={t('folder.newEllipsis')}
          onClick={() => setNaming(true)}
        />
      </div>
    </div>
  )
}

function Row({
  icon,
  label,
  end,
  checked,
  onClick,
}: {
  icon: ReactNode
  label: string
  end?: ReactNode
  checked?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={checked}
      tabIndex={-1}
      className="k-af-pick__row"
      title={label}
      onClick={onClick}
    >
      {icon}
      <span className="k-af-pick__label">{label}</span>
      {end}
    </button>
  )
}

/**
 * A folder's name as it is typed: Enter or leaving the field keeps it, Escape does not. One that
 * another folder has is said so, and not kept.
 */
export function FolderNameField({
  value,
  folders,
  except,
  className,
  onSave,
  onCancel,
}: {
  value: string
  folders: Parameters<typeof folderNamed>[0]
  /** The folder being renamed. */
  except?: Parameters<typeof folderNamed>[2]
  className?: string
  onSave: (name: string) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('artifacts')
  const [text, setText] = useState(value)
  const done = useRef(false)
  const name = artifactFolderName(text)
  const taken = name !== null && folderNamed(folders, name, except) !== null
  const finish = (keep: boolean): void => {
    if (done.current) return
    done.current = true
    if (keep && name !== null && !taken && name !== except?.name) onSave(name)
    else onCancel()
  }
  return (
    <span className="k-af-name" data-taken={taken || undefined}>
      <input
        // The user has just asked for it, by a button or a menu.
        autoFocus
        type="text"
        className={className}
        value={text}
        maxLength={ARTIFACT_FOLDER_NAME_CHARS}
        placeholder={t('folder.namePlaceholder')}
        aria-label={t('folder.name')}
        aria-invalid={taken || undefined}
        spellCheck={false}
        autoComplete="off"
        onFocus={(event) => event.target.select()}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
            if (name !== null && !taken) finish(true)
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            finish(false)
          }
        }}
        onBlur={() => finish(true)}
      />
      {taken && (
        <span role="alert" className="k-af-name__taken">
          {t('folder.nameTaken')}
        </span>
      )}
    </span>
  )
}
