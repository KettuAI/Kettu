import { Fragment, type ReactNode } from 'react'
import { shownModelParts, type ModelLine } from '@shared/model-line'
import type { ModelOrigin } from '@shared/provider-model-display'
import { cn } from '@renderer/lib/utils'
import { useModelLine } from './model-line'
import { lineOrigin, namedModelText } from './model-origins'

/**
 * The parts of a model's line as the user arranged them, each drawn by its place: the name, the
 * effort, and where the model comes from in muted words, which are cut before the name is.
 */
export function ModelParts({
  model,
  effort,
  extras,
  origin,
  title,
  originClass,
  line: given,
}: {
  model: ReactNode
  effort?: ReactNode
  /** What stands after the effort, or after the name without one, such as a faster mode. */
  extras?: ReactNode
  origin?: ModelOrigin | null | undefined
  title?: string | undefined
  originClass?: string
  /** Another arrangement than the user's, for a preview of it. */
  line?: ModelLine
}) {
  const own = useModelLine()
  const line = given ?? own
  const source = lineOrigin(line, origin)
  const parts = shownModelParts(line).filter(
    (part) => part === 'model' || (part === 'effort' ? effort : source),
  )
  const last = parts.includes('effort') ? 'effort' : 'model'
  return parts.map((part, index) => (
    <Fragment key={part}>
      {part === 'model' && model}
      {part === 'effort' && effort}
      {part === 'source' && (
        <span
          className={cn('kmp-prov', originClass)}
          data-first={index === 0 ? '' : undefined}
          title={title}
        >
          {index > 0 && '· '}
          {source}
        </span>
      )}
      {part === last && extras}
    </Fragment>
  ))
}

/** A model in one line: its name, its effort and where it comes from, as the user arranged them. */
export function ModelWords({
  origin = null,
  name,
  effort,
  effortMark,
  effortClass,
  speed,
  speedClass,
  extras,
  originClass,
  className,
}: {
  origin?: ModelOrigin | null
  name: string
  effort?: string | null | undefined
  /** Drawn before the effort, such as its arc. */
  effortMark?: ReactNode
  effortClass?: string
  /** Non-default speed tier (e.g. Fast), kept untruncated after effort/model and before origin. */
  speed?: string | null | undefined
  speedClass?: string
  extras?: ReactNode
  originClass?: string
  className?: string
}) {
  const speedNode = speed ? (
    <span className={cn('shrink-0', speedClass)} data-model-speed="">
      <span aria-hidden className="text-tertiary">
        ·{' '}
      </span>
      {speed}
    </span>
  ) : null
  const combinedExtras =
    speedNode && extras ? (
      <>
        {speedNode}
        {extras}
      </>
    ) : (
      (speedNode ?? extras)
    )
  return (
    <span
      className={cn('kmp-model-words flex min-w-0 overflow-hidden gap-1', className)}
      title={
        origin || effort || speed ? namedModelText({ origin, name }, effort, speed) : undefined
      }
    >
      <ModelParts
        model={<span className="min-w-0 truncate">{name}</span>}
        effort={
          effort && (
            <span className={cn('shrink-0', effortClass)}>
              {effortMark}
              {effort}
            </span>
          )
        }
        extras={combinedExtras}
        origin={origin}
        originClass={originClass}
      />
    </span>
  )
}

/** Where a model comes from at the end of its row: the upstream, below a heading with the source. */
export function UpstreamWord({ upstream }: { upstream: string | undefined }) {
  if (!upstream) return null
  return (
    <span
      className="max-w-3/5 shrink-0 truncate pl-3 text-hint font-normal text-tertiary"
      title={upstream}
    >
      {upstream}
    </span>
  )
}
