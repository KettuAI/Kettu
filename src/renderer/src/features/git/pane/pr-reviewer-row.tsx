import { useEffect, useMemo, useState, type MouseEvent } from 'react'
import { UserGroupIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PullRequestReviewer } from '@shared/git'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { avatarOf, loadAvatar, useGitStore } from '@renderer/stores/git'
import { extractAuthorInitials, pickAuthorPalette } from '../commit-author-avatar'
import { GitRowMain } from '../parts/list'

const VERDICT_TONE = {
  approved: 'text-success',
  changes_requested: 'text-danger',
  commented: 'text-secondary',
  pending: 'text-tertiary',
} as const

/** One reviewer row: 18 px circular avatar, display name, and verdict at the right edge. */
export function ReviewerRow({
  reviewer,
  hostId,
  url,
  onOpen,
}: {
  /** A pull request's tab also names a reviewer who has only commented. */
  reviewer: Omit<PullRequestReviewer, 'verdict'> & { verdict: keyof typeof VERDICT_TONE }
  hostId: string | null
  url: string
  onOpen: (url: string, event?: MouseEvent<HTMLElement>) => void
}) {
  const { t } = useTranslation('git')
  const display = reviewer.name?.trim() || reviewer.login
  return (
    <div className="kg-row">
      <GitRowMain onClick={(event) => onOpen(url, event)} title={display}>
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <PrPersonAvatar
            login={reviewer.login}
            name={reviewer.name}
            team={reviewer.team}
            avatarUrl={reviewer.avatarUrl}
            hostId={hostId}
          />
          <span className="min-w-0 flex-1 truncate text-ui text-primary">{display}</span>
        </span>
        <span className={cn('shrink-0 text-small', VERDICT_TONE[reviewer.verdict])}>
          {t(`pane.pr.verdict.${reviewer.verdict}`)}
        </span>
      </GitRowMain>
    </div>
  )
}

/** 18 px circular GitHub/GitLab avatar with initials fallback, shared by PR reviewers and discussions. */
export function PrPersonAvatar({
  login,
  name,
  team = false,
  avatarUrl,
  hostId,
}: {
  login: string
  name: string | null
  team?: boolean
  avatarUrl?: string | null
  hostId: string | null
}) {
  const display = name?.trim() || login
  const cachedGithub = useGitStore((s) =>
    team || avatarUrl ? undefined : avatarOf(s, hostId, login),
  )
  const [directSrc, setDirectSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (team || avatarUrl) return
    loadAvatar(login, hostId)
  }, [team, avatarUrl, login, hostId])

  useEffect(() => {
    if (team || !avatarUrl) return
    let active = true
    void window.kettu.avatars.load(avatarUrl).then(
      (dataUrl) => {
        if (active) setDirectSrc(dataUrl)
      },
      () => {},
    )
    return () => {
      active = false
    }
  }, [team, avatarUrl])

  const initials = useMemo(() => extractAuthorInitials(display, login), [display, login])
  const palette = useMemo(() => pickAuthorPalette(display, login), [display, login])

  if (team) {
    return (
      <span
        aria-hidden
        className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-full bg-selected text-tertiary"
      >
        <Glyph icon={UserGroupIcon} size={11} />
      </span>
    )
  }

  const src = failed ? null : (directSrc ?? cachedGithub ?? null)
  return (
    <span
      aria-hidden
      className={cn(
        'relative inline-flex size-4.5 shrink-0 items-center justify-center overflow-hidden rounded-full select-none after:pointer-events-none after:absolute after:inset-0 after:rounded-full after:ring-1 after:ring-inset after:ring-border-subtle',
        src ? 'bg-subtle' : 'text-[calc(9px*var(--ui-scale))]',
      )}
      style={src ? undefined : { backgroundColor: palette.backgroundColor, color: palette.color }}
    >
      {src ? (
        <img
          src={src}
          alt=""
          draggable={false}
          decoding="async"
          onError={() => setFailed(true)}
          className="size-full object-cover"
        />
      ) : (
        <span className="leading-none font-semibold">{initials}</span>
      )}
    </span>
  )
}
