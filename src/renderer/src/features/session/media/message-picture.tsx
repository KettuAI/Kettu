import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { ImageAdd02Icon, Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CarriedMedia } from '@shared/media'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { ClipboardBlocked } from '@renderer/lib/clipboard-access'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { cn } from '@renderer/lib/utils'
import { copyPicture } from './copy-picture'
import {
  addPictureTo,
  endPictureDrag,
  readPicture,
  startPictureDrag,
  type MessagePictureRef,
} from './picture-source'

const COPIED_MS = 1800
/** The least a picture measures for the two buttons to leave most of it in view. */
const ROOMY = { width: 88, height: 48 }

function addToSession(picture: MessagePictureRef): void {
  if (picture.sessionId && addPictureTo(picture.sessionId, picture)) return
  toast(i18n.t('session:media.noComposer'), undefined, { tone: 'warning' })
}

/**
 * A picture of a message, around the button that opens it: it drags into a composer, and its menu,
 * and its buttons where it has room for them, add it to the session's composer or copy it.
 */
export function MessagePicture({
  picture,
  onAdd = addToSession,
  buttons = true,
  menu,
  className,
  children,
  ...props
}: {
  picture: MessagePictureRef
  /** Adds it elsewhere than to its session's composer, as in the side chat. */
  onAdd?: (picture: MessagePictureRef) => void
  /** False for one too small for buttons, as a row's thumbnail. */
  buttons?: boolean
  /** What more its menu holds, under its own items. */
  menu?: ReactNode
  children: ReactNode
} & Omit<ComponentProps<'span'>, 'children'>) {
  const { t } = useTranslation(['session', 'common'])
  const [pointed, setPointed] = useState(false)
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  const show = (frame: HTMLElement) =>
    setPointed(buttons && frame.offsetWidth >= ROOMY.width && frame.offsetHeight >= ROOMY.height)
  const failed = (text: 'viewer.copyFailed' | 'viewer.saveFailed') => (error: unknown) =>
    toast(`${t(text)} ${errorMessage(error)}`, undefined, { tone: 'warning' })
  const save = (media: string | CarriedMedia) =>
    void window.kettu.media.saveAs(media).catch(failed('viewer.saveFailed'))
  const copy = (done: () => void) => {
    readPicture(picture)
      .then(({ media, mimeType }) =>
        copyPicture(media, mimeType).then(done, (error: unknown) => {
          if (!(error instanceof ClipboardBlocked)) throw error
          toast(
            t('common:clipboard.noPictures'),
            { label: t('common:clipboard.savePicture'), onClick: () => save(media) },
            { tone: 'warning' },
          )
        }),
      )
      .catch(failed('viewer.copyFailed'))
  }
  const copyFromButton = () =>
    copy(() => {
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), COPIED_MS)
    })

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <span
            {...props}
            draggable
            onDragStart={(event) => {
              startPictureDrag(event.dataTransfer, picture)
              const image = event.currentTarget.querySelector('img')
              if (!image) return
              const box = image.getBoundingClientRect()
              event.dataTransfer.setDragImage(
                image,
                event.clientX - box.left,
                event.clientY - box.top,
              )
            }}
            onDragEnd={endPictureDrag}
            onPointerEnter={(event) => {
              if (event.pointerType !== 'touch') show(event.currentTarget)
            }}
            onPointerLeave={() => setPointed(false)}
            onFocus={(event) => {
              if (event.target.matches(':focus-visible')) show(event.currentTarget)
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setPointed(false)
            }}
          />
        }
        className={cn('relative block', className)}
      >
        {children}
        {(pointed || copied) && (
          <span className="absolute top-1.5 right-1.5 z-1 flex animate-in gap-1 fade-in duration-(--duration-fast)">
            <PictureButton label={t('media.addToComposer')} onClick={() => onAdd(picture)}>
              <Glyph icon={ImageAdd02Icon} className="size-3.5" />
            </PictureButton>
            <PictureButton
              label={copied ? t('viewer.copied') : t('viewer.copy')}
              onClick={copyFromButton}
            >
              <Glyph icon={copied ? Tick02Icon : Copy01Icon} className="size-3.5" />
            </PictureButton>
          </span>
        )}
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-48">
        <ContextMenuItem onClick={() => onAdd(picture)}>
          <Glyph icon={ImageAdd02Icon} />
          {t('media.addToComposer')}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => copy(() => toast(t('viewer.copiedToClipboard')))}>
          <Glyph icon={Copy01Icon} />
          {t('viewer.copy')}
        </ContextMenuItem>
        {menu}
      </ContextMenuContent>
    </ContextMenu>
  )
}

function PictureButton({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            onClick={(event: MouseEvent) => {
              event.stopPropagation()
              onClick()
            }}
            className="grid size-6 cursor-pointer place-items-center rounded-md bg-popover text-secondary shadow-card transition-colors duration-(--duration-fast) focus-ring hover:text-primary"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
