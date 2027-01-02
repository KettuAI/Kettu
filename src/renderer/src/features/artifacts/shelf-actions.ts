// What the user does with folders, pins and their own order: each shows at once, says so with Undo,
// and is taken back by itself when a host refuses it.

import {
  ArrangeIcon,
  Folder01Icon,
  FolderRemoveIcon,
  PinIcon,
  PinOffIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { ArtifactSummary } from '@shared/artifacts'
import { randomId } from '@shared/random-id'
import { toast } from '@renderer/components/ui/toast'
import { artifactHost, errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import {
  changeShelves,
  useArtifactShelfStore,
  type ShelfPatches,
} from '@renderer/stores/artifact-shelf'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import type { ArtifactArrange } from './model'
import {
  folderChanges,
  folderOrderChanges,
  moveChanges,
  orderChanges,
  pinChanges,
  pinOrderChanges,
  splitOlder,
  type Folder,
  type FolderRow,
  type Shelved,
} from './shelf-model'

const failed = (error: unknown): void =>
  void toast(errorMessage(error), undefined, { tone: 'warning' })

interface Said {
  text: string
  icon: IconSvgElement
  /** What else Undo takes back, such as the page's arrangement. */
  back?: () => void
  /** How many of what was asked for stay as they are, on hosts too old for it. */
  left?: number
}

function make(patches: ShelfPatches, said: Said | null): void {
  if (patches.size === 0) return
  const { back, done } = changeShelves(patches)
  done.catch(failed)
  if (!said) return
  toast(
    said.text,
    {
      label: i18n.t('artifacts:menu.undo'),
      onClick: () => {
        said.back?.()
        changeShelves(back).done.catch(failed)
      },
    },
    {
      icon: said.icon,
      ...(said.left ? { description: i18n.t('artifacts:shelf.left', { count: said.left }) } : {}),
    },
  )
}

function titleOf(id: string): string {
  const { list, awayLists } = useArtifactsStore.getState()
  const all = [...(list ?? []), ...Object.values(awayLists).flat()]
  return all.find((artifact) => artifact.id === id)?.title ?? ''
}

/** The ones whose hosts can keep them, and how many cannot. */
function able(ids: readonly string[]): { ids: string[]; left: number } {
  const split = splitOlder(ids, useArtifactShelfStore.getState().older, artifactHost)
  return { ids: split.able, left: split.older.length }
}

/** Pins `asked` after the others, or takes their pins away. Pinned ones keep their place. */
export function pinArtifacts(asked: readonly string[], on: boolean): void {
  const { ids, left } = able(asked)
  const pins = new Map(
    Object.values(useArtifactShelfStore.getState().byHost).flatMap((s) => Object.entries(s.pins)),
  )
  const changed = ids.filter((id) => pins.has(id) !== on)
  if (changed.length === 0) return
  make(pinChanges(changed, on, [...pins.values()], artifactHost, Date.now()), {
    text:
      changed.length === 1
        ? i18n.t(on ? 'artifacts:shelf.pinned' : 'artifacts:shelf.unpinned')
        : i18n.t(on ? 'artifacts:shelf.pinnedMany' : 'artifacts:shelf.unpinnedMany', {
            count: changed.length,
          }),
    icon: on ? PinIcon : PinOffIcon,
    left,
  })
}

/** Into the folder, or out of the one each is in with null. */
export function moveArtifacts(asked: readonly string[], folder: FolderRow | null): void {
  const { ids, left } = able(asked)
  if (ids.length === 0) return
  make(moveChanges(ids, folder, artifactHost, Date.now()), {
    text: !folder
      ? i18n.t('artifacts:shelf.movedOut', { count: ids.length })
      : ids.length === 1
        ? i18n.t('artifacts:shelf.moved', { title: titleOf(ids[0]!), folder: folder.name })
        : i18n.t('artifacts:shelf.movedMany', { count: ids.length, folder: folder.name }),
    icon: folder ? Folder01Icon : FolderRemoveIcon,
    left,
  })
}

/**
 * Makes a folder after the others, with `ids` in it, on the host of each; an empty one on
 * `hostId`. Gives its id.
 */
export function createFolder(
  name: string,
  ids: readonly string[] = [],
  hostId: string | null = null,
): string {
  const folder: FolderRow = { id: randomId(), name, rank: Date.now(), parts: [] }
  if (ids.length > 0) moveArtifacts(ids, folder)
  else make(new Map([[hostId, { folders: { [folder.id]: { name, rank: folder.rank } } }]]), null)
  return folder.id
}

export function renameFolder(folder: FolderRow, name: string): void {
  make(folderChanges(folder, { name }), null)
}

/** Takes a folder away; what was in it goes on as it was, under none. */
export function dissolveFolder(folder: FolderRow, back?: () => void): void {
  make(folderChanges(folder, null), {
    text: i18n.t('artifacts:shelf.dissolved', { folder: folder.name }),
    icon: FolderRemoveIcon,
    back,
  })
}

export function placeFolder(folders: readonly Folder[], id: string, at: number): void {
  make(folderOrderChanges(folders, id, at, Date.now()), {
    text: i18n.t('artifacts:shelf.foldersOrdered'),
    icon: ArrangeIcon,
  })
}

export function placePinned(
  pinned: readonly ArtifactSummary[],
  ids: readonly string[],
  at: number,
  shelved: Shelved,
): void {
  make(pinOrderChanges(pinned, ids, at, shelved, artifactHost, Date.now()), {
    text: i18n.t('artifacts:shelf.pinsOrdered'),
    icon: ArrangeIcon,
  })
}

/** Puts cards where they were dragged to; the page goes by the user's own order from then on. */
export function placeArtifacts(
  list: readonly ArtifactSummary[],
  asked: readonly string[],
  at: number,
  shelved: Shelved,
  arrange: ArtifactArrange,
  setArrange: (arrange: ArtifactArrange) => void,
): void {
  const { ids } = able(asked)
  if (ids.length === 0) return
  const custom = arrange === 'custom'
  // What lies on a host that is too old keeps the place of when it was made.
  const own = new Set(able(list.map((artifact) => artifact.id)).ids)
  const kept = list.filter((artifact) => own.has(artifact.id))
  const moved = new Set(ids)
  const before = list.filter((artifact) => !moved.has(artifact.id)).slice(0, at)
  const place = before.filter((artifact) => own.has(artifact.id)).length
  make(orderChanges(kept, ids, place, custom, shelved, artifactHost, Date.now()), {
    text: i18n.t(custom ? 'artifacts:shelf.ordered' : 'artifacts:shelf.orderedCustom'),
    icon: ArrangeIcon,
    back: custom ? undefined : () => setArrange(arrange),
  })
  if (!custom) setArrange('custom')
}
