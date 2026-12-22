// The window's English strings, one chunk. Main, the hosts, the artifact type viewers and the menu
// bar panel translate their own namespaces.

import { byNamespace } from './namespaces'

export default byNamespace(
  import.meta.glob<Record<string, unknown>>(
    ['@shared/locales/en/*.json', '!@shared/locales/en/{main,host,hosts,island,viewers,tray}.json'],
    { eager: true, import: 'default' },
  ),
)
