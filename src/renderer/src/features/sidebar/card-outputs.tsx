import { useEffect, useMemo, useState } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionOutputs, SessionSummary } from '@shared/agent-host'
import { artifactModifiedAt, type ArtifactSummary } from '@shared/artifacts'
import { githubReferenceOf, type GitHubReference } from '@shared/git'
import { cn } from 'cn'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { artifactData } from '@renderer/features/artifacts/artifact-data'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind } from '@renderer/features/artifacts/model'
import { KindSketch } from '@renderer/features/artifacts/sketch'
import { useThumbnail } from '@renderer/features/artifacts/thumbnails'
import '@renderer/features/artifacts/artifact-card.css'
import { boardReferenceKey } from '@renderer/features/board/status-model'
import { ReferenceIcon } from '@renderer/features/git/gh-reference'
import { referenceTitleOf, useReferenceData } from '@renderer/features/git/gh-reference-data'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { mediumAgo } from '@renderer/lib/format'
import { hintArtifactHost } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { artifactListShown, artifactStanding, useArtifactsStore } from '@renderer/stores/artifacts'
import { openBoardSection } from '@renderer/stores/board'
import { loadReference } from '@renderer/stores/git'
import { hostOfSession } from '@renderer/stores/sessions'
import { openArtifact } from '@renderer/stores/view'

const TILES = 2
const ROWS = 3

/**
 * What is linked to the session, its own pull requests, then the references its replies link,
 * latest first, once each.
 */
function referencesOf(summary: SessionSummary, outputs: SessionOutputs): GitHubReference[] {
  const refs: GitHubReference[] = []
  // The outputs may be older than a detach made in another window or by the agent.
  const seen = new Set<string>(
    (summary.dismissedReferences ?? []).flatMap((url) => {
      const ref = githubReferenceOf(url)
      return ref ? [boardReferenceKey(ref)] : []
    }),
  )
  const linked = [...(summary.links ?? [])].reverse().map((link) => link.url)
  for (const url of [
    ...linked,
    ...(summary.prs ?? []).map((pr) => pr.url),
    ...outputs.references,
  ]) {
    const ref = githubReferenceOf(url)
    const key = ref && boardReferenceKey(ref)
    if (!ref || !key || seen.has(key)) continue
    seen.add(key)
    refs.push(ref)
  }
  return refs
}

const EMPTY_LIVE_ARTIFACTS: Array<
  SessionOutputs['artifacts'][number] & { summary: ArtifactSummary | null }
> = []

