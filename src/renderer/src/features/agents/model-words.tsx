import { cn } from '@renderer/lib/utils'

/**
 * Where a model comes from, muted before its name and cut before the name is. Its last part, the
 * upstream or the address that tells sources of one name apart, is cut after the source.
 */
export function OriginWords({ origin, title }: { origin: string; title?: string | undefined }) {
  const at = origin.lastIndexOf(' · ')
  return (
    <span className="kmp-prov" title={title}>
      {at > 0 && <span className="kmp-prov__source">{origin.slice(0, at + 2)}</span>}{' '}
      <span className="kmp-prov__last">{at > 0 ? origin.slice(at + 3) : origin}</span>
    </span>
  )
}

/** A model in one line: where it comes from, then its name. */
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
      {origin && <OriginWords origin={origin} />}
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
