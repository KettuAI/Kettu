import {
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  ArrowLeft01Icon,
  CheckmarkSquare02Icon,
  FolderRemoveIcon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { moveFocusAmong } from './card-focus'
import { FolderNameField } from './folder-picker'
import type { ArtifactKind } from './model'
import type { Folder } from './shelf-model'
import './shelf.css'

/** A folder of paper, with a slip of each kind its latest artifacts are. */
export function FolderPicture({
  kinds,
  large = false,
}: {
  kinds: readonly ArtifactKind[]
  large?: boolean
}) {
  return (
    <span aria-hidden className="k-af-pic" data-large={large || undefined}>
      {kinds.map((kind, i) => (
        <i
          key={i}
          className="k-af-pic__slip"
          data-kind={kind}
          style={{ '--n': i } as CSSProperties}
        />
      ))}
      <span className="k-af-pic__front" />
    </span>
  )
}

export interface FolderMenu {
  onRename: () => void
  onSelectAll: () => void
  onDissolve: () => void
}

function useFolderMenu(folder: Folder, menu: FolderMenu): MenuItem[] {
  const { t } = useTranslation('artifacts')
  return [
    { label: t('folder.rename'), icon: PencilEdit02Icon, onSelect: menu.onRename },
    {
      label: t('folder.selectAll'),
      icon: CheckmarkSquare02Icon,
      disabled: folder.artifacts.length === 0,
      onSelect: menu.onSelectAll,
    },
    {
      label: t('folder.dissolve'),
      icon: FolderRemoveIcon,
      divider: true,
      onSelect: menu.onDissolve,
    },
  ]
}

function FolderMore({
  folder,
  menu,
  className,
}: {
  folder: Folder
  menu: FolderMenu
  className: string
}) {
  const { t } = useTranslation('artifacts')
  return (
    <Dropdown
      align="end"
      items={useFolderMenu(folder, menu)}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className={className}
          aria-label={t('folder.more', { name: folder.name })}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <Icon icon={MoreHorizontalIcon} size={15} />
        </button>
      )}
    />
  )
}

/** How a tile lies while another is dragged past it, in columns and rows from its own place. */
export interface TileShift {
  columns: number
  rows: number
}

