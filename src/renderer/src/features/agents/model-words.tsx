import { cn } from '@renderer/lib/utils'

/** A model in one line: where it comes from, muted and cut first, then its name. */
export function ModelWords({
  origin,
  name,
  className,
}: {
  origin?: string | null
  name: string
  className?: string
}) {
  return (
    <span
      className={cn('flex min-w-0', className)}
      title={origin ? `${origin} · ${name}` : undefined}
    >
      {origin && <span className="kmp-prov">{origin}</span>}
      <span className="min-w-0 truncate">{name}</span>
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
