// Pictures written into the Markdown itself: which of them pass on their way to the page.

import type { StreamdownProps } from 'streamdown'
import { inlineImage } from '@shared/inline-image'

type RehypePlugin = NonNullable<StreamdownProps['rehypePlugins']>[number]

interface HastNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/** Stands in for the URL of an inline picture past the size limit. */
export const TOO_LARGE_IMAGE = '/#inline-image-too-large'

const DATA_URL = /^\s*data:/i

/**
 * The sanitizer with `data:` let through in `src`, which it keeps on images only. Always follow it
 * with `rehypeInlineImages`, which decides which of them stay.
 */
export function withInlineSources(sanitizer: RehypePlugin): RehypePlugin {
  if (!Array.isArray(sanitizer)) return sanitizer
  const [plugin, schema] = sanitizer as [
    unknown,
    { protocols?: Record<string, string[] | null | undefined> } | undefined,
  ]
  const protocols = { ...schema?.protocols, src: [...(schema?.protocols?.src ?? []), 'data'] }
  return [plugin, { ...schema, protocols }] as RehypePlugin
}

/** Keeps `data:` only as the `src` of an image in a format `inlineImage` allows. */
export function rehypeInlineImages() {
  const visit = (node: HastNode): void => {
    const { properties } = node
    if (properties) {
      if (typeof properties.src === 'string' && DATA_URL.test(properties.src)) {
        const image = node.tagName === 'img' ? inlineImage(properties.src) : null
        if (image === null) delete properties.src
        else properties.src = image === 'too-large' ? TOO_LARGE_IMAGE : image.url
      }
      if (properties.srcSet && /data:/i.test(String(properties.srcSet))) delete properties.srcSet
    }
    node.children?.forEach(visit)
  }
  return visit
}
