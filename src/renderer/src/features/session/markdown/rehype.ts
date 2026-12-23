import { defaultRehypePlugins, type StreamdownProps } from 'streamdown'
import { rehypeIconLinkGaps } from '@shared/markdown-icon-link-gap'
import { restoreIpv6Hrefs } from './bare-host-links'
import { githubAlerts } from './github-alerts'
import { rehypeInlineImages, withInlineSources } from './inline-images'
import { rehypeLocalImages } from './local-images'

export { rehypeIconLinkGaps }

type RehypePlugins = NonNullable<StreamdownProps['rehypePlugins']>

// Rewrite raw HTML local image srcs right after rehype-raw (before rehype-sanitize and
// rehype-harden), keep only the inline images allowed, restore IPv6 host brackets before rehype-harden parses anchor URLs, and mark
// alerts and icon-link text boundaries after the sanitizer, which would drop the marks.
export const rehypePlugins: RehypePlugins = [
  ...Object.entries(defaultRehypePlugins).flatMap(([name, plugin]) => {
    if (name === 'raw') return [plugin, rehypeLocalImages]
    if (name === 'sanitize') return [withInlineSources(plugin), rehypeInlineImages]
    if (name === 'harden') return [restoreIpv6Hrefs, plugin]
    return [plugin]
  }),
  githubAlerts,
  rehypeIconLinkGaps,
]