/** The folders as tiles on the cards' columns, one Tab stop that the arrow keys go through. */
export function FolderTiles({
  folders,
  renaming,
  creating,
  canChange,
  over,
  held,
  shiftOf,
  menuOf,
  onOpen,
  onRename,
  onCreate,
  onCancel,
}: {
  folders: readonly Folder[]
  /** The folder whose name is being typed. */
  renaming: string | null
  /** A new folder is being named, after the others. */
  creating: boolean
  canChange: (folder: Folder) => boolean
  /** The folder dragged cards would go into. */
  over: string | null
  /** The folder being dragged, whose place stays empty. */
  held: string | null
  shiftOf: (index: number) => TileShift | null
  menuOf: (folder: Folder) => FolderMenu
  onOpen: (folder: Folder) => void
  onRename: (folder: Folder, name: string) => void
  onCreate: (name: string) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('artifacts')
  const [active, setActive] = useState<string | null>(null)
  const stop = folders.some((folder) => folder.id === active) ? active : (folders[0]?.id ?? null)
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void =>
    moveFocusAmong(event, '[data-folder-open]')
  return (
    <div className="k-af-tiles" data-folder-tiles="" onKeyDown={onKeyDown}>
      {folders.map((folder, i) => (
        <FolderTile
          key={folder.id}
          folder={folder}
          folders={folders}
          renaming={renaming === folder.id}
          canChange={canChange(folder)}
          over={over === folder.id}
          held={held === folder.id}
          shift={shiftOf(i)}
          tabbable={folder.id === stop}
          menu={menuOf(folder)}
          onFocus={() => setActive(folder.id)}
          onOpen={() => onOpen(folder)}
          onRename={(name) => onRename(folder, name)}
          onCancel={onCancel}
        />
      ))}
      {creating && (
        <div className="k-af-tile">
          <div className="k-af-tile__open">
            <FolderPicture kinds={[]} />
            <span className="k-af-tile__text">
              <FolderNameField
                className="k-af-tile__name"
                value=""
                folders={folders}
                onSave={onCreate}
                onCancel={onCancel}
              />
              <small>{t('folder.nameHint')}</small>
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

function FolderTile({
  folder,
  folders,
  renaming,
  canChange,
  over,
  held,
  shift,
  tabbable,
  menu,
  onFocus,
  onOpen,
  onRename,
  onCancel,
}: {
  folder: Folder
  folders: readonly Folder[]
  renaming: boolean
  canChange: boolean
  over: boolean
  held: boolean
  shift: TileShift | null
  tabbable: boolean
  menu: FolderMenu
  onFocus: () => void
  onOpen: () => void
  onRename: (name: string) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const count = folder.artifacts.length
  const facts =
    count === 0
      ? t('folder.empty')
      : t('folder.facts', {
          count,
          time: folder.changedAt !== null ? longAgo(folder.changedAt, now) : '',
        })
  const onContextMenu = (event: MouseEvent): void => {
    if (!canChange) return
    event.preventDefault()
    setAt({ x: event.clientX, y: event.clientY })
  }
  return (
    <div
      className="k-af-tile"
      data-folder-tile={folder.id}
      data-over={over || undefined}
      data-held={held || undefined}
      style={
        shift
          ? ({
              '--dc': shift.columns,
              '--dr': shift.rows,
            } as CSSProperties)
          : undefined
      }
      data-shift={shift ? '' : undefined}
      onContextMenu={onContextMenu}
    >
      {renaming ? (
        <div className="k-af-tile__open">
          <FolderPicture kinds={folder.kinds} />
          <span className="k-af-tile__text">
            <FolderNameField
              className="k-af-tile__name"
              value={folder.name}
              folders={folders}
              except={folder}
              onSave={onRename}
              onCancel={onCancel}
            />
            <small>{t('folder.nameHint')}</small>
          </span>
        </div>
      ) : (
        <>
          <button
            type="button"
            className="k-af-tile__open"
            data-folder-open=""
            tabIndex={tabbable ? 0 : -1}
            onFocus={onFocus}
            onClick={onOpen}
          >
            <FolderPicture kinds={folder.kinds} />
            <span className="k-af-tile__text">
              <b title={folder.name}>{folder.name}</b>
              <small>{over ? t('folder.putHere') : facts}</small>
            </span>
            {folder.unseen > 0 && (
              <span
                className="k-af-tile__unseen"
                role="img"
                aria-label={t('folder.unseen', { count: folder.unseen })}
              >
                <i />
                {folder.unseen}
              </span>
            )}
          </button>
          {canChange && (
            <span className="k-af-tile__more">
              <FolderMore folder={folder} menu={menu} className="k-art__more-btn" />
            </span>
          )}
          {at && (
            <FolderContextMenu at={at} folder={folder} menu={menu} onClose={() => setAt(null)} />
          )}
        </>
      )}
    </div>
  )
}

function FolderContextMenu({
  at,
  folder,
  menu,
  onClose,
}: {
  at: { x: number; y: number }
  folder: Folder
  menu: FolderMenu
  onClose: () => void
}) {
  const items = useFolderMenu(folder, menu)
  const [anchor] = useState(() => ({ getBoundingClientRect: () => new DOMRect(at.x, at.y, 0, 0) }))
  return (
    <DropdownMenu open onOpenChange={(open) => !open && onClose()}>
      <DropdownMenuContent
        anchor={anchor}
        align="start"
        alignOffset={4}
        side="right"
        sideOffset={0}
      >
        {items.map((item) => [
          item.divider && <DropdownMenuSeparator key={`${item.label} line`} />,
          <DropdownMenuItem key={item.label} disabled={item.disabled} onClick={item.onSelect}>
            <Icon icon={item.icon!} size={15} />
            {item.label}
          </DropdownMenuItem>,
        ])}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The head of an open folder: its picture, its name, which a click renames, and its menu. */
export function FolderHead({
  folder,
  folders,
  renaming,
  canChange,
  menu,
  onRename,
  onCancel,
  onLeave,
}: {
  folder: Folder
  folders: readonly Folder[]
  renaming: boolean
  canChange: boolean
  menu: FolderMenu
  onRename: (name: string) => void
  onCancel: () => void
  onLeave: () => void
}) {
  const { t } = useTranslation('artifacts')
  const now = useNow()
  const count = folder.artifacts.length
  return (
    <>
      {/* A phone has no title row, whose page name leads back. */}
      <button type="button" className="k-af-back hidden phone:inline-flex" onClick={onLeave}>
        <Icon icon={ArrowLeft01Icon} size={15} />
        {t('page.title')}
      </button>
      <div className="k-af-head">
        <FolderPicture kinds={folder.kinds} large />
        <div className="k-af-head__text">
          {renaming ? (
            <FolderNameField
              className="k-af-head__input"
              value={folder.name}
              folders={folders}
              except={folder}
              onSave={onRename}
              onCancel={onCancel}
            />
          ) : canChange ? (
            <button
              type="button"
              className="k-af-head__name"
              title={t('folder.renameHint')}
              onClick={menu.onRename}
            >
              {folder.name}
            </button>
          ) : (
            <b className="k-af-head__name">{folder.name}</b>
          )}
          <small>
            {count === 0
              ? t('folder.emptyFacts')
              : t('folder.headFacts', {
                  count,
                  time: folder.changedAt !== null ? longAgo(folder.changedAt, now) : '',
                })}
          </small>
        </div>
        {canChange && <FolderMore folder={folder} menu={menu} className="ui-as-tool" />}
      </div>
    </>
  )
}

export function EmptyFolder({ onPick }: { onPick: (() => void) | null }): ReactNode {
  const { t } = useTranslation('artifacts')
  return (
    <div className="k-af-empty">
      <FolderPicture kinds={[]} large />
      <b>{t('folder.emptyTitle')}</b>
      <span>{t('folder.emptyText')}</span>
      {onPick && (
        <Button size="md" variant="secondary" onClick={onPick}>
          {t('folder.pickSome')}
        </Button>
      )}
    </div>
  )
}
