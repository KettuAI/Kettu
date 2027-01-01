import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { motion, useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { EMBED_BYTES, embedsText, readTextThumb } from '@shared/attachments'
import { MAX_BROWSER_NOTE_CHARS } from '@shared/browser'
import { Input } from '@renderer/components/ui/input'
import { ATTACHMENT_IMAGE_TILE_LAYOUT } from '@shared/attachment-tile-layout'
import type { AgentId } from '@shared/thread'
import type { AttachmentRemovalKey } from '@shared/composer-attachments'
import { VisitPresence } from '@renderer/features/split/each-visit'
import { bytes } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import {
  draftAttachments,
  selectDraft,
  useAttachmentsStore,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import { openViewer } from '@renderer/stores/viewer'
import { AttachmentTile, type TileView } from '../attachments/attachment-tile'
import { openAttachmentPath } from '../attachments/open-attachment'
import type { TextDialogTarget } from '../attachments/text-dialog'
import { draftKey } from '../media/viewer-items'
import { setDraftRegionNote } from './attachments'

const EASE_OUT_QUART = [0.165, 0.84, 0.44, 1] as const

/**
 * The composer's attachments, tiles that wrap above the text: a listbox that is one Tab stop,
 * moved through with the arrow keys. See attachments in the interface design.
 */
export function AttachmentTray({
  draft,
  sessionId,
  agentId,
  hostId,
  agentName,
  projectPath,
  onOpen,
  onPasteAsText,
  onError,
  onRemove,
  onUndo,
  removalKey,
  onLeave,
  hidden,
  selected = null,
  className,
}: {
  draft: string
  /** The session whose thread's pictures the viewer steps through with the draft's. */
  sessionId: string | null
  agentId: AgentId | null
  /** The host the agent is on, null for this computer. */
  hostId: string | null
  agentName: string
  /** The session's folder, whose files open in the Files pane. */
  projectPath: string | null
  /** Opens a pasted text; an image opens the viewer. */
  onOpen: (target: TextDialogTarget) => void
  /** Puts a pasted text back in the box, in place of its tile. */
  onPasteAsText: (key: string, text: string) => void
  onError: (message: string) => void
  /** Removes an attachment so that it can be undone, and says so. */
  onRemove: (item: DraftAttachment) => void
  /** Undoes the newest removal; returns the key of what came back, or null. */
  onUndo: () => string | null
  removalKey: AttachmentRemovalKey
  /** Focus leaves the row, as when its last tile is removed. */
  onLeave: () => void
  /** The keys of the attachments a chip in the text stands for, which need no tile. */
  hidden?: ReadonlySet<string>
  /** The attachment Backspace in the empty box has selected, which another press removes. */
  selected?: string | null
  className?: string
}) {
  const { t } = useTranslation('composer')
  const all = useAttachmentsStore(selectDraft(draft))
  const items = hidden?.size ? all.filter((item) => !hidden.has(item.key)) : all
  const takesImages = useAgentsStore((s) =>
    agentId ? (agentsOn(s, hostId).byId[agentId]?.capabilities.prompt?.image ?? null) : null,
  )
  const takesText = useAgentsStore((s) =>
    agentId
      ? (agentsOn(s, hostId).byId[agentId]?.capabilities.prompt?.embeddedContext ?? null)
      : null,
  )
  const reduceMotion = useReducedMotionConfig()
  const row = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(0)
  const [noteEditor, setNoteEditor] = useState<{ draft: string; key: string } | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const editingNote = noteEditor?.draft === draft ? noteEditor.key : null
  const seen = useRef(new Set(items.map((item) => item.key)))
  const index = Math.min(active, Math.max(0, items.length - 1))
  const shown = items.length > 0
  const noteItems = items.filter(
    (item) =>
      item.status !== 'failed' &&
      (item.browserCapture === true || item.browserNote !== undefined || item.key === editingNote),
  )

  // Says what was added, for a screen reader. A removal is said where the user removes one, so
  // the tiles of a message being sent are not read out as removed.
  useEffect(() => {
    const added = items.filter((item) => !seen.current.has(item.key))
    seen.current = new Set(items.map((item) => item.key))
    if (added.length === 0) return
    setAnnouncement(
      added.map((item) => t('attachments.announceAdded', { name: item.name })).join(' '),
    )
    requestAnimationFrame(() => {
      const el = row.current
      if (el && el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight
    })
  }, [items, t])

  // The row scrolls, so the selected tile may be out of view.
  useEffect(() => {
    if (selected === null) return
    row.current
      ?.querySelector(`[data-key="${CSS.escape(selected)}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  // By key: a removed tile stays in the row while it fades out, so an index could land on it.
  const focusTile = (key: string, i: number) => {
    setActive(i)
    requestAnimationFrame(() =>
      row.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus(),
    )
  }
  const focusAt = (i: number) => focusTile(items[i]!.key, i)

  const open = (item: DraftAttachment, from: HTMLElement) => {
    const attachment = item.attachment
    if (!attachment || item.status !== 'ready') return
    if (attachment.type === 'image') {
      openViewer({
        sessionId,
        projectPath,
        draft,
        item: {
          key: draftKey(draft, item.key),
          source: { kind: 'attachment', attachment },
          name: item.name,
          alt: '',
        },
        from,
      })
    } else if (attachment.type === 'text') {
      onOpen({
        name: item.name,
        read: () => host('attachments.read', { id: attachment.id }),
        pasteAsText: (text) => {
          onPasteAsText(item.key, text)
          setAnnouncement(t('attachments.announceRemoved', { name: item.name }))
        },
      })
    } else {
      openAttachmentPath(attachment, projectPath, hostId).catch((e: unknown) =>
        onError(errorMessage(e)),
      )
    }
  }

  const remove = (i: number) => {
    const item = items[i]
    if (!item) return
    onRemove(item)
    // The next tile takes focus, or the text after the last one.
    if (i === items.length - 1) onLeave()
    else focusTile(items[i + 1]!.key, i)
  }

  const undo = () => {
    const key = onUndo()
    if (key === null) return
    const at = draftAttachments(draft)
      .filter((item) => !hidden?.has(item.key))
      .findIndex((item) => item.key === key)
    if (at !== -1) focusTile(key, at)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      undo()
      return
    }
    const last = items.length - 1
    const removing = removalKey.press(event)
    if (removing !== null) {
      event.preventDefault()
      if (removing === 'remove') remove(index)
      return
    }
    switch (event.key) {
      case 'ArrowRight':
        focusAt(Math.min(last, index + 1))
        break
      case 'ArrowLeft':
        focusAt(Math.max(0, index - 1))
        break
      case 'Home':
        focusAt(0)
        break
      case 'End':
        focusAt(last)
        break
      case 'Enter':
      case ' ':
        open(items[index]!, event.target as HTMLElement)
        break
      default:
        return
    }
    event.preventDefault()
  }

  const view = (item: DraftAttachment): TileView =>
    draftView(item, { images: takesImages !== false, text: takesText !== false }, agentName, t)

  // The live region stays one node, outside the listbox, whether or not the row shows.
  return (
    <>
      {shown && (
        <div
          ref={row}
          role="listbox"
          aria-label={t('attachments.label')}
          aria-orientation="horizontal"
          onKeyDown={onKeyDown}
          className={cn(
            'kettu-attachment-tray -mx-1 -mt-0.5 mb-2 flex max-h-[min(24svh,13.5rem)] min-h-12 shrink flex-wrap gap-2 overflow-y-auto overscroll-contain px-1 pt-0.5 pb-1',
            className,
          )}
        >
          <VisitPresence initial={false}>
            {items.map((item, i) => (
              <motion.div
                key={item.key}
                layout={reduceMotion ? false : 'position'}
                initial={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={
                  reduceMotion
                    ? { opacity: 0, transition: { duration: 0.12 } }
                    : { opacity: 0, scale: 0.9, transition: { duration: 0.12 } }
                }
                transition={{ duration: 0.2, ease: EASE_OUT_QUART }}
                className={ATTACHMENT_IMAGE_TILE_LAYOUT.small.wrapperClass}
              >
                <AttachmentTile
                  view={view(item)}
                  role="option"
                  data-key={item.key}
                  data-viewer-key={item.kind === 'image' ? draftKey(draft, item.key) : undefined}
                  selected={item.key === selected}
                  aria-selected={selected === null ? i === index : item.key === selected}
                  aria-label={[item.name, item.browserNote, view(item).tooltip.split('\n').at(-1)]
                    .filter(Boolean)
                    .join(', ')}
                  tabIndex={i === index ? 0 : -1}
                  onFocus={() => setActive(i)}
                  onClick={(event) => open(item, event.currentTarget)}
                  onRemove={() => remove(i)}
                  removeLabel={t('attachments.remove', { name: item.name })}
                />
              </motion.div>
            ))}
          </VisitPresence>
        </div>
      )}
      {noteItems.length > 0 && (
        <div className="flex max-h-28 flex-col gap-1 overflow-y-auto">
          {noteItems.map((item) =>
            editingNote === item.key ? (
              <Input
                key={item.key}
                autoFocus
                aria-label={t('attachments.editRegionNote', { name: item.name })}
                value={item.browserNote ?? ''}
                maxLength={MAX_BROWSER_NOTE_CHARS}
                onChange={(event) => setDraftRegionNote(draft, item.key, event.currentTarget.value)}
                onBlur={() => setNoteEditor(null)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) {
                    event.stopPropagation()
                    return
                  }
                  if (!['Enter', 'Escape'].includes(event.key)) return
                  event.preventDefault()
                  event.stopPropagation()
                  setNoteEditor(null)
                  focusAt(items.indexOf(item))
                }}
              />
            ) : (
              <button
                key={item.key}
                type="button"
                className="max-w-full truncate text-left text-small text-secondary focus-ring"
                aria-label={t('attachments.editRegionNote', { name: item.name })}
                onClick={() => setNoteEditor({ draft, key: item.key })}
              >
                {t('attachments.editRegionNote', { name: item.name })}
                {item.browserNote ? `: ${item.browserNote}` : ''}
              </button>
            ),
          )}
        </div>
      )}
      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>
    </>
  )
}

type T = ReturnType<typeof useTranslation<'composer'>>['t']

function draftView(
  item: DraftAttachment,
  takes: { images: boolean; text: boolean },
  agentName: string,
  t: T,
): TileView {
  const size =
    item.kind === 'folder' ? t('attachments.folder') : item.size !== null ? bytes(item.size) : null
  const preview = item.kind === 'text' ? readTextThumb(item.thumb) : null
  const lines = preview ? t('attachments.lines', { count: preview.count }) : null
  const facts = [
    item.name,
    lines,
    size,
    item.pixels ? `${item.pixels.width} × ${item.pixels.height}` : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const animated = item.attachment?.animated === true
  const noImages = item.kind === 'image' && !takes.images && !animated
  const note =
    item.status === 'failed'
      ? (item.error ?? t('attachments.cannotRead'))
      : item.status === 'adding'
        ? t('attachments.adding')
        : item.kind === 'text'
          ? item.size !== null && item.size > EMBED_BYTES
            ? t('attachments.sentAsFileLink', { agent: agentName })
            : takes.text
              ? t('attachments.sentWithContents')
              : t('attachments.sentInline')
          : item.kind !== 'image'
            ? item.attachment && embedsText(item.attachment) && takes.text
              ? t('attachments.sentWithContents')
              : t('attachments.sentAsFileLink', { agent: agentName })
            : animated
              ? t('attachments.sentAsFileLink', { agent: agentName })
              : noImages
                ? t('attachments.sentAsLink', { agent: agentName })
                : item.scaled
                  ? t('attachments.sentScaled', {
                      size: `${item.scaled.width} × ${item.scaled.height}`,
                    })
                  : t('attachments.sentAsImage')
  return {
    name: item.name,
    kind: item.kind,
    thumb: item.thumb,
    status: item.status,
    detail:
      item.status === 'failed'
        ? t(item.gone ? 'attachments.unavailable' : 'attachments.cannotRead')
        : (lines ?? size),
    tooltip: [facts, item.browserNote, note].filter(Boolean).join('\n'),
    warn: item.status === 'ready' && noImages,
  }
}
