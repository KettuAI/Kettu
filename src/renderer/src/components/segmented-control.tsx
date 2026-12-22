import type { CSSProperties, ReactNode } from 'react'
import { ThemedSegments } from '@renderer/components/ui/themed-segments'
import { ToggleGroup, ToggleGroupItem } from '@renderer/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useUiPart } from '@renderer/components/ui/ui-part'
import { useSegmentThumb, type SegmentBox } from '@renderer/hooks/use-segment-thumb'
import { cn } from '@renderer/lib/utils'

export interface Segment<T extends string> {
  value: T
  /** The label, or a function of whether the thumb is on this segment. */
  label: ReactNode | ((active: boolean) => ReactNode)
  /** Shown but never chosen. It still takes hover and focus, so its tooltip can say why. */
  disabled?: boolean
  /** Said on hover and focus, such as what the segment does or why it cannot be chosen. */
  tooltip?: ReactNode
}

/** The raised thumb under the chosen segment, sliding by `translate` from one to the next. */
export function SegmentThumb({
  box,
  placed,
  pressed,
  className,
  children,
}: {
  box: SegmentBox | null
  placed: boolean
  pressed: boolean
  className?: string
  children?: ReactNode
}) {
  if (!box) return null
  // Its width changes only between segments of different widths, and containment keeps that
  // layout to itself.
  return (
    <span
      aria-hidden
      data-slot="segmented-thumb"
      className={cn(
        'pointer-events-none absolute top-0 left-0 overflow-hidden rounded-segment bg-segment-thumb shadow-segment contain-strict',
        placed &&
          'transition-[translate,width,height,scale,box-shadow] duration-(--duration-base) ease-standard motion-reduce:transition-none',
        pressed && 'scale-97',
        className,
      )}
      style={
        {
          width: box.width,
          height: box.height,
          translate: `${box.x}px ${box.y}px`,
        } satisfies CSSProperties
      }
    >
      {children}
    </span>
  )
}

interface SegmentedControlProps<T extends string> {
  value: T
  segments: readonly Segment<T>[]
  onChange: (value: T) => void
  /** Extra styles for the thumb while it is on a given segment, such as a tinted ring. */
  thumbClassName?: (value: T) => string | undefined
  /** Content painted inside the thumb, under the segment's label. */
  thumb?: ReactNode
  /** `small` sits in a pane's or a block's header: tighter corners and no ring around the track. */
  size?: 'default' | 'small'
  /** Wrap onto extra rows when the segments are wider than the track. */
  wrap?: boolean
  className?: string
  /** Layout for each segment, such as tighter padding where many share a narrow track. */
  itemClassName?: string
  /** Where the segments' tooltips open. */
  tooltipSide?: 'top' | 'bottom'
  'aria-label'?: string
  'aria-labelledby'?: string
}

/**
 * Segments on a recessed track, each as wide as its label and sharing any room left, with one
 * thumb that slides to the chosen segment and follows a press dragged across them.
 */
export function SegmentedControl<T extends string>(props: SegmentedControlProps<T>) {
  const of = useUiPart('ui.segmented')
  if (!of) return <KettuSegmentedControl {...props} />
  const { value, segments, onChange, size } = props
  return (
    <ThemedSegments
      of={of}
      segments={segments.map((s) => ({
        id: s.value,
        label: typeof s.label === 'function' ? s.label(s.value === value) : s.label,
        disabled: s.disabled,
        hint: s.tooltip,
      }))}
      chosen={value}
      onChoose={(id) => onChange(id as T)}
      size={size === 'small' ? 'sm' : 'md'}
      className={cn(props.wrap && 'flex-wrap', props.className)}
      aria-label={props['aria-label']}
      aria-labelledby={props['aria-labelledby']}
      fallback={<KettuSegmentedControl {...props} />}
    />
  )
}

function KettuSegmentedControl<T extends string>({
  value,
  segments,
  onChange,
  thumbClassName,
  thumb,
  size = 'default',
  wrap = false,
  className,
  itemClassName,
  tooltipSide = 'top',
  ...aria
}: SegmentedControlProps<T>) {
  const index = segments.findIndex((s) => s.value === value)
  const {
    group,
    active,
    handlers,
    thumb: place,
  } = useSegmentThumb(
    index,
    segments.length,
    (at) => onChange(segments[at].value),
    (at) => !!segments[at]?.disabled,
  )

  return (
    <ToggleGroup
      {...aria}
      ref={group}
      variant="segmented"
      spacing={0.5}
      value={[value]}
      onValueChange={(next) => {
        const picked = segments.find((s) => s.value === next[0])
        if (picked && !picked.disabled && picked.value !== value) onChange(picked.value)
      }}
      {...handlers}
      className={cn(
        'relative',
        wrap && 'flex-wrap',
        size === 'small' &&
          'data-[variant=segmented]:rounded-tile data-[variant=segmented]:shadow-none',
        className,
      )}
    >
      <SegmentThumb
        {...place}
        className={cn(
          size === 'small' && 'rounded-md',
          active >= 0 && thumbClassName?.(segments[active].value),
        )}
      >
        {thumb}
      </SegmentThumb>
      {segments.map((s, i) => {
        const content = typeof s.label === 'function' ? s.label(i === active) : s.label
        const plain = typeof content === 'string' || typeof content === 'number'
        const item = (
          <ToggleGroupItem
            key={s.value}
            value={s.value}
            // No toggle size: its height utility would outrank an itemClassName height.
            size={null}
            // Not natively disabled, which would drop hover and focus and with them the tooltip.
            aria-disabled={s.disabled || undefined}
            data-active={i === active || undefined}
            className={cn(
              "relative h-6.5 flex-auto rounded-segment px-2.5 text-hint font-medium [&_svg:not([class*='size-'])]:size-3.5",
              wrap && 'max-w-full min-w-0 flex-[1_0_auto]',
              size === 'small' && 'rounded-md',
              s.disabled &&
                'cursor-not-allowed opacity-40 hover:bg-transparent hover:text-(--segment-text) focus-visible:opacity-60',
              itemClassName,
            )}
          >
            {plain ? (
              <span className="truncate">{content}</span>
            ) : (
              <span className="flex min-w-0 items-center">{content}</span>
            )}
          </ToggleGroupItem>
        )
        if (!s.tooltip) return item
        // The trigger keeps the segment's slot, which the thumb finds the segments by.
        return (
          <Tooltip key={s.value}>
            <TooltipTrigger data-slot="toggle-group-item" render={item} />
            <TooltipContent side={tooltipSide}>{s.tooltip}</TooltipContent>
          </Tooltip>
        )
      })}
    </ToggleGroup>
  )
}
