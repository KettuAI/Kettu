import { defaultRehypePlugins, type StreamdownProps } from 'streamdown'
import { restoreIpv6Hrefs } from './bare-host-links'
import { githubAlerts } from './github-alerts'
import { rehypeLocalImages } from './local-images'

type RehypePlugins = NonNullable<StreamdownProps['rehypePlugins']>

// Rewrite raw HTML local image srcs right after rehype-raw (before rehype-sanitize and
// rehype-harden), restore IPv6 host brackets before rehype-harden parses anchor URLs, and mark
// alerts after the sanitizer, which would drop the mark.
export const rehypePlugins: RehypePlugins = [
  ...Object.entries(defaultRehypePlugins).flatMap(([name, plugin]) => {
    if (name === 'raw') return [plugin, rehypeLocalImages]
    if (name === 'harden') return [restoreIpv6Hrefs, plugin]
    return [plugin]
  }),
  githubAlerts,
]
