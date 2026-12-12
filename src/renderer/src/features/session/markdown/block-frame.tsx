import { useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { ArrowExpand01Icon, Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { SegmentedControl } from '@renderer/components/segmented-control'
import { cn } from '@renderer/lib/utils'

/**
 * The frame for code, shell output, SVG and diagrams in a reply. A quiet 32 px
 * header holds the block's name on the left and its actions on the right; compact
 * blocks omit the header entirely.
 */
export function BlockFrame({
  header,
  children,
  className,
  ...props
}: ComponentProps<'div'> & { header?: ReactNode }) {
  return (
    <div
      data-block-frame=""
      data-kettu-slot="code-block"
      className={cn('block-frame', className)}
      {...props}
    >
      {header !== undefined && (
        <div data-kettu-slot="code-block-header" className="block-frame-header">
          {header}
        </div>
      )}
      {children}
    </div>
  )
}

/**
 * A picture drawn from a block, an SVG or a diagram: transparent and borderless in the prose, with
 * quiet bare icon actions at the top right that reveal on hover and focus. With `open`, double
 * clicking the picture or clicking the expand icon opens the frameless canvas viewer.
 */
export function BlockPicture({
  actions,
  open,
  paper,
  ...props
}: ComponentProps<'img'> & {
  actions: ReactNode
  open?: { label: string; onOpen: (picture: HTMLImageElement) => void }
  paper?: boolean
}) {
  const picture = useRef<HTMLImageElement>(null)
  const opened = () => picture.current && open?.onOpen(picture.current)
  return (
    <div data-block-frame="" data-paper={paper || undefined} className="block-picture">
      <img
        decoding="async"
        {...props}
        ref={picture}
        onDoubleClick={open ? opened : props.onDoubleClick}
      />
      <div className="block-picture-actions">
        {open && (
          <BlockAction label={open.label} onClick={opened}>
            <HugeiconsIcon icon={ArrowExpand01Icon} strokeWidth={1.9} aria-hidden />
          </BlockAction>
        )}
        {actions}
      </div>
    </div>
  )
}

/** Pushes what follows it to the header's right end. */
export function BlockSpacer() {
  return <span aria-hidden className="flex-1" />
}

/** A 26 px icon button in a block's header, named by its tooltip. */
export function BlockAction({
  label,
  children,
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="quiet"
            aria-label={label}
            className={cn('block-frame-action', className)}
            {...props}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** Copies `text` (or what the function returns, at the click) and shows a check for a moment. */
export function BlockCopy({
  text,
  label,
  className,
}: {
  text: string | (() => string)
  label: string
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  return (
    <BlockAction
      label={label}
      className={className}
      data-copied={copied || undefined}
      onClick={() => {
        void navigator.clipboard.writeText(typeof text === 'function' ? text() : text).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {copied ? (
        <HugeiconsIcon
          icon={Tick02Icon}
          strokeWidth={1.9}
          aria-hidden
          className="animate-in animation-duration-(--duration-fast) fade-in zoom-in-75"
        />
      ) : (
        <HugeiconsIcon icon={Copy01Icon} strokeWidth={1.9} aria-hidden />
      )}
    </BlockAction>
  )
}

/** Preview and Source for a block drawn from its code: an SVG or a diagram. */
export function PreviewSourceSwitch({
  source,
  onChange,
  labels,
}: {
  source: boolean
  onChange: (source: boolean) => void
  labels: { preview: string; source: string; group: string }
}) {
  return (
    <SegmentedControl
      aria-label={labels.group}
      value={source ? 'source' : 'preview'}
      onChange={(next) => onChange(next === 'source')}
      segments={[
        { value: 'preview', label: labels.preview },
        { value: 'source', label: labels.source },
      ]}
      size="small"
      itemClassName="h-5.5 px-2 text-xs font-medium"
    />
  )
}