/** The artifacts the session wrote that are still there, latest first. */
function useLiveArtifacts(summary: SessionSummary, outputs: SessionOutputs) {
  const hasArtifacts = outputs.artifacts.length > 0
  // Only opt into the global artifact list subscription when this session actually wrote artifacts.
  useEffect(() => {
    if (!hasArtifacts) return
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [hasArtifacts])
  const hostId = hostOfSession(summary)
  useEffect(() => {
    if (!hasArtifacts) return
    for (const a of outputs.artifacts) hintArtifactHost(a.id, hostId)
  }, [hasArtifacts, outputs, hostId])
  const standing = useArtifactsStore((s) =>
    hasArtifacts ? outputs.artifacts.map((a) => artifactStanding(s, a.id)).join() : '',
  )
  const list = useArtifactsStore((s) => (hasArtifacts ? s.list : null))
  return useMemo(() => {
    if (!hasArtifacts) return EMPTY_LIVE_ARTIFACTS
    const live = standing.split(',')
    return outputs.artifacts
      .filter((_, i) => live[i] === 'live')
      .map((a) => ({ ...a, summary: list?.find((item) => item.id === a.id) ?? null }))
  }, [hasArtifacts, outputs, standing, list])
}

/**
 * What the session made: its latest artifacts as their pictures, then the pull requests and issues
 * it opened or linked; the start of its last reply when it made neither. Each opens on a click,
 * after `onOpen`, which lets the card close.
 */
export function CardOutputs({
  summary,
  outputs,
  onOpen,
}: {
  summary: SessionSummary
  outputs: SessionOutputs | null
  onOpen?: () => void
}) {
  const [fromLoading, setFromLoading] = useState(() => outputs === null)
  const [trackedId, setTrackedId] = useState(summary.id)
  if (trackedId !== summary.id) {
    setTrackedId(summary.id)
    setFromLoading(outputs === null)
  } else if (outputs === null && !fromLoading) {
    setFromLoading(true)
  }

  if (!outputs) {
    return (
      <div className="flex flex-col gap-2 px-3.5 pb-3" aria-hidden>
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    )
  }
  return <Made summary={summary} outputs={outputs} fadeIn={fromLoading} onOpen={onOpen} />
}

function Made({
  summary,
  outputs,
  fadeIn,
  onOpen,
}: {
  summary: SessionSummary
  outputs: SessionOutputs
  fadeIn: boolean
  onOpen?: () => void
}) {
  const { t } = useTranslation('sidebar')
  const hostId = hostOfSession(summary)
  const artifacts = useLiveArtifacts(summary, outputs)
  const refs = useMemo(() => referencesOf(summary, outputs), [summary, outputs])
  const tiles = artifacts.slice(0, TILES)
  const rows = refs.slice(0, ROWS)
  const reveal = fadeIn
    ? 'motion-safe:animate-[card-outputs-in_var(--duration-base)_var(--ease-standard)_both]'
    : undefined
  if (tiles.length === 0 && rows.length === 0) {
    const reply = outputs.reply && plain(outputs.reply)
    if (!reply) return null
    return (
      <p className={cn('mx-3.5 mb-3 line-clamp-3 text-small text-secondary', reveal)}>{reply}</p>
    )
  }
  return (
    <div className={cn('flex flex-col gap-3 px-3.5 pb-3', reveal)}>
      {tiles.length > 0 && (
        <div className="flex flex-col gap-0.5">
          {/* One artifact takes the whole width, so the card has no empty half. */}
          <div className={cn('grid gap-2', tiles.length > 1 && 'grid-cols-2')}>
            {tiles.map((a) => (
              <ArtifactTile
                key={a.id}
                id={a.id}
                title={a.title}
                summary={a.summary}
                wide={tiles.length === 1}
                onOpen={onOpen}
              />
            ))}
          </div>
          {artifacts.length > tiles.length && (
            <span className="flex h-[calc(22px*var(--ui-scale))] items-center px-0.5 text-small text-tertiary">
              {t('card.moreArtifacts', { count: artifacts.length - tiles.length })}
            </span>
          )}
        </div>
      )}
      {rows.length > 0 && (
        <div className="flex flex-col">
          {rows.map((ref) => (
            <ReferenceRow
              key={ref.url}
              reference={ref}
              sessionId={summary.id}
              hostId={hostId}
              onOpen={onOpen}
            />
          ))}
          {refs.length > rows.length && (
            <button
              type="button"
              tabIndex={-1}
              onClick={() => {
                onOpen?.()
                openBoardSection(summary.id, summary.projectPath, 'status', { expandDrawer: true })
              }}
              className="-mx-1.5 flex h-6 items-center gap-1 rounded-md px-1.5 pl-[22px] text-left text-small text-tertiary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-primary focus-ring"
            >
              <span className="truncate">
                {t('card.moreReferencesInBoard', { count: refs.length - rows.length })}
              </span>
              <Glyph icon={ArrowRight01Icon} size={12} className="shrink-0" />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * An artifact as on the Artifacts page: its picture over its kind's glow, then its title; `wide`
 * crops the picture to a banner and adds its version and age. A click opens it in the viewer.
 */
function ArtifactTile({
  id,
  title,
  summary,
  wide,
  onOpen,
}: {
  id: string
  title: string
  summary: ArtifactSummary | null
  wide: boolean
  onOpen?: () => void
}) {
  const { t } = useTranslation(['sidebar', 'artifacts'])
  const now = useNow()
  const kind = summary ? artifactKind(summary) : null
  const thumbnail = useThumbnail(
    {
      id,
      version: summary?.version ?? 0,
      pages: summary?.pages ?? 0,
      canvas: summary?.canvas ?? false,
    },
    summary !== null,
  )
  const press = () => {
    onOpen?.()
    openArtifact(id)
  }
  const picture =
    thumbnail.state === 'ready' ? (
      <span className="k-th k-th--image">
        <img src={thumbnail.src} alt="" draggable={false} />
      </span>
    ) : thumbnail.state === 'failed' && kind ? (
      <KindSketch kind={kind} title={title} />
    ) : (
      <span className="k-th k-th--loading" />
    )
  const modifiedAt = summary ? artifactModifiedAt(summary) : null
  return (
    <ThemePart
      id="artifacts.card"
      draw={() => ({
        data: artifactData({
          place: 'sidebar',
          title,
          kind,
          kindName: kind && t(`artifacts:page.kinds.${kind}`),
          version: summary?.version,
          versionText: summary && t('artifacts:card.version', { version: summary.version }),
          facts: summary && wide ? [t('artifacts:card.version', { version: summary.version })] : [],
          time: summary && wide && modifiedAt !== null ? mediumAgo(modifiedAt, now) : null,
        }),
        parts: {
          check: null,
          picture: <span className={cn('k-art__page', wide && 'aspect-[12/5]!')}>{picture}</span>,
          icon: (size) => (kind ? <Glyph icon={KIND_ICON[kind]} size={size ?? 12} /> : null),
          agent: null,
          changes: null,
          dots: null,
          menu: null,
        },
        root: {
          render: (
            <div
              {...opensOnPress(press)}
              tabIndex={-1}
              className="k-art"
              data-compact=""
              data-kind={kind ?? undefined}
            />
          ),
        },
      })}
    >
      <button
        type="button"
        tabIndex={-1}
        onClick={press}
        className="k-art group flex min-w-0 flex-col gap-1.5 text-left outline-none"
        data-compact=""
        data-kind={kind ?? undefined}
      >
        <span className="k-art__panel rounded-[10px]! p-[7px]!">
          <span aria-hidden className="k-art__glow">
            <i />
            <i />
            <i />
          </span>
          <span className={cn('k-art__page rounded-[4px]!', wide && 'aspect-[12/5]!')}>
            {picture}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1 px-0.5 text-small font-medium text-secondary transition-colors duration-(--duration-fast) group-hover:text-primary">
          {kind && (
            // Inline, since the card's unlayered styles would win over a color utility.
            <span className="grid shrink-0" style={{ color: `var(--kind-${kind})` }}>
              <Glyph icon={KIND_ICON[kind]} size={12} />
            </span>
          )}
          <span className="truncate">{title}</span>
          {wide && summary && (
            <span className="ml-auto shrink-0 pl-2 font-normal text-tertiary tabular-nums">
              {modifiedAt !== null
                ? t('card.artifactFacts', {
                    version: summary.version,
                    time: mediumAgo(modifiedAt, now),
                  })
                : t('artifacts:card.version', { version: summary.version })}
            </span>
          )}
        </span>
      </button>
    </ThemePart>
  )
}

/**
 * A pull request or issue as the sidebar's list writes one: its state, repo#number and title; a
 * click opens it on GitHub.
 */
function ReferenceRow({
  reference,
  sessionId,
  hostId,
  onOpen,
}: {
  reference: GitHubReference
  sessionId: string
  hostId: string | null
  onOpen?: () => void
}) {
  const { t } = useTranslation('git')
  const { data } = useReferenceData(reference, hostId)
  useEffect(() => loadReference(reference, false, hostId), [reference, hostId])
  const title = referenceTitleOf(data, t)
  const label =
    reference.kind === 'stack'
      ? `${reference.repo} Stack #${reference.number}`
      : `${reference.repo}#${reference.number}`
  return (
    <a
      {...sessionLinkProps(reference.url, sessionId, { onOpen })}
      tabIndex={-1}
      className="-mx-1.5 flex h-6 min-w-0 items-center gap-2 rounded-md px-1.5 text-small no-underline outline-none transition-colors duration-(--duration-fast) hover:bg-hover"
    >
      <ReferenceIcon kind={reference.kind} data={data} size={14} />
      <span className="shrink-0 font-medium text-primary tabular-nums">{label}</span>
      {title && <span className="min-w-0 truncate text-tertiary">{title}</span>}
    </a>
  )
}

/** A reply's Markdown as one run of words, for three lines of it. */
function plain(markdown: string): string {
  return (
    markdown
      .replace(/```[\s\S]*?(```|$)/g, ' ')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
      .replace(/`+|\*+|~~/g, '')
      // Underscores that open or close emphasis, keeping those inside names such as KIND_LOOK.
      .replace(/(^|\W)_+(?=\w)|(?<=\w)_+(?=\W|$)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
  )
}
