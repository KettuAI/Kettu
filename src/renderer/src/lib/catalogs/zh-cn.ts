// The window's Simplified Chinese strings, one chunk, of the same namespaces as en.ts.

import { byNamespace } from './namespaces'

export default byNamespace(
  import.meta.glob<Record<string, unknown>>(
    [
      '@shared/locales/zh-CN/*.json',
      '!@shared/locales/zh-CN/{main,host,hosts,island,viewers,tray}.json',
    ],
    { eager: true, import: 'default' },
  ),
)
