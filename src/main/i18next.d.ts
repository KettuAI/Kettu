// Node-only i18next namespaces (`host`, `island`, `main`), registered via i18next's
// ResourceNamespaceMap so tsconfig.node.json checks them without inflating renderer <Trans> types
// in tsconfig.web.json.

import 'i18next'
import type host from '@shared/locales/en/host.json'
import type island from '@shared/locales/en/island.json'
import type main from '@shared/locales/en/main.json'

declare module 'i18next' {
  interface ResourceNamespaceMap {
    host: typeof host
    island: typeof island
    main: typeof main
  }
}
