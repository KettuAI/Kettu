import type { ReactNode } from 'react'
import type { ModelOrigin } from '@shared/provider-model-display'
import { cn } from '@renderer/lib/utils'
import { namedModelText, nearestOrigin } from './model-origins'

/** Where a model comes from, or the words for it, muted after its name and cut before the name is. */
export function OriginWords({
  origin,
  title,
}: {
  origin: ModelOrigin | string
  title?: string | undefined
}) {
  return (
    <span className="kmp-prov" title={title}>
      · {typeof origin === 'string' ? origin : nearestOrigin(origin)}
    </span>
  )
}

/** A model in one line: its name, `children` such as its effort, then where it comes from. */
export function ModelWords({
  origin,
  name,
  className,
  children,
}: {
  origin?: ModelOrigin | null
  name: string
  className?: string
  children?: ReactNode
}) {
  return (
    <span
      className={cn('flex min-w-0 gap-1', className)}
      title={origin ? namedModelText({ origin, name }) : undefined}
    >
      <span className="min-w-0 truncate">{name}</span>
      {children}
      {origin && <OriginWords origin={origin} />}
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
