import { defaultRehypePlugins, type StreamdownProps } from 'streamdown'
import { rehypeIconLinkGaps } from '@shared/markdown-icon-link-gap'
import { rehypeWebImages } from '@shared/markdown-web-images'
import { restoreIpv6Hrefs } from './bare-host-links'
import { bindPluginTuple } from './bind-plugin'
import { githubAlerts } from './github-alerts'
import { rehypeInlineImages, withInlineSources } from './inline-images'
import { rehypeLocalImages } from './local-images'
import { rehypeTableIds } from './table-ids'

export { rehypeIconLinkGaps }

type RehypePlugins = NonNullable<StreamdownProps['rehypePlugins']>

// Rewrite raw HTML local image srcs right after rehype-raw (before rehype-sanitize and
// rehype-harden), keep only the inline images allowed, restore IPv6 host brackets before rehype-harden parses anchor URLs, and mark
// alerts, pictures on the web and icon-link text boundaries after the sanitizer, which would drop the marks.
// Bind static `[plugin, options]` tuples into plain plugin functions so Streamdown's processor
// cache hits its WeakMap function-ID path instead of JSON-stringifying static schemas per block.
export const rehypePlugins: RehypePlugins = [
  ...Object.entries(defaultRehypePlugins).flatMap(([name, plugin]) => {
    if (name === 'raw') return [plugin, rehypeLocalImages]
    if (name === 'sanitize') return [bindPluginTuple(withInlineSources(plugin)), rehypeInlineImages]
    if (name === 'harden') return [restoreIpv6Hrefs, bindPluginTuple(plugin)]
    return [bindPluginTuple(plugin)]
  }),
  githubAlerts,
  rehypeWebImages,
  rehypeIconLinkGaps,
  rehypeTableIds,
]
