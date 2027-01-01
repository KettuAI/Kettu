import { useTranslation } from 'react-i18next'
import type { MediaGrant } from '@shared/media'
import type { ImageDimension } from '../markdown/local-images'
import { ReplyPicture } from './reply-picture'
import { useFilePicture } from './use-file-picture'
import { imageSurface } from './surface'

/** An image file a reply names, in place, with its name and pixel size under it. */
export function LocalImage({
  path,
  name,
  alt,
  grant,
  ...shown
}: {
  /** The file as the reply names it. */
  path: string
  name: string
  alt: string
  grant: MediaGrant
  viewerKey: string
  maxWidth?: ImageDimension | null
  maxHeight?: number
  onOpen: (from: HTMLElement) => void
  onFailed: () => void
}) {
  const { t } = useTranslation('session')
  const picture = useFilePicture(path, name)
  return (
    <ReplyPicture
      {...shown}
      picture={picture}
      src={grant.url}
      label={alt || name}
      alt={alt}
      known={grant.width && grant.height ? { width: grant.width, height: grant.height } : null}
      surface={imageSurface({ path: name, mimeType: grant.mimeType })}
      caption={(pixels) =>
        [alt || name, pixels && t('media.pixels', pixels)].filter(Boolean).join(' · ')
      }
      title={alt && alt !== name ? `${alt} · ${name}` : name}
    />
  )
}
