import { useEffect, useState } from 'react'
import { mediaKindOfName, sameMediaGrant, type MediaGrant } from '@shared/media'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { subscribeProjectMediaInvalidation } from '@renderer/features/session/media/grants'
import { host } from '@renderer/lib/host'
import {
  imageSizeStyle,
  type ImageDimension,
} from '@renderer/features/session/markdown/local-images'
import { previewImagePath, type PreviewFile } from './file-refs'

/**
 * An image a Markdown file in the Files pane names, read from the project as the pane reads its
 * files, so only a picture inside the project shows. Anything else stays its alt text. Give it
 * `key={written}`, so a different image starts over.
 */
export function PreviewImage({
  file,
  written,
  alt,
  width,
  height,
}: {
  file: PreviewFile
  written: string
  alt: string
  width?: ImageDimension | null
  height?: ImageDimension | null
}) {
  const path = previewImagePath(written, file)
  const image = path !== null && mediaKindOfName(path) === 'image'
  const [grant, setGrant] = useState<MediaGrant | 'asking' | null>(image ? 'asking' : null)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    if (!image || path === null) return
    return subscribeProjectMediaInvalidation(file.projectPath, () => setRevision((n) => n + 1))
  }, [file.projectPath, path, image])

  useEffect(() => {
    if (!image || path === null) return
    let current = true
    host('files.read', { projectPath: file.projectPath, path }).then(
      (content) => {
        if (!current) return
        const next =
          content.kind === 'media' && content.grant.kind === 'image' ? content.grant : null
        setGrant((prev) => {
          if (prev && prev !== 'asking' && next && sameMediaGrant(prev, next)) return prev
          return next
        })
      },
      () => current && setGrant((prev) => (prev && prev !== 'asking' ? prev : null)),
    )
    return () => {
      current = false
    }
  }, [file.projectPath, path, image, revision])

  if (grant === null) {
    return <span title={written}>{alt || written.split(/[\\/]/).pop()}</span>
  }
  if (grant === 'asking') {
    return (
      <span className="inline-block h-24 w-40 align-top">
        {/* Shown only when the host takes a while, so a quick answer never flashes. */}
        <span className="block size-full animate-in fade-in fill-mode-both delay-200 duration-(--duration-fast)">
          <Skeleton render={<span />} className="block size-full rounded-code" />
        </span>
      </span>
    )
  }
  const style = imageSizeStyle(width, height, grant.width, grant.height)
  return (
    <img
      src={grant.url}
      alt={alt}
      width={grant.width}
      height={grant.height}
      decoding="async"
      loading="lazy"
      onError={() => setGrant(null)}
      style={style}
      className="inline-block h-auto max-w-full align-top"
    />
  )
}
