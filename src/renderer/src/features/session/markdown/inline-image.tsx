import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { imageSizeStyle, type ImageDimension } from './local-images'

/**
 * A picture written into the Markdown itself, its alt text when it cannot be drawn. A null `src` is
 * one past the size limit, which is named and not drawn. Give it `key={src}`.
 */
export function InlineImage({
  src,
  alt,
  title,
  width,
  height,
}: {
  src: string | null
  alt: string
  title?: string
  width: ImageDimension | null
  height: ImageDimension | null
}) {
  const { t } = useTranslation('session')
  const [failed, setFailed] = useState(false)
  if (src === null) {
    return (
      <span title={title}>
        {alt && `${alt} · `}
        <span className="text-muted-foreground">{t('media.tooLargeShort')}</span>
      </span>
    )
  }
  if (failed) return <span title={title}>{alt}</span>
  return (
    <img
      src={src}
      alt={alt}
      title={title}
      decoding="async"
      onError={() => setFailed(true)}
      style={imageSizeStyle(width, height)}
      className="inline-block h-auto max-w-full align-top"
    />
  )
}
