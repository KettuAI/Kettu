// Single app-level host for plugin confirmation cards and cross-page install retries.

import type { ReactNode } from 'react'
import { usePluginRetryHost } from './plugin-hooks'

export function PluginInstallHost(): ReactNode {
  return <>{usePluginRetryHost()}</>
}
