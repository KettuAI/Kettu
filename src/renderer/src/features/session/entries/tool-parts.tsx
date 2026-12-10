// The pieces of a tool call that its row, its waiting card and its settled card share.

import { useTranslation } from 'react-i18next'
import { singleLineCommandPreview } from '@shared/command-preview'
import type { ToolContent } from '@shared/thread'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { basename, dirname } from '@renderer/lib/format'
import { Clamp } from '../clamp'
import { Markdown } from '../markdown'
import { CarriedImage } from '../media/carried-image'
import { CarriedMedia } from '../media/carried-media'
import { EntryIdContext, SessionIdContext } from '../media/grants'
import { LocalMedia } from '../media/local-media'
import { DiffBlock } from './diff-block'
import type { toolLabel } from './helpers'

/** Paths keep their file name visible: only the folder part truncates. */
export function Target({ label }: { label: ReturnType<typeof toolLabel> }) {
  const target = label.target ?? ''
  const folder = label.kind === 'path' ? dirname(target) : ''
  const text =
    label.kind === 'path' ? (
      <span className="flex min-w-0 font-mono text-xs text-secondary">
        {/* An empty truncating span would put the row's baseline at its bottom edge. */}
        {folder && <span className="truncate">{folder}</span>}
        <span className="shrink-0">{basename(target)}</span>
      </span>
    ) : label.kind === 'command' ? (
      <span className="min-w-0 truncate font-mono text-xs text-secondary">
        {singleLineCommandPreview(target)}
      </span>
    ) : (
      <span className="min-w-0 truncate">{singleLineCommandPreview(target)}</span>
    )
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="flex min-w-0" />}>{text}</TooltipTrigger>
      <TooltipContent className="max-w-[480px] font-mono text-meta break-all whitespace-pre-wrap">
        {target}
      </TooltipContent>
    </Tooltip>
  )
}

/** The tallest an image shows in a tool call's details. */
const MEDIA_IMAGE_HEIGHT = 160

export function ContentBlock({
  sessionId,
  entryId,
  index,
  content,
  projectPath,
  full = false,
  fullKey,
  forceOpenNonce = 0,
}: {
  sessionId: string
  entryId: string
  /** Its place among the call's content, by which the viewer knows a picture. */
  index: number
  content: ToolContent
  projectPath: string
  full?: boolean
  fullKey?: string
  forceOpenNonce?: number
}) {
  const { t } = useTranslation('session')
  switch (content.type) {
    case 'markdown':
      return (
        <div data-selectable="" data-search-body="" className="min-w-0">
          <Clamp
            maxHeight={320}
            more={t('tool.showAll')}
            defaultOpen={full}
            resetKey={fullKey}
            forceOpenNonce={forceOpenNonce}
          >
            <div className="min-w-0">
              <Markdown markdown={content.markdown} className="markdown-compact" />
            </div>
          </Clamp>
        </div>
      )
    case 'diff':
      return (
        <DiffBlock
          diff={content}
          projectPath={projectPath}
          full={full}
          fullKey={fullKey}
          forceOpenNonce={forceOpenNonce}
        />
      )
    case 'ref':
      if (content.ref.kind === 'image') {
        return (
          <CarriedImage
            sessionId={sessionId}
            entryId={entryId}
            index={index}
            image={content.ref}
            className="max-h-40 max-w-full self-start rounded-lg shadow-card"
          />
        )
      }
      if (content.ref.kind === 'audio' || content.ref.kind === 'video') {
        return (
          <CarriedMedia
            sessionId={sessionId}
            entryId={entryId}
            index={index}
            carried={content.ref}
          />
        )
      }
      return (
        <div data-search-body="" className="text-xs text-muted-foreground">
          {content.ref.kind === 'link'
            ? content.ref.name || content.ref.uri
            : content.ref.kind === 'unsupported'
              ? content.ref.label
              : content.ref.kind === 'terminal' ||
                  content.ref.kind === 'page' ||
                  content.ref.kind === 'device' ||
                  content.ref.kind === 'plugin'
                ? content.ref.name
                : content.ref.attachment.name}
        </div>
      )
  }
}

/** Pictures a tool call made or read, under its details. */
export function ToolMedia({
  sessionId,
  entryId,
  media,
}: {
  sessionId: string
  entryId: string
  media: string[]
}) {
  if (media.length === 0) return null
  return (
    <SessionIdContext value={sessionId}>
      <EntryIdContext value={entryId}>
        <div className="flex flex-col items-start gap-3 empty:hidden">
          {media.map((path) => (
            <LocalMedia key={path} path={path} origin="tool" imageHeight={MEDIA_IMAGE_HEIGHT} />
          ))}
        </div>
      </EntryIdContext>
    </SessionIdContext>
  )
}
