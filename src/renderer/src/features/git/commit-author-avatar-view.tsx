import { memo, useCallback, useMemo } from 'react'
import { cn } from '@renderer/lib/utils'
import {
  extractAuthorInitials,
  markCommitAuthorAvatarFailed,
  pickAuthorPalette,
  useCommitAuthorAvatar,
  type UseCommitAuthorAvatarOptions,
} from './commit-author-avatar'

export interface CommitAuthorAvatarProps extends UseCommitAuthorAvatarOptions {
  name: string
  email: string
  size?: 18 | 20
  className?: string
}

/**
 * Fixed-size circular commit author avatar with instant semantic initials fallback.
 * Loads images asynchronously via main-process avatar cache (CSP-safe data: URLs) and
 * falls back cleanly on offline/404/decode errors with zero layout shift.
 */
export const CommitAuthorAvatar = memo(function CommitAuthorAvatar({
  name,
  email,
  size = 18,
  projectPath,
  commitOid,
  onRemote,
  isGitHubRepo,
  active = true,
  className,
}: CommitAuthorAvatarProps) {
  const { url, imageSrc } = useCommitAuthorAvatar(email, {
    projectPath,
    commitOid,
    onRemote,
    isGitHubRepo,
    active,
  })
  const initials = useMemo(() => extractAuthorInitials(name, email), [name, email])
  const palette = useMemo(() => pickAuthorPalette(name, email), [name, email])
  const handleError = useCallback(() => {
    markCommitAuthorAvatarFailed(url)
  }, [url])

  const showImage = imageSrc !== null
  const paletteStyle = useMemo(
    () =>
      showImage ? undefined : { backgroundColor: palette.backgroundColor, color: palette.color },
    [showImage, palette.backgroundColor, palette.color],
  )

  return (
    <span
      aria-hidden="true"
      data-author-avatar=""
      data-avatar-state={showImage ? 'image' : 'initials'}
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full select-none after:pointer-events-none after:absolute after:inset-0 after:rounded-full after:ring-1 after:ring-inset after:ring-border-subtle',
        size === 20
          ? 'size-5 text-[calc(10px*var(--ui-scale))]'
          : 'size-4.5 text-[calc(9px*var(--ui-scale))]',
        showImage && 'bg-subtle',
        className,
      )}
      style={paletteStyle}
    >
      {showImage ? (
        <img
          src={imageSrc}
          alt=""
          draggable={false}
          decoding="async"
          onError={handleError}
          className="size-full object-cover"
        />
      ) : (
        <span className="leading-none font-semibold">{initials}</span>
      )}
    </span>
  )
})
